import bcrypt from "bcryptjs";
import { getSetting } from "./db";
import type { Env } from "./types";
import { hmac, safeEqual } from "./util";

export const PASSCODE_MIN_LENGTH = 8;
/** bcrypt only reads the first 72 bytes, so longer passcodes would silently lose entropy. */
export const PASSCODE_MAX_BYTES = 72;
/** Cost 6 keeps a login inside the 10 ms free-plan CPU budget; only logins hash, requests carry a signed session cookie. */
export const BCRYPT_COST = 6;
export const PASSCODE_KEY = "passcodeHash";
export const SESSION_COOKIE = "koyo_session";
const SESSION_TTL_MS = 7 * 24 * 3_600_000;

/** Returns a human-readable problem with the passcode, or null when it is acceptable. */
export function passcodeProblem(passcode: string): string | null {
  if ([...passcode].length < PASSCODE_MIN_LENGTH) return `the passcode must be at least ${PASSCODE_MIN_LENGTH} characters`;
  if (new TextEncoder().encode(passcode).length > PASSCODE_MAX_BYTES) return `the passcode must be at most ${PASSCODE_MAX_BYTES} bytes`;
  return null;
}

export const hashPasscode = (passcode: string, cost = BCRYPT_COST) => bcrypt.hashSync(passcode, cost);
export const isBcryptHash = (v: unknown): v is string => typeof v === "string" && /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(v);

export function checkPasscode(passcode: string, hash: string): boolean {
  if (!isBcryptHash(hash) || passcodeProblem(passcode) !== null) return false;
  try {
    return bcrypt.compareSync(passcode, hash);
  } catch {
    return false;
  }
}

const HASH_TTL_MS = 30_000;
const hashCache = new WeakMap<object, { at: number; hash: string }>();

/** The bcrypt hash stored by `koyo` in D1 settings (cached briefly per isolate). Empty = no passcode set. */
export async function getPasscodeHash(env: Env, at = Date.now()): Promise<string> {
  const hit = hashCache.get(env.DB);
  if (hit && at - hit.at < HASH_TTL_MS) return hit.hash;
  const hash = (await getSetting(env.DB, PASSCODE_KEY).catch(() => null)) ?? "";
  hashCache.set(env.DB, { at, hash });
  return hash;
}

export const forgetPasscodeHash = (env: Env) => hashCache.delete(env.DB);

/** Session cookies are HMAC-signed with the stored hash, so changing the passcode invalidates every session. */
export async function createSession(hash: string, at = Date.now()): Promise<{ value: string; maxAge: number }> {
  const exp = at + SESSION_TTL_MS;
  return { value: `${exp}.${await hmac(hash, `koyo-session:${exp}`)}`, maxAge: SESSION_TTL_MS / 1000 };
}

export async function verifySession(cookieHeader: string | null | undefined, hash: string, at = Date.now()): Promise<boolean> {
  const raw = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`).exec(cookieHeader ?? "")?.[1];
  const [exp, sig] = raw?.split(".") ?? [];
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) <= at) return false;
  return safeEqual(sig, await hmac(hash, `koyo-session:${exp}`));
}
