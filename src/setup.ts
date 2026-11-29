import { accessEnabled } from "./access";
import { CF } from "./cf";
import { ACCESS_AUD_KEY, ACCESS_TEAM_KEY, forgetMailHost, forgetSettings, MAIL_HOST_KEY, UI_HOSTNAME_KEY } from "./config";
import { deleteSetting, getSetting, putSetting } from "./db";
import { forgetPasscodeHash, hashPasscode, isBcryptHash, PASSCODE_KEY, passcodeProblem } from "./passcode";
import { matchZone, provision, readProvision, type ProvisionRecord } from "./provision";
import type { Env } from "./types";
import { randomToken, safeEqual } from "./util";

export const NONCE_KEY = "setupNonce";
const HOSTNAME = /^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_DATABASES = 25;

export class SetupError extends Error {
  constructor(public status: 400 | 401 | 404 | 502, message: string) {
    super(message);
  }
}

/**
 * The first-run wizard is open only while the deployment has neither a passcode hash nor Cloudflare Access.
 * Reads D1 directly (not the per-isolate cache) so a finished setup can never be re-run.
 */
export async function needsSetup(env: Env): Promise<boolean> {
  if (accessEnabled(env)) return false;
  try {
    return !isBcryptHash(await getSetting(env.DB, PASSCODE_KEY));
  } catch {
    return false;
  }
}

/** A random secret that lives only in this deployment's D1 and is never returned by any route. Proof of ownership = being able to read it with an API token. */
async function ensureNonce(db: D1Database): Promise<string> {
  const have = await getSetting(db, NONCE_KEY);
  if (have) return have;
  await db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").bind(NONCE_KEY, randomToken(32)).run();
  return (await getSetting(db, NONCE_KEY))!;
}

export interface Claim {
  cf: CF;
  accountId: string;
  accountName: string;
}

/** Free-plan Workers allow 50 subrequests per invocation; the claim must leave room for what `complete` does afterwards. */
const CLAIM_BUDGET = 25;

/**
 * Proves the caller owns this deployment: the token must be able to read this Worker's own D1 database, which holds the nonce.
 * The database is found through the Worker's DB binding (one call per account), with a bounded scan of D1 databases as a fallback.
 * A token from any other account cannot read it, so nobody else can finish the setup.
 */
export async function claim(env: Env, token: string, worker: string): Promise<Claim> {
  const cf = new CF(token);
  let calls = 0;
  const call = <T>(fn: () => Promise<T>): Promise<T> => {
    if (++calls > CLAIM_BUDGET) throw new SetupError(400, "too many accounts or databases to search; use a token limited to the account that deployed Koyo");
    return fn();
  };
  const status = await call(() => cf.verifyToken()).catch((e) => {
    if (e instanceof SetupError) throw e;
    throw new SetupError(401, `the token was rejected by Cloudflare: ${(e as Error).message}`);
  });
  if (status.status !== "active") throw new SetupError(401, "the token is not active");
  const nonce = await ensureNonce(env.DB);

  let accounts: { id: string; name: string }[];
  try {
    accounts = await call(() => cf.req<{ id: string; name: string }[]>("GET", "/accounts?per_page=50"));
  } catch (e) {
    if (e instanceof SetupError) throw e;
    throw new SetupError(401, `the token cannot list accounts (Account Settings: Read is needed): ${(e as Error).message}`);
  }

  let lastError = "";
  const matches = async (account: { id: string; name: string }, dbId: string): Promise<Claim | null> => {
    try {
      const res = await call(() =>
        cf.req<{ results?: { value?: string }[] }[]>("POST", `/accounts/${account.id}/d1/database/${dbId}/query`, { sql: "SELECT value FROM settings WHERE key = ?", params: [NONCE_KEY] }),
      );
      const seen = res?.[0]?.results?.[0]?.value;
      if (seen && (await safeEqual(seen, nonce))) return { cf, accountId: account.id, accountName: account.name };
    } catch (e) {
      if (e instanceof SetupError) throw e;
      lastError = (e as Error).message;
    }
    return null;
  };

  const scanned = new Set<string>();
  for (const account of accounts) {
    try {
      const settings = await call(() => cf.req<{ bindings?: { type?: string; name?: string; id?: string }[] }>("GET", `/accounts/${account.id}/workers/scripts/${worker}/settings`));
      for (const b of settings?.bindings ?? []) {
        if (b.type !== "d1" || !b.id || scanned.has(b.id)) continue;
        scanned.add(b.id);
        const hit = await matches(account, b.id);
        if (hit) return hit;
      }
    } catch (e) {
      if (e instanceof SetupError) throw e;
      lastError = (e as Error).message;
    }
  }

  for (const account of accounts) {
    let dbs: { uuid: string; name: string }[];
    try {
      dbs = await call(() => cf.req<{ uuid: string; name: string }[]>("GET", `/accounts/${account.id}/d1/database?per_page=10&name=koyo`));
    } catch (e) {
      if (e instanceof SetupError) throw e;
      lastError = (e as Error).message;
      continue;
    }
    for (const db of dbs) {
      if (scanned.has(db.uuid)) continue;
      scanned.add(db.uuid);
      const hit = await matches(account, db.uuid);
      if (hit) return hit;
    }
  }
  throw new SetupError(401, `this token cannot reach the database of this deployment. Use a token for the Cloudflare account that deployed Koyo, with D1: Edit and Workers Scripts: Read${lastError ? ` (${lastError})` : ""}`);
}

const workerOf = async (env: Env, host: string) => (host.endsWith(".workers.dev") ? host.split(".")[0] : undefined) ?? (await readProvision(env.DB))?.worker ?? "koyo";

const ownZones = async (cf: CF, accountId: string) =>
  (
    await cf.zones().catch((e) => {
      throw new SetupError(400, `the token cannot list zones (Zone: Read is needed): ${(e as Error).message}`);
    })
  ).filter((z) => z.status === "active" && z.account.id === accountId);

/** Ownership check, then the active zones in the owner's account that can receive mail. */
export async function verify(env: Env, token: string, host: string, access: boolean): Promise<{ account: string; zones: string[]; access: boolean }> {
  const { cf, accountId, accountName } = await claim(env, token, await workerOf(env, host));
  return { account: accountName, zones: (await ownZones(cf, accountId)).map((z) => z.name).sort(), access };
}

export interface CompleteInput {
  token: string;
  mailHost: string;
  uiHostname?: string;
  passcode?: string;
}

export interface CompleteResult {
  record: ProvisionRecord;
  access: boolean;
  url: string;
}

/**
 * Applies the owner's choices. Everything that can fail runs before the final write (the passcode hash, or the Access AUD),
 * which is what closes the wizard, so a failed attempt leaves setup open and can simply be retried.
 */
export async function complete(
  env: Env,
  host: string,
  input: CompleteInput,
  opts: { access?: { team: string; aud: string } | null; progress?: (label: string) => void } = {},
): Promise<CompleteResult> {
  const progress = opts.progress ?? (() => {});
  const access = opts.access ?? null;
  if (!(await needsSetup(env))) throw new SetupError(404, "not found");

  const mailHost = input.mailHost.trim().toLowerCase();
  const ui = (input.uiHostname ?? "").trim().toLowerCase();
  if (!HOSTNAME.test(mailHost)) throw new SetupError(400, "enter a valid mail domain");
  if (ui && !HOSTNAME.test(ui)) throw new SetupError(400, "enter a valid UI hostname or leave it empty");
  if (access) {
    if (ui) throw new SetupError(400, "a custom UI domain is not available while Cloudflare Access protects the workers.dev URL");
  } else {
    const problem = passcodeProblem(input.passcode ?? "");
    if (problem) throw new SetupError(400, problem);
  }

  progress("Verifying your API token");
  const worker = await workerOf(env, host);
  if (!NAME.test(worker)) throw new SetupError(400, `invalid Worker name "${worker}"`);
  const { cf, accountId } = await claim(env, input.token, worker);
  progress("Checking your domains");
  const zones = await ownZones(cf, accountId);
  if (!matchZone(zones, mailHost)) throw new SetupError(400, `${mailHost} is not inside an active zone of this account. Zones: ${zones.map((z) => z.name).join(", ") || "none"}`);
  if (ui && !matchZone(zones, ui)) throw new SetupError(400, `${ui} is not inside an active zone of this account`);

  if (access) {
    const org = await cf.req<{ auth_domain?: string }>("GET", `/accounts/${accountId}/access/organizations`).catch(() => null);
    if (org?.auth_domain && org.auth_domain.toLowerCase() !== access.team) throw new SetupError(400, "the Cloudflare Access team in front of this Worker does not belong to the token's account");
  }
  progress("Storing the API token as a Worker secret");
  const passcodeHash = access ? "" : hashPasscode(input.passcode!);

  await cf.req("PUT", `/accounts/${accountId}/workers/scripts/${worker}/secrets`, { name: "CF_TOKEN", text: input.token, type: "secret_text" }).catch((e) => {
    throw new SetupError(502, `could not store the token as a Worker secret (Workers Scripts: Edit is needed): ${(e as Error).message}`);
  });

  progress("Saving your settings");
  await putSetting(env.DB, MAIL_HOST_KEY, mailHost);
  if (ui) await putSetting(env.DB, UI_HOSTNAME_KEY, ui);
  else await deleteSetting(env.DB, UI_HOSTNAME_KEY);
  if (access) {
    await putSetting(env.DB, ACCESS_TEAM_KEY, access.team);
    await putSetting(env.DB, ACCESS_AUD_KEY, access.aud);
  } else {
    await putSetting(env.DB, PASSCODE_KEY, passcodeHash);
  }
  await deleteSetting(env.DB, NONCE_KEY);
  forgetMailHost(env);
  forgetSettings(env);
  forgetPasscodeHash(env);

  const record = await provision(env, { host, token: input.token, progress });
  return { record, access: !!access, url: ui ? `https://${ui}` : `https://${host}` };
}
