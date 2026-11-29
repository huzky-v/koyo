import { getSetting, getSettings } from "./db";
import type { Env, RuntimeConfig } from "./types";

/** Fixed limits sized for the Cloudflare free plans. Only MAIL_HOST, UI_HOSTNAME and CF_TOKEN are user configurable. */
export const LIMITS = {
  defaultTtlMinutes: 10,
  maxTtlMinutes: 60,
  maxActiveAddresses: 2000,
  dailyGenerateCap: 5000,
  localPartLength: 12,
  /** One D1 row holds the raw message and rows max out at 2 MB. */
  maxMessageBytes: 1024 * 1024,
  maxMessagesPerAddress: 50,
  retentionHours: 24,
} as const;

export const configFrom = (mailHost: string): RuntimeConfig => ({ mailHost, ...LIMITS });

const HOST_TTL_MS = 30_000;
const hostCache = new WeakMap<object, { at: number; host: string }>();

export const MAIL_HOST_KEY = "mailHost";

/** MAIL_HOST pins the domain; otherwise the zone auto-selected by provisioning (cached briefly per isolate). Empty = not configured. */
export async function getMailHost(env: Env, at = Date.now()): Promise<string> {
  if (env.MAIL_HOST) return env.MAIL_HOST.toLowerCase();
  const hit = hostCache.get(env.DB);
  if (hit && at - hit.at < HOST_TTL_MS) return hit.host;
  const host = ((await getSetting(env.DB, MAIL_HOST_KEY).catch(() => null)) ?? "").toLowerCase();
  hostCache.set(env.DB, { at, host });
  return host;
}

export const forgetMailHost = (env: Env) => hostCache.delete(env.DB);

/** Missing mail host fails closed: no address can be generated or received. */
export async function getConfig(env: Env): Promise<RuntimeConfig> {
  return configFrom(await getMailHost(env));
}

export const UI_HOSTNAME_KEY = "uiHostname";
export const ACCESS_AUD_KEY = "accessAud";
export const ACCESS_TEAM_KEY = "accessTeam";

const settingsCache = new WeakMap<object, { at: number; env: Env }>();

/** The env with UI_HOSTNAME and the Access values filled in from D1 settings (written by the setup wizard) when the Wrangler vars are empty. Cached briefly per isolate. */
export async function withSettings(env: Env, at = Date.now()): Promise<Env> {
  if (env.UI_HOSTNAME && env.ACCESS_AUD && env.ACCESS_TEAM_DOMAIN) return env;
  const hit = settingsCache.get(env.DB);
  if (hit && at - hit.at < HOST_TTL_MS) return { ...env, ...hit.env };
  const s = await getSettings(env.DB, [UI_HOSTNAME_KEY, ACCESS_AUD_KEY, ACCESS_TEAM_KEY]).catch(() => ({}) as Record<string, string>);
  const overlay = {
    UI_HOSTNAME: env.UI_HOSTNAME || s[UI_HOSTNAME_KEY] || "",
    ACCESS_AUD: env.ACCESS_AUD || s[ACCESS_AUD_KEY] || "",
    ACCESS_TEAM_DOMAIN: env.ACCESS_TEAM_DOMAIN || s[ACCESS_TEAM_KEY] || "",
  } as Env;
  settingsCache.set(env.DB, { at, env: overlay });
  return { ...env, ...overlay };
}

export const forgetSettings = (env: Env) => settingsCache.delete(env.DB);
