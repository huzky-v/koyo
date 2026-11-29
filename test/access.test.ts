import { beforeEach, describe, expect, test } from "bun:test";
import { detectAccess, resetAccessCache, verifyAccess } from "../src/access";
import { createApp } from "../src/routes";
import { createTestDb } from "./d1";
import type { Env, HubStub } from "../src/types";

const TEAM = "acme.cloudflareaccess.com";
const AUD = "aud-123";
const b64u = (b: ArrayBuffer | string) => Buffer.from(typeof b === "string" ? b : new Uint8Array(b)).toString("base64url");

const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" };
const fetcher = async () => new Response(JSON.stringify({ keys: [jwk] }));

async function sign(claims: Record<string, unknown>, kid = "k1") {
  const h = b64u(JSON.stringify({ alg: "RS256", kid }));
  const p = b64u(JSON.stringify(claims));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64u(sig)}`;
}
const good = (extra: Record<string, unknown> = {}) => ({ aud: [AUD], iss: `https://${TEAM}`, exp: Math.floor(Date.now() / 1000) + 600, email: "me@example.com", ...extra });
const env = (extra: Record<string, unknown> = {}) => ({ DB: createTestDb(), MAIL_HOST: "mail.example.com", ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ...extra }) as unknown as Env;
const req = (jwt?: string) => new Request("https://koyo.test/api/config", { headers: jwt ? { "cf-access-jwt-assertion": jwt } : {} });

beforeEach(resetAccessCache);

describe("verifyAccess", () => {
  test("accepts a valid token and returns the email", async () => {
    expect(await verifyAccess(req(await sign(good())), env(), fetcher)).toBe("me@example.com");
  });

  test("accepts the CF_Authorization cookie", async () => {
    const r = new Request("https://koyo.test/api/config", { headers: { cookie: `x=1; CF_Authorization=${await sign(good())}` } });
    expect(await verifyAccess(r, env(), fetcher)).toBe("me@example.com");
  });

  test("rejects missing, wrong audience, wrong issuer, expired and unknown kid", async () => {
    expect(await verifyAccess(req(), env(), fetcher)).toBeNull();
    expect(await verifyAccess(req(await sign(good({ aud: ["other"] }))), env(), fetcher)).toBeNull();
    expect(await verifyAccess(req(await sign(good({ iss: "https://evil.cloudflareaccess.com" }))), env(), fetcher)).toBeNull();
    expect(await verifyAccess(req(await sign(good({ exp: 1 }))), env(), fetcher)).toBeNull();
    expect(await verifyAccess(req(await sign(good(), "nope")), env(), fetcher)).toBeNull();
  });

  test("rejects a tampered payload", async () => {
    const [h, , s] = (await sign(good())).split(".");
    expect(await verifyAccess(req(`${h}.${b64u(JSON.stringify(good({ email: "evil@example.com" })))}.${s}`), env(), fetcher)).toBeNull();
  });

  test("fails closed when the team domain is missing or invalid, or the key fetch fails", async () => {
    const jwt = await sign(good());
    expect(await verifyAccess(req(jwt), env({ ACCESS_TEAM_DOMAIN: "" }), fetcher)).toBeNull();
    expect(await verifyAccess(req(jwt), env({ ACCESS_TEAM_DOMAIN: "evil.example.com" }), fetcher)).toBeNull();
    expect(await verifyAccess(req(jwt), env(), async () => new Response("no", { status: 500 }))).toBeNull();
  });
});

describe("detectAccess", () => {
  test("returns the team and AUD of a validly signed token", async () => {
    expect(await detectAccess(req(await sign(good())), fetcher)).toEqual({ team: TEAM, aud: AUD });
  });

  test("rejects missing, forged and expired tokens", async () => {
    expect(await detectAccess(req(), fetcher)).toBeNull();
    const [h, , s] = (await sign(good())).split(".");
    expect(await detectAccess(req(`${h}.${b64u(JSON.stringify(good({ aud: ["forged"] })))}.${s}`), fetcher)).toBeNull();
    expect(await detectAccess(req(await sign(good({ exp: 1 }))), fetcher)).toBeNull();
    expect(await detectAccess(req("garbage"), fetcher)).toBeNull();
  });
});

describe("routes with Access enabled", () => {
  const hub: HubStub = { broadcast: async () => {}, fetch: async () => new Response("hub") };
  const app = createApp(() => hub);

  test("/api and /ws need Access even for public routes; healthz stays open", async () => {
    const e = env();
    expect((await app.fetch(new Request("https://koyo.test/api/config"), e)).status).toBe(401);
    expect((await app.fetch(new Request("https://koyo.test/api/generate", { method: "POST" }), e)).status).toBe(401);
    expect((await app.fetch(new Request("https://koyo.test/ws", { headers: { upgrade: "websocket" } }), e)).status).toBe(401);
    expect((await app.fetch(new Request("https://koyo.test/healthz"), e)).status).toBe(200);
  });

  test("Access disabled (no AUD) falls back to the passcode guard", async () => {
    const e = env({ ACCESS_AUD: "" });
    expect((await app.fetch(new Request("https://koyo.test/api/generate", { method: "POST" }), e)).status).toBe(503);
  });

  test("passcode login is not available while Access is on", async () => {
    const e = env();
    expect((await app.fetch(new Request("https://koyo.test/api/login", { method: "POST", body: "{}" }), e)).status).toBe(401);
  });

  test("misconfigured Access (AUD without team) denies everything", async () => {
    const e = env({ ACCESS_TEAM_DOMAIN: "" });
    expect((await app.fetch(new Request("https://koyo.test/api/config"), e)).status).toBe(401);
  });
});
