import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { hashPasscode, isBcryptHash, PASSCODE_KEY, PASSCODE_MIN_LENGTH, passcodeProblem } from "../src/passcode";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER_TEMPLATE = join(ROOT, "wrangler.jsonc");
const DB_NAME = "koyo";
const CONFIG_DIR = join(homedir(), ".koyo");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");
const WRANGLER_CONFIG = join(CONFIG_DIR, "wrangler.jsonc");

interface Saved {
  cfToken?: string;
  accountId?: string;
  mailHost?: string;
  uiHostname?: string;
  databaseId?: string;
  worker?: string;
  access?: boolean;
  accessEmail?: string;
  accessAppId?: string;
  /** bcrypt hash of the UI/API passcode (never the passcode itself). */
  passcodeHash?: string;
}

function loadSaved(): Saved {
  try {
    return JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Saved;
  } catch {
    return {};
  }
}

function save(patch: Saved) {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG_FILE, `${JSON.stringify({ ...loadSaved(), ...patch }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(CONFIG_FILE, 0o600);
}

let accountId: string | undefined;
let deployToken: string | undefined;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const USAGE = `koyo: disposable email on Cloudflare

Usage:
  koyo [options]           Set up (init) and deploy
  koyo --deploy [--force]  Redeploy using the saved config

Options:
  --mail-host <domain>   Domain or subdomain that receives mail
  --ui-hostname <host>   Optional custom hostname for the web UI
  --token <token>        Cloudflare API token (or set CF_TOKEN)
  --access               Protect the UI and API with Cloudflare Access (needs a UI hostname)
  --no-access            Turn Cloudflare Access protection off
  --access-email <mail>  Email allowed through Access (the deployer)
  (without Access, koyo asks for a passcode of at least 8 characters; set KOYO_PASSCODE to supply it non-interactively)
  --check-only           Only verify the token and domains, change nothing
  --skip-deploy          Provision and configure only; do not build or deploy
  --force                (deploy) Skip the confirmation prompt
  -h, --help             Show this help
`;

function fail(message: string): never {
  console.error(`\nerror: ${message}`);
  process.exit(1);
  throw new Error(message);
}

function step(message: string) {
  console.log(`\n==> ${message}`);
}

function run(cmd: string, args: string[], opts: { input?: string; capture?: boolean } = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    env: {
      ...process.env,
      ...(accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}),
      ...(deployToken ? { CLOUDFLARE_API_TOKEN: deployToken } : {}),
    },
    input: opts.input,
    encoding: "utf8",
    shell: process.platform === "win32",
    stdio: [opts.input === undefined ? "inherit" : "pipe", opts.capture ? "pipe" : "inherit", opts.capture ? "pipe" : "inherit"],
  });
  return { ok: res.status === 0, out: `${res.stdout ?? ""}${res.stderr ?? ""}`, stdout: res.stdout ?? "" };
}

const wrangler = (args: string[], opts?: { input?: string; capture?: boolean }) => run("npx", ["wrangler", ...args, "--config", WRANGLER_CONFIG], opts);

async function ask(rl: ReturnType<typeof createInterface>, question: string, secret = false): Promise<string> {
  if (!secret || !process.stdin.isTTY) return (await rl.question(question)).trim();
  const out = process.stdout;
  const write = out.write.bind(out);
  let muted = false;
  out.write = ((chunk: string | Uint8Array, ...rest: unknown[]) =>
    muted ? true : (write as (...a: unknown[]) => boolean)(chunk, ...rest)) as typeof out.write;
  const pending = rl.question(question);
  muted = true;
  try {
    return (await pending).trim();
  } finally {
    muted = false;
    out.write = write;
    out.write("\n");
  }
}

interface Zone {
  id: string;
  account: { id: string; name: string };
  name: string;
  status: string;
}

async function cf<T>(token: string, path: string, method = "GET", payload?: unknown): Promise<{ ok: boolean; status: number; result: T; error: string }> {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => null)) as { success?: boolean; result?: T; errors?: { code: number; message: string }[] } | null;
  const error = (body?.errors ?? []).map((e) => `${e.code} ${e.message}`).join("; ") || res.statusText;
  return { ok: res.ok && body?.success === true, status: res.status, result: body?.result as T, error };
}

function zoneFor(host: string, zones: Zone[]): Zone | undefined {
  const h = host.toLowerCase().replace(/\.$/, "");
  return zones
    .filter((z) => h === z.name || h.endsWith(`.${z.name}`))
    .sort((a, b) => b.name.length - a.name.length)[0];
}

async function loadZones(token: string): Promise<Zone[]> {
  const verify = await cf<{ status: string }>(token, "/user/tokens/verify");
  if (!verify.ok || verify.result?.status !== "active") fail(`CF_TOKEN is not valid or not active: ${verify.error}`);

  const zones: Zone[] = [];
  for (let page = 1; page < 50; page++) {
    const r = await cf<Zone[]>(token, `/zones?per_page=50&page=${page}`);
    if (!r.ok) fail(`token cannot list zones (needs Zone:Read): ${r.error}`);
    zones.push(...r.result);
    if (r.result.length < 50) break;
  }
  const active = zones.filter((z) => z.status === "active").sort((a, b) => a.name.localeCompare(b.name));
  if (active.length === 0) fail("token sees no active zones; grant it access to the zone that will receive mail");
  return active;
}

async function checkMailZone(token: string, zone: Zone) {
  const probes: [string, string][] = [
    [`/zones/${zone.id}/email/routing`, "Email Routing Rules:Read/Edit"],
    [`/zones/${zone.id}/dns_records?per_page=1`, "DNS:Edit"],
  ];
  for (const [path, perm] of probes) {
    const r = await cf<unknown>(token, path);
    if (!r.ok) fail(`token lacks permission on ${zone.name} (${perm}): ${r.error}`);
  }
}

async function checkAccountAccess(token: string, accountId: string) {
  const probes: [string, string][] = [
    [`/accounts/${accountId}/d1/database?per_page=1`, "D1:Edit"],
    [`/accounts/${accountId}/workers/scripts`, "Workers Scripts:Edit"],
  ];
  for (const [path, perm] of probes) {
    const r = await cf<unknown>(token, path);
    if (!r.ok) fail(`token cannot deploy to this account (needs ${perm}): ${r.error}`);
  }
}

async function chooseMailHost(token: string, rl: ReturnType<typeof createInterface> | undefined, zones: Zone[], given?: string, saved?: string): Promise<string> {
  let host = (given ?? (rl ? undefined : saved))?.trim().toLowerCase();
  if (host === undefined) {
    if (!rl) fail("MAIL_HOST is required (use --mail-host)");
    console.log("\nDomains available for mail:");
    zones.forEach((z, i) => console.log(`  ${i + 1}) ${z.name}`));
    const def = saved && zoneFor(saved, zones) ? saved : zones.length === 1 ? zones[0].name : "";
    for (;;) {
      const answer = (await ask(rl, `Mail domain: pick a number or type a domain/subdomain${def ? ` [${def}]` : ""}: `)) || def;
      const n = Number(answer);
      host = Number.isInteger(n) && n >= 1 && n <= zones.length ? zones[n - 1].name : answer.toLowerCase();
      if (host && zoneFor(host, zones)) break;
      console.log(host ? `"${host}" is not inside any listed zone.` : "A mail domain is required.");
    }
  }
  const zone = zoneFor(host, zones);
  if (!zone) fail(`MAIL_HOST "${host}" is not inside any zone this token can access: ${zones.map((z) => z.name).join(", ")}`);
  await checkMailZone(token, zone);
  accountId = zone.account.id;
  console.log(`mail address domain: ${host} (zone ${zone.name}, account ${zone.account.name})`);
  return host;
}

async function chooseUiHostname(rl: ReturnType<typeof createInterface> | undefined, zones: Zone[], mailHost: string, given?: string, saved?: string): Promise<string> {
  let host = (given ?? (rl ? undefined : saved))?.trim().toLowerCase();
  if (host === undefined) {
    if (!rl) return "";
    for (;;) {
      const example = `inbox.${zoneFor(mailHost, zones)?.name ?? mailHost}`;
      const hint = saved ? `Enter keeps ${saved}, - for none` : "empty for no custom domain";
      host = (await ask(rl, `UI custom domain (full hostname, e.g. ${example}; ${hint}): `)).toLowerCase();
      if (host === "" && saved) host = saved;
      if (host === "-") host = "";
      const z = host ? zoneFor(host, zones) : undefined;
      if (!host || (z && z.account.id === accountId)) break;
      console.log(`"${host}" is not inside a listed zone of the mail domain's account: ${zones.filter((z) => z.account.id === accountId).map((z) => z.name).join(", ")}`);
    }
  }
  const uiZone = host ? zoneFor(host, zones) : undefined;
  if (host && !uiZone) fail(`UI_HOSTNAME "${host}" is not inside any zone this token can access`);
  if (uiZone && uiZone.account.id !== accountId) fail(`UI_HOSTNAME "${host}" is in a different Cloudflare account than the mail domain; the Worker can only serve hostnames from its own account`);
  console.log(host ? `ui: https://${host}` : "ui: workers.dev URL (no custom domain)");
  return host;
}

function workerName(): string {
  return readFileSync(WRANGLER_CONFIG, "utf8").match(/"name"\s*:\s*"([^"]+)"/)?.[1] ?? "koyo";
}

async function attachUi(token: string, host: string, worker: string, zones: Zone[]) {
  const zone = zoneFor(host, zones)!;
  const acc = zone.account.id;
  const existing = await cf<{ hostname: string; service: string }[]>(token, `/accounts/${acc}/workers/domains?hostname=${encodeURIComponent(host)}`);
  if (existing.ok && existing.result?.some((d) => d.hostname === host && d.service === worker)) {
    console.log(`custom domain ${host} already points at ${worker}`);
  } else {
    const put = await cf<unknown>(token, `/accounts/${acc}/workers/domains`, "PUT", { hostname: host, service: worker, zone_id: zone.id, environment: "production" });
    if (!put.ok) fail(`could not attach ${host} to Worker "${worker}" (token needs account Workers Scripts:Edit and DNS:Edit on ${zone.name}): ${put.error}`);
    console.log(`attached custom domain ${host} to ${worker}`);
  }
  const sub = await cf<{ enabled?: boolean }>(token, `/accounts/${acc}/workers/scripts/${worker}/subdomain`);
  if (sub.ok && sub.result?.enabled) {
    const off = await cf<unknown>(token, `/accounts/${acc}/workers/scripts/${worker}/subdomain`, "POST", { enabled: false, previews_enabled: false });
    console.log(off.ok ? "disabled the workers.dev URL" : `could not disable workers.dev: ${off.error}`);
  }
}

async function setupEmailRouting(token: string, zone: Zone, host: string, worker: string) {
  const base = `/zones/${zone.id}/email/routing`;
  const must = async <T>(label: string, path: string, method: string, payload?: unknown) => {
    const r = await cf<T>(token, path, method, payload);
    if (!r.ok) fail(`${label} failed (token needs Email Routing Rules:Edit, DNS:Edit, Zone Settings:Edit on ${zone.name}): ${r.error}`);
    return r.result;
  };

  const status = await cf<{ enabled?: boolean }>(token, base);
  if (!status.ok || !status.result?.enabled) {
    await must("enabling Email Routing", `${base}/enable`, "POST", {});
    console.log("enabled Email Routing");
  }

  const norm = (v: string) => v.toLowerCase().replace(/\.$/, "").replace(/^"|"$/g, "");
  const fqdn = (n: string) => (n === "@" ? zone.name : norm(n) === zone.name || norm(n).endsWith(`.${zone.name}`) ? norm(n) : `${norm(n)}.${zone.name}`);
  const required = await cf<{ type: string; name: string; content?: string }[]>(token, `${base}/dns`);
  const records = await cf<{ type: string; name: string; content: string }[]>(token, `/zones/${zone.id}/dns_records?per_page=100`);
  if (required.ok && records.ok && Array.isArray(required.result)) {
    const missing = required.result.filter(
      (r) => !records.result.some((x) => x.type === r.type && norm(x.name) === fqdn(r.name) && (r.type === "MX" || r.type === "TXT" ? norm(x.content) === norm(r.content ?? "") : true)),
    );
    if (missing.length) {
      if (host === zone.name) await must("adding Email Routing DNS records", `${base}/enable`, "POST", {});
      else await must("adding Email Routing DNS records", `${base}/dns`, "POST", { name: host });
      console.log("added missing Email Routing DNS records (MX, SPF)");
    }
  }

  const all = await cf<{ enabled?: boolean; actions?: { type: string; value?: string[] }[] }>(token, `${base}/rules/catch_all`);
  const ok = all.ok && all.result?.enabled && all.result.actions?.[0]?.type === "worker" && all.result.actions[0].value?.[0] === worker;
  if (ok) {
    console.log(`catch-all already routes to Worker "${worker}"`);
  } else {
    await must("setting the catch-all rule", `${base}/rules/catch_all`, "PUT", {
      name: "koyo catch-all",
      enabled: true,
      matchers: [{ type: "all" }],
      actions: [{ type: "worker", value: [worker] }],
    });
    console.log(`catch-all now routes to Worker "${worker}"`);
  }
}

function packageManager(): "bun" | "npm" {
  return existsSync(join(ROOT, "bun.lock")) || existsSync(join(ROOT, "bun.lockb")) ? "bun" : "npm";
}

function findDatabaseId(): string | undefined {
  const list = wrangler(["d1", "list", "--json"], { capture: true, input: "" });
  if (!list.ok) return undefined;
  try {
    const rows = JSON.parse(list.stdout.slice(list.stdout.indexOf("["))) as { name: string; uuid: string }[];
    return rows.find((r) => r.name === DB_NAME)?.uuid;
  } catch {
    return undefined;
  }
}

function ensureDatabase(): string {
  const existing = findDatabaseId();
  if (existing) {
    console.log(`D1 database "${DB_NAME}" already exists (${existing})`);
    return existing;
  }
  const created = wrangler(["d1", "create", DB_NAME], { capture: true, input: "" });
  const id = created.out.match(UUID)?.[0];
  if (!created.ok || !id) fail(`could not create D1 database:\n${created.out}`);
  console.log(`created D1 database "${DB_NAME}" (${id})`);
  return id;
}

/** Ask for a new passcode (twice, hidden). Enter keeps the saved one. Returns a bcrypt hash. */
async function choosePasscode(rl: ReturnType<typeof createInterface> | undefined, saved?: string): Promise<string> {
  const keep = isBcryptHash(saved) ? saved : "";
  const env = process.env.KOYO_PASSCODE;
  if (env !== undefined) {
    const problem = passcodeProblem(env);
    if (problem) fail(`KOYO_PASSCODE: ${problem}`);
    return hashPasscode(env);
  }
  if (!rl) {
    if (!keep) fail(`a passcode is required when Cloudflare Access is off (run interactively or set KOYO_PASSCODE, at least ${PASSCODE_MIN_LENGTH} characters)`);
    return keep;
  }
  for (;;) {
    const first = await ask(rl, `Passcode for the UI and API (at least ${PASSCODE_MIN_LENGTH} characters, input hidden${keep ? ", Enter keeps the current one" : ""}): `, true);
    if (!first && keep) return keep;
    const problem = passcodeProblem(first);
    if (problem) {
      console.log(problem);
      continue;
    }
    if ((await ask(rl, "Repeat the passcode: ", true)) !== first) {
      console.log("The passcodes do not match.");
      continue;
    }
    return hashPasscode(first);
  }
}

/** Writes (or, with Access on, clears) the bcrypt hash in the D1 settings table the Worker reads. */
function syncPasscode(hash: string) {
  if (hash && !isBcryptHash(hash)) fail("refusing to store a value that is not a bcrypt hash");
  const sql = hash
    ? `INSERT INTO settings (key, value) VALUES ('${PASSCODE_KEY}', '${hash}') ON CONFLICT(key) DO UPDATE SET value = excluded.value;\n`
    : `DELETE FROM settings WHERE key = '${PASSCODE_KEY}';\n`;
  const file = join(CONFIG_DIR, "passcode.sql");
  writeFileSync(file, sql, { mode: 0o600 });
  try {
    if (!wrangler(["d1", "execute", "DB", "--remote", "--yes", "--file", file]).ok) fail("could not store the passcode hash in D1");
  } finally {
    rmSync(file, { force: true });
  }
  console.log(hash ? "passcode hash stored in D1" : "no passcode needed (Cloudflare Access is on); cleared any stored hash");
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function accessTeamDomain(token: string, acc: string): Promise<string> {
  const r = await cf<{ auth_domain?: string }>(token, `/accounts/${acc}/access/organizations`);
  if (!r.ok) fail(`token cannot read Zero Trust (needs Access: Organizations, Identity Providers and Groups Read, and Access: Apps and Policies Edit): ${r.error}`);
  const domain = r.result?.auth_domain;
  if (!domain) fail("this account has no Zero Trust organization yet; open https://one.dash.cloudflare.com once to create one (the free plan is enough), then re-run");
  return domain;
}

async function ensureAccessApp(token: string, acc: string, host: string, email: string, knownId?: string): Promise<{ id: string; aud: string }> {
  const list = await cf<{ id: string; domain?: string }[]>(token, `/accounts/${acc}/access/apps?per_page=100`);
  if (!list.ok) fail(`could not list Access applications: ${list.error}`);
  const found = list.result.find((a) => a.id === knownId || a.domain === host);
  const body = {
    name: "koyo",
    domain: host,
    type: "self_hosted",
    session_duration: "24h",
    app_launcher_visible: false,
    policies: [{ name: "koyo owner", decision: "allow", include: [{ email: { email } }], precedence: 1 }],
  };
  const r = found
    ? await cf<{ id: string; aud: string }>(token, `/accounts/${acc}/access/apps/${found.id}`, "PUT", body)
    : await cf<{ id: string; aud: string }>(token, `/accounts/${acc}/access/apps`, "POST", body);
  if (!r.ok || !r.result?.aud) fail(`could not ${found ? "update" : "create"} the Access application for ${host}: ${r.error}`);
  console.log(`Access ${found ? "updated" : "enabled"} for ${host}: only ${email} can sign in`);
  return { id: r.result.id, aud: r.result.aud };
}

async function removeAccessApp(token: string, acc: string, id: string) {
  const r = await cf<unknown>(token, `/accounts/${acc}/access/apps/${id}`, "DELETE");
  console.log(r.ok ? "removed the Access application" : `could not remove the Access application (delete it in Zero Trust): ${r.error}`);
}

function writeBaseConfig() {
  let text = readFileSync(WRANGLER_TEMPLATE, "utf8");
  const abs = (key: string, rel: string) => {
    const re = new RegExp(`("${key}"\\s*:\\s*)"[^"]*"`);
    if (!re.test(text)) fail(`"${key}" not found in wrangler.jsonc`);
    text = text.replace(re, (_m, prefix) => `${prefix}${JSON.stringify(join(ROOT, rel))}`);
  };
  if (!/"vars"\s*:/.test(text)) {
    const vars = `"vars": {\n    "MAIL_HOST": "",\n    "UI_HOSTNAME": "",\n    "ACCESS_TEAM_DOMAIN": "",\n    "ACCESS_AUD": ""\n  },\n  `;
    text = text.replace(/"d1_databases"/, `${vars}"d1_databases"`);
  }
  abs("main", "src/index.ts");
  abs("directory", "dist");
  abs("migrations_dir", "migrations");
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(WRANGLER_CONFIG, text);
}

function patchConfig(databaseId: string, mailHost: string, uiHostname: string, accessTeam: string, accessAud: string) {
  let text = readFileSync(WRANGLER_CONFIG, "utf8");
  const set = (key: string, value: string) => {
    const re = new RegExp(`("${key}"\\s*:\\s*)"[^"]*"`);
    if (!re.test(text)) fail(`"${key}" not found in wrangler.jsonc`);
    text = text.replace(re, (_m, prefix) => `${prefix}${JSON.stringify(value)}`);
  };
  set("database_id", databaseId);
  set("MAIL_HOST", mailHost);
  set("UI_HOSTNAME", uiHostname);
  set("ACCESS_TEAM_DOMAIN", accessTeam);
  set("ACCESS_AUD", accessAud);
  const workersDev = uiHostname ? "false" : "true";
  if (/"workers_dev"\s*:/.test(text)) text = text.replace(/("workers_dev"\s*:\s*)(true|false)/, `$1${workersDev}`);
  else text = text.replace(/(\n\s*)("preview_urls"\s*:\s*(?:true|false),)/, `$1$2$1"workers_dev": ${workersDev},`);
  writeFileSync(WRANGLER_CONFIG, text);
}

async function init(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "mail-host": { type: "string" },
      "ui-hostname": { type: "string" },
      token: { type: "string" },
      "skip-deploy": { type: "boolean", default: false },
      "check-only": { type: "boolean", default: false },
      access: { type: "boolean", default: false },
      "no-access": { type: "boolean", default: false },
      "access-email": { type: "string" },
    },
  });

  if (!existsSync(WRANGLER_TEMPLATE)) fail(`wrangler.jsonc not found in ${ROOT}`);

  const interactive = Boolean(process.stdin.isTTY);
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  const saved = loadSaved();
  let token = values.token ?? process.env.CF_TOKEN;
  let zones: Zone[];
  let mailHost: string;
  let uiHostname: string;
  let accessEmail = "";
  let accessTeam = "";
  let passcodeHash = "";
  try {
    if (!token && rl) token = (await ask(rl, `CF_TOKEN (input hidden${saved.cfToken ? `, Enter reuses the token saved in ${CONFIG_FILE}` : ""}): `, true)) || saved.cfToken;
    if (!token && !rl) token = saved.cfToken;
    if (!token) fail("CF_TOKEN is required (use --token, the CF_TOKEN env var, or run interactively)");

    step("Verifying token and listing zones");
    zones = await loadZones(token);
    console.log(`token is active, ${zones.length} active zone(s)`);

    mailHost = await chooseMailHost(token, rl, zones, values["mail-host"], saved.mailHost);
    uiHostname = await chooseUiHostname(rl, zones, mailHost, values["ui-hostname"], saved.uiHostname);

    let wantAccess = values["no-access"] ? false : values.access ? true : undefined;
    if (wantAccess === undefined) {
      if (!uiHostname) wantAccess = false;
      else if (rl) {
        const def = saved.access ? "Y/n" : "y/N";
        const a = (await ask(rl, `Enable Cloudflare Access (only you can open the UI and API)? [${def}]: `)).toLowerCase();
        wantAccess = a ? a.startsWith("y") : Boolean(saved.access);
      } else wantAccess = Boolean(saved.access);
    }
    if (wantAccess && !uiHostname) fail("Cloudflare Access needs a custom UI hostname (it cannot protect the workers.dev URL); set --ui-hostname");
    if (wantAccess) {
      accessEmail = (values["access-email"] ?? (rl ? await ask(rl, `Your email for Access${saved.accessEmail ? ` [${saved.accessEmail}]` : ""}: `) : "") ?? "").trim() || saved.accessEmail || "";
      if (!EMAIL.test(accessEmail)) fail("a valid deployer email is required for Access (use --access-email)");
    }

    if (!wantAccess) passcodeHash = await choosePasscode(rl, saved.passcodeHash);

    const apiToken: string = process.env.CLOUDFLARE_API_TOKEN || token;
    deployToken = apiToken;
    await checkAccountAccess(apiToken, accountId!);
    console.log("token can deploy Workers and manage D1 in this account");
    if (wantAccess) {
      accessTeam = await accessTeamDomain(apiToken, accountId!);
      console.log(`Zero Trust team domain: ${accessTeam}`);
    }
    save({ cfToken: token, accountId, mailHost, uiHostname, access: wantAccess, accessEmail: accessEmail || saved.accessEmail, passcodeHash: passcodeHash || undefined });
    console.log(`saved settings to ${CONFIG_FILE}`);
  } finally {
    rl?.close();
  }

  if (values["check-only"]) {
    console.log("\nChecks passed.");
    return;
  }

  step("Installing dependencies");
  if (!existsSync(join(ROOT, "node_modules"))) {
    if (!run(packageManager(), ["install"]).ok) fail("dependency install failed");
  } else {
    console.log("node_modules present, skipping");
  }

  step(`Preparing ${WRANGLER_CONFIG}`);
  writeBaseConfig();

  step("Provisioning D1");
  const databaseId = ensureDatabase();
  save({ databaseId, worker: workerName() });

  let accessAud = "";
  if (accessEmail) {
    step("Enabling Cloudflare Access");
    const app = await ensureAccessApp(deployToken!, accountId!, uiHostname, accessEmail, saved.accessAppId);
    accessAud = app.aud;
    save({ accessAppId: app.id });
  } else if (saved.accessAppId) {
    step("Disabling Cloudflare Access");
    await removeAccessApp(deployToken!, accountId!, saved.accessAppId);
    save({ accessAppId: undefined });
  }

  step(`Updating ${WRANGLER_CONFIG}`);
  patchConfig(databaseId, mailHost, uiHostname, accessTeam, accessAud);

  step("Setting CF_TOKEN secret");
  if (!wrangler(["secret", "put", "CF_TOKEN"], { input: `${token}\n` }).ok) fail("could not set CF_TOKEN");

  if (values["skip-deploy"]) {
    console.log("\nConfigured. Run `bun run build && bun run deploy` when ready.");
    return;
  }

  await release(token, zones, mailHost, uiHostname, accessAud ? accessEmail : "", passcodeHash);
}

async function release(token: string, zones: Zone[], mailHost: string, uiHostname: string, accessEmail: string, passcodeHash: string) {
  step("Building UI");
  if (!run(packageManager(), ["run", "build"]).ok) fail("build failed");

  step("Applying migrations and deploying");
  if (!wrangler(["d1", "migrations", "apply", "DB", "--remote"]).ok) fail("migrations failed");
  syncPasscode(passcodeHash);
  if (!wrangler(["deploy"]).ok) fail("deploy failed");

  step("Setting the Email Routing catch-all to the Worker");
  const mailZone = zoneFor(mailHost, zones)!;
  await setupEmailRouting(deployToken!, mailZone, mailHost, workerName());
  if (mailHost !== mailZone.name) {
    console.log(`note: ${mailHost} is a subdomain; Cloudflare catch-all rules apply to the zone apex (${mailZone.name}), so addresses on the subdomain may not receive mail`);
  }

  if (uiHostname) {
    step(`Assigning custom domain ${uiHostname}`);
    await attachUi(deployToken!, uiHostname, workerName(), zones);
  }

  console.log(`\nDone. Open ${uiHostname ? `https://${uiHostname}` : "the Worker URL above"}; Koyo sets up Email Routing on first visit.${accessEmail ? ` Sign in as ${accessEmail}.` : " Sign in with your passcode."}`);
}

async function deploy(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { force: { type: "boolean", default: false } } });
  const saved = loadSaved();
  if (!saved.cfToken || !saved.mailHost || !saved.accountId || !existsSync(WRANGLER_CONFIG)) fail("no koyo config found; run `koyo` first");

  const access = saved.access && saved.accessEmail;
  if (!access && !isBcryptHash(saved.passcodeHash)) fail("no passcode saved; run `koyo` to set one");
  console.log(`Current koyo config (${CONFIG_FILE}):`);
  console.log(`  mail domain:  ${saved.mailHost}`);
  console.log(`  ui hostname:  ${saved.uiHostname || "(workers.dev)"}`);
  console.log(`  worker:       ${saved.worker ?? workerName()}`);
  console.log(`  account id:   ${saved.accountId}`);
  console.log(`  database id:  ${saved.databaseId ?? "(unknown)"}`);
  console.log(`  access:       ${access ? `on (${saved.accessEmail})` : "off"}`);
  console.log(`  passcode:     ${access ? "n/a (Access)" : "set (bcrypt hash saved)"}`);
  console.log(`  CF_TOKEN:     saved (hidden)`);

  if (!values.force) {
    if (!process.stdin.isTTY) fail("not interactive; pass --force to deploy without confirmation");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await ask(rl, "\nDeploy now? [Y/n]: ")).toLowerCase();
    rl.close();
    if (answer && !answer.startsWith("y")) {
      console.log("Cancelled.");
      return;
    }
  }

  accountId = saved.accountId;
  const token = saved.cfToken;
  const apiToken: string = process.env.CLOUDFLARE_API_TOKEN || token;
  deployToken = apiToken;
  step("Verifying token and listing zones");
  const zones = await loadZones(apiToken);
  await release(token, zones, saved.mailHost, saved.uiHostname ?? "", access ? saved.accessEmail! : "", access ? "" : saved.passcodeHash!);
}

const args = process.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) console.log(USAGE);
else if (args.includes("--deploy")) await deploy(args.filter((a) => a !== "--deploy"));
else await init(args);
