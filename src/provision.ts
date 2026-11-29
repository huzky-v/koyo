import { CF, CfError, type Zone } from "./cf";
import { analyzeDomain, dnsFindings, missingRoutingDns, type Finding } from "./checks";
import { forgetMailHost, getMailHost, MAIL_HOST_KEY, withSettings } from "./config";
import { getSetting, putSetting } from "./db";
import type { Env } from "./types";

export const PROVISION_KEY = "provision";
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HOSTNAME = /^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/;
const CF_MX = /\.mx\.cloudflare\.net\.?$/i;

const RETRY_MS = 10 * 60_000;
const REFRESH_MS = 24 * 3600_000;
const PEEK_MS = 5 * 60_000;

export interface ProvisionRecord {
  at: number;
  ok: boolean;
  zone?: string;
  mailHost: string;
  worker?: string;
  ui?: string;
  steps: string[];
  findings: Finding[];
  error?: string;
}

/** The Worker's script name: the workers.dev label when visited there, else the template default. */
export const workerNameOf = (host: string): string | undefined => (host.endsWith(".workers.dev") ? host.split(".")[0] : undefined);

/** Longest-suffix match: the zone that contains `host` (host === zone or a subdomain of it). */
export function matchZone(zones: Zone[], host: string): Zone | undefined {
  const h = host.toLowerCase().replace(/\.$/, "");
  let best: Zone | undefined;
  for (const z of zones) {
    const n = z.name.toLowerCase();
    if ((h === n || h.endsWith(`.${n}`)) && (!best || n.length > best.name.length)) best = z;
  }
  return best;
}

export class ProvisionError extends Error {
  constructor(message: string, public zones: string[] = []) {
    super(message);
  }
}

export interface Resolved {
  zone: Zone;
  mailHost: string;
  autoSelected: boolean;
  zones: Zone[];
}

/** Pick the zone for the configured mail host, or auto-select the only active zone. */
export async function resolveZone(cf: CF, env: Env): Promise<Resolved> {
  const zones = await cf.zones();
  const names = zones.map((z) => z.name);
  const configured = (await getMailHost(env)).trim();
  if (configured) {
    const zone = matchZone(zones, configured);
    if (!zone) throw new ProvisionError(`${configured} is not inside any zone visible to CF_TOKEN. Visible zones: ${names.join(", ") || "none"}`, names);
    return { zone, mailHost: configured, autoSelected: false, zones };
  }
  const active = zones.filter((z) => z.status === "active");
  if (active.length === 1) return { zone: active[0]!, mailHost: active[0]!.name.toLowerCase(), autoSelected: true, zones };
  throw new ProvisionError(
    active.length === 0
      ? `MAIL_HOST is not set and CF_TOKEN sees no active zone (visible: ${names.join(", ") || "none"}). Set MAIL_HOST in the Worker's variables.`
      : `MAIL_HOST is not set and CF_TOKEN sees several zones: ${names.join(", ")}. Set MAIL_HOST in the Worker's variables to choose one.`,
    names,
  );
}

export const catchAllOk = (all: { enabled?: boolean; actions?: { type: string; value?: string[] }[] } | null, worker: string) =>
  !!(all?.enabled && all.actions?.[0]?.type === "worker" && all.actions[0].value?.[0] === worker);

export async function routingFindings(cf: CF, zone: Zone, worker: string): Promise<Finding[]> {
  const out: Finding[] = [];
  const status = await cf.routingStatus(zone.id).catch(() => null);
  out.push(status?.enabled ? { level: "ok", msg: "Email Routing is enabled" } : { level: "warn", msg: "Email Routing is not enabled yet" });
  const [required, records] = await Promise.all([cf.requiredDns(zone.id).catch(() => null), cf.dnsRecords(zone.id).catch(() => [])]);
  if (required) out.push(...dnsFindings(missingRoutingDns(required, records, zone.name)));
  const all = await cf.catchAll(zone.id).catch(() => null);
  out.push(catchAllOk(all, worker) ? { level: "ok", msg: `catch-all routes to Worker "${worker}"` } : { level: "warn", msg: `catch-all does not route to Worker "${worker}"` });
  return out;
}

export async function domainFindings(cf: CF, zone: Zone, mailHost: string): Promise<Finding[]> {
  const [full, records] = await Promise.all([cf.zone(zone.id), cf.dnsRecords(zone.id)]);
  return analyzeDomain({ zone: full, records, mailHost });
}

export async function readProvision(db: D1Database): Promise<ProvisionRecord | null> {
  try {
    const raw = await getSetting(db, PROVISION_KEY);
    return raw ? (JSON.parse(raw) as ProvisionRecord) : null;
  } catch {
    return null;
  }
}

const uiOf = (env: Env) => (env.UI_HOSTNAME ?? "").trim().toLowerCase();
const upToDate = (rec: ProvisionRecord | null, env: Env, now: number) => !!rec?.ok && now - rec.at < REFRESH_MS && (rec.ui ?? "") === uiOf(env);

/** Attach UI_HOSTNAME and turn off workers.dev. Independent of the mail setup so a mail failure never blocks it; returns an error message instead of throwing. */
async function attachUi(cf: CF, env: Env, worker: string, steps: string[]): Promise<string | undefined> {
  const ui = uiOf(env);
  if (!ui) return;
  try {
    const uiZone = HOSTNAME.test(ui) ? matchZone(await cf.zones(), ui) : undefined;
    if (!uiZone) throw new ProvisionError(`UI_HOSTNAME "${ui}" is invalid or not inside a zone visible to CF_TOKEN`);
    const acc = uiZone.account.id;
    const existing = await cf.req<{ hostname: string; service: string }[]>("GET", `/accounts/${acc}/workers/domains?hostname=${encodeURIComponent(ui)}`).catch(() => null);
    if (!existing?.some((d) => d.hostname === ui && d.service === worker)) {
      await cf.attachDomain(acc, { hostname: ui, service: worker, zone_id: uiZone.id });
      steps.push(`Attached custom hostname ${ui}`);
    }
    const sub = await cf.req<{ enabled?: boolean }>("GET", `/accounts/${acc}/workers/scripts/${worker}/subdomain`).catch(() => null);
    if (sub?.enabled) {
      await cf.req("POST", `/accounts/${acc}/workers/scripts/${worker}/subdomain`, { enabled: false, previews_enabled: false });
      steps.push("Disabled the workers.dev URL");
    }
  } catch (e) {
    return `UI hostname: ${(e as Error).message}`;
  }
}

/** Idempotent: re-checks live state and only mutates what is missing. Never throws. */
export async function provision(env0: Env, opts: { host?: string; now?: number; token?: string; progress?: (label: string) => void } = {}): Promise<ProvisionRecord> {
  const env: Env = { ...(await withSettings(env0)), ...(opts.token ? { CF_TOKEN: opts.token } : {}) };
  const at = opts.now ?? Date.now();
  const say = opts.progress ?? (() => {});
  const steps: string[] = [];
  let findings: Finding[] = [];
  let zoneName: string | undefined;
  let mailHost = "";
  let worker: string | undefined;
  let error: string | undefined;
  try {
    if (!env.CF_TOKEN) throw new ProvisionError("CF_TOKEN is not set on this Worker");
    const prev = await readProvision(env.DB);
    const host = opts.host ?? "";
    worker = workerNameOf(host) ?? prev?.worker ?? "koyo";
    if (!NAME.test(worker)) throw new ProvisionError(`invalid worker name "${worker}"`);
    const cf = new CF(env.CF_TOKEN);
    if (uiOf(env)) say("Attaching the UI hostname");
    const uiError = await attachUi(cf, env, worker, steps);
    say("Locating the mail zone");
    const r = await resolveZone(cf, env).catch((e) => {
      throw uiError && e instanceof ProvisionError ? new ProvisionError(`${e.message}; ${uiError}`, e.zones) : e;
    });
    const { zone } = r;
    zoneName = zone.name;
    mailHost = r.mailHost;
    if (!HOSTNAME.test(mailHost)) throw new ProvisionError(`invalid MAIL_HOST "${mailHost}"`);
    if (r.autoSelected) {
      await putSetting(env.DB, MAIL_HOST_KEY, mailHost);
      forgetMailHost(env);
      steps.push(`Mail domain auto-selected: ${mailHost}`);
    }

    say("Checking DNS records");
    const domain = await domainFindings(cf, zone, mailHost);
    findings = domain;
    if (domain.some((f) => f.level === "fail")) throw new ProvisionError(`DNS checks failed; fix the items marked ✖ and the next check will retry${uiError ? `; ${uiError}` : ""}`);

    say("Enabling Email Routing");
    const records = await cf.dnsRecords(zone.id);
    const status = await cf.routingStatus(zone.id).catch(() => ({ enabled: false }));
    const hasMx = records.some((x) => x.type === "MX" && x.name.toLowerCase() === zone.name.toLowerCase() && CF_MX.test(x.content));
    if (!hasMx || !status.enabled) {
      await cf.enableRouting(zone.id);
      steps.push("Enabled Email Routing");
    }
    const required = await cf.requiredDns(zone.id).catch(() => null);
    if (required && missingRoutingDns(required, await cf.dnsRecords(zone.id), zone.name).length) {
      if (mailHost === zone.name) await cf.enableRouting(zone.id);
      else await cf.enableDns(zone.id, mailHost);
      steps.push("Added missing Email Routing DNS records (MX, SPF)");
    }
    say("Pointing the catch-all at the Worker");
    const all = await cf.catchAll(zone.id).catch(() => null);
    if (!catchAllOk(all, worker)) {
      await cf.setCatchAll(zone.id, { name: "koyo catch-all", enabled: true, matchers: [{ type: "all" }], actions: [{ type: "worker", value: [worker] }] });
      steps.push(`Catch-all now routes to Worker "${worker}"`);
    }

    findings = [...domain, ...(await routingFindings(cf, zone, worker))];
    if (uiError) throw new ProvisionError(uiError);
  } catch (e) {
    error = (e as Error).message;
    if (!(e instanceof ProvisionError) && !(e instanceof CfError)) error = `unexpected error: ${error}`;
  }
  const rec: ProvisionRecord = { at, ok: !error, zone: zoneName, mailHost, worker, ui: uiOf(env), steps, findings, ...(error ? { error } : {}) };
  try {
    await putSetting(env.DB, PROVISION_KEY, JSON.stringify(rec));
  } catch {
    /* recording is best effort */
  }
  return rec;
}

/** Cron trigger: provision when there is no successful record or it is older than 24 h. */
export async function provisionIfStale(env0: Env, now = Date.now()): Promise<void> {
  if (!env0.CF_TOKEN) return;
  const env = await withSettings(env0);
  const rec = await readProvision(env.DB);
  if (upToDate(rec, env, now)) return;
  await provision(env, { now });
}

const nextPeek = new WeakMap<object, number>();

/** Public-route trigger: only with no record, or a failed one older than 10 min; cheap in-isolate gate first. */
export function provisionLazily(env: Env, ctx: { waitUntil(p: Promise<unknown>): void } | undefined, host: string, now = Date.now()): void {
  if (!ctx || !env.CF_TOKEN) return;
  if (now < (nextPeek.get(env.DB) ?? 0)) return;
  nextPeek.set(env.DB, now + PEEK_MS);
  ctx.waitUntil(
    (async () => {
      const rec = await readProvision(env.DB);
      const ui = uiOf(await withSettings(env));
      if (rec && ((rec.ok && (rec.ui ?? "") === ui) || now - rec.at < RETRY_MS)) {
        if (rec && !rec.ok) nextPeek.set(env.DB, rec.at + RETRY_MS);
        return;
      }
      nextPeek.set(env.DB, now + RETRY_MS);
      await provision(env, { host, now });
    })().catch(() => {}),
  );
}

export const resetProvisionGate = (env: Env) => nextPeek.delete(env.DB);
