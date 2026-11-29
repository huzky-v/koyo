import type { Env } from "./types";

const TEAM = /^[a-z0-9-]+\.cloudflareaccess\.com$/;
const TTL_MS = 3_600_000;
const cache = new Map<string, { at: number; keys: Map<string, CryptoKey> }>();

type Fetcher = (input: string) => Promise<Response>;

const decode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
const parse = <T>(s: string) => JSON.parse(new TextDecoder().decode(decode(s))) as T;

/** Access enforcement is on whenever an application AUD is configured (set by `koyo`). */
export const accessEnabled = (env: Env) => !!env.ACCESS_AUD?.trim();

const teamOf = (env: Env) => (env.ACCESS_TEAM_DOMAIN ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");

async function loadKeys(team: string, fetcher: Fetcher, now: number, force: boolean) {
  const hit = cache.get(team);
  if (hit && !force && now - hit.at < TTL_MS) return hit.keys;
  const res = await fetcher(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`certs ${res.status}`);
  const { keys } = (await res.json()) as { keys: (JsonWebKey & { kid: string })[] };
  const out = new Map<string, CryptoKey>();
  for (const k of keys) out.set(k.kid, await crypto.subtle.importKey("jwk", k, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  cache.set(team, { at: now, keys: out });
  return out;
}

const tokenOf = (req: Request) =>
  req.headers.get("cf-access-jwt-assertion") ?? /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1] ?? null;

/** Returns the signed-in email when the request carries a valid Cloudflare Access JWT for this application, otherwise null. Fails closed on any error or misconfiguration. */
export async function verifyAccess(req: Request, env: Env, fetcher: Fetcher = (u) => fetch(u), now = Date.now()): Promise<string | null> {
  const team = teamOf(env);
  const aud = env.ACCESS_AUD?.trim();
  const jwt = tokenOf(req);
  if (!aud || !TEAM.test(team) || !jwt) return null;
  try {
    const [h, p, s] = jwt.split(".");
    if (!h || !p || !s) return null;
    const header = parse<{ alg?: string; kid?: string }>(h);
    if (header.alg !== "RS256" || !header.kid) return null;
    let key = (await loadKeys(team, fetcher, now, false)).get(header.kid);
    if (!key) key = (await loadKeys(team, fetcher, now, true)).get(header.kid);
    if (!key || !(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decode(s), new TextEncoder().encode(`${h}.${p}`)))) return null;
    const c = parse<{ aud?: string | string[]; iss?: string; exp?: number; nbf?: number; email?: string }>(p);
    const auds = Array.isArray(c.aud) ? c.aud : [c.aud];
    const sec = Math.floor(now / 1000);
    if (!auds.includes(aud) || c.iss !== `https://${team}` || !c.exp || c.exp <= sec || (c.nbf && c.nbf > sec + 60)) return null;
    return c.email ?? "";
  } catch {
    return null;
  }
}

/**
 * When this request already passed through a Cloudflare Access application (Access in front of the Worker's workers.dev URL), returns that
 * application's team domain and AUD, but only if the JWT's signature verifies against the team's published keys. Used by the setup wizard
 * so it can enforce the same Access application instead of asking for a passcode.
 */
export async function detectAccess(req: Request, fetcher: Fetcher = (u) => fetch(u), now = Date.now()): Promise<{ team: string; aud: string } | null> {
  const jwt = tokenOf(req);
  if (!jwt) return null;
  try {
    const claims = parse<{ aud?: string | string[]; iss?: string }>(jwt.split(".")[1] ?? "");
    const team = new URL(claims.iss ?? "").host.toLowerCase();
    const aud = (Array.isArray(claims.aud) ? claims.aud[0] : claims.aud)?.trim();
    if (!aud || !TEAM.test(team)) return null;
    return (await verifyAccess(req, { ACCESS_AUD: aud, ACCESS_TEAM_DOMAIN: team } as Env, fetcher, now)) === null ? null : { team, aud };
  } catch {
    return null;
  }
}

export const resetAccessCache = () => cache.clear();
