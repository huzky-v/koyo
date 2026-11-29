import { describe, expect, test } from "bun:test";
import { createApp, PUBLIC_ROUTES } from "../src/routes";
import { dayKey } from "../src/util";
import { COOKIE, createProtectedDb, PASSCODE } from "./passcode";
import { createTestDb } from "./d1";
import { getSetting } from "../src/db";
import type { Env, HubStub } from "../src/types";

const HOST = "mail.example.com";
const hub: HubStub = { broadcast: async () => {}, fetch: async () => new Response("hub") };

const makeEnv = (extra: Record<string, unknown> = {}): Env => ({ DB: createProtectedDb(), MAIL_HOST: HOST, ...extra }) as unknown as Env;

const app = createApp(() => hub);
const bare = (env: Env, path: string, init: RequestInit = {}) => app.fetch(new Request(`https://koyo.test${path}`, init), env);
const call = (env: Env, path: string, init: RequestInit = {}) => bare(env, path, { ...init, headers: { cookie: COOKIE, ...(init.headers as Record<string, string>) } });
const generate = async (env: Env) => (await (await call(env, "/api/generate", { method: "POST" })).json()) as { address: string; token: string };

describe("signed in, inbox token is the per-inbox credential", () => {
  test("every route outside PUBLIC_ROUTES rejects callers without a token", async () => {
    const env = makeEnv();
    const routes = app.routes.filter((r) => r.method !== "ALL");
    expect(routes.length).toBeGreaterThan(5);
    for (const r of routes) {
      if (PUBLIC_ROUTES.has(`${r.method} ${r.path}`)) continue;
      const res = await call(env, r.path.replace(/:\w+/g, "x"), { method: r.method, headers: r.path === "/ws" ? { upgrade: "websocket" } : {} });
      expect([401, 403], `${r.method} ${r.path} -> ${res.status}`).toContain(res.status);
    }
  });

  test("unknown /api paths are plain 404s", async () => {
    expect((await call(makeEnv(), "/api/nope")).status).toBe(404);
  });

  test("admin endpoints do not exist", async () => {
    const env = makeEnv();
    for (const path of ["/auth/login", "/api/session", "/api/admin/status"]) expect((await call(env, path, { method: "POST" })).status).toBe(404);
  });

  test("a signed-in user can generate; the inbox needs its own token", async () => {
    const env = makeEnv();
    const gen = await call(env, "/api/generate", { method: "POST" });
    expect(gen.status).toBe(201);
    const { address, token } = (await gen.json()) as { address: string; token: string };
    expect(address.endsWith(`@${HOST}`)).toBe(true);
    expect((await call(env, `/api/inbox/${address}`)).status).toBe(401);
    expect((await call(env, `/api/inbox/${address}`, { headers: { authorization: "Bearer wrong" } })).status).toBe(403);
    expect((await call(env, `/api/inbox/${address}`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
  });

  test("one inbox's token cannot open another inbox", async () => {
    const env = makeEnv();
    const a = await generate(env);
    const b = await generate(env);
    expect((await call(env, `/api/inbox/${b.address}`, { headers: { authorization: `Bearer ${a.token}` } })).status).toBe(403);
    expect((await call(env, `/api/inbox/nobody@${HOST}`, { headers: { authorization: `Bearer ${a.token}` } })).status).toBe(403);
  });

  test("config exposes the fixed 1 MB limit and no secrets", async () => {
    const body = (await (await call(makeEnv({ CF_TOKEN: "secret" }), "/api/config")).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ configured: true, mailHost: HOST, maxMessageKb: 1024 });
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  test("the payload limit cannot be configured", async () => {
    const body = (await (await call(makeEnv({ MAX_MESSAGE_KB: "999999" }), "/api/config")).json()) as { maxMessageKb: number };
    expect(body.maxMessageKb).toBe(1024);
  });

  test("daily cap returns 503 and stops creating addresses", async () => {
    const env = makeEnv();
    await env.DB.prepare("INSERT INTO counters (key, n) VALUES (?, ?)").bind(`gen:${dayKey(Date.now())}`, 4999).run();
    const statuses = [];
    for (let i = 0; i < 2; i++) statuses.push((await call(env, "/api/generate", { method: "POST" })).status);
    expect(statuses).toEqual([201, 503]);
  });

  test("rate limiter binding returns 429", async () => {
    const env = makeEnv({ RL_GENERATE: { limit: async () => ({ success: false }) } });
    expect((await call(env, "/api/generate", { method: "POST" })).status).toBe(429);
  });
});

describe("passcode guard (no Cloudflare Access)", () => {
  const login = (env: Env, passcode: unknown) => bare(env, "/api/login", { method: "POST", body: JSON.stringify({ passcode }) });

  test("api and ws reject callers without a session; healthz stays open", async () => {
    const env = makeEnv();
    expect((await bare(env, "/api/config")).status).toBe(401);
    expect((await bare(env, "/api/generate", { method: "POST" })).status).toBe(401);
    expect((await bare(env, "/ws", { headers: { upgrade: "websocket" } })).status).toBe(401);
    expect((await bare(env, "/healthz")).status).toBe(200);
  });

  test("a forged or tampered session cookie is rejected", async () => {
    const env = makeEnv();
    const [name, value] = COOKIE.split("=");
    const [exp, sig] = value.split(".");
    for (const cookie of [`${name}=${exp}.${sig.slice(0, -2)}xx`, `${name}=${Number(exp) + 1}.${sig}`, `${name}=1.${sig}`, `${name}=garbage`]) {
      expect((await bare(env, "/api/config", { headers: { cookie } })).status).toBe(401);
    }
  });

  test("the right passcode returns an HttpOnly session cookie that opens the api", async () => {
    const env = makeEnv();
    const res = await login(env, PASSCODE);
    expect(res.status).toBe(200);
    const set = res.headers.get("set-cookie") ?? "";
    expect(set).toContain("HttpOnly");
    expect(set).toContain("SameSite=Strict");
    expect(set).toContain("Secure");
    const cookie = set.split(";")[0];
    expect((await bare(env, "/api/config", { headers: { cookie } })).status).toBe(200);
  });

  test("wrong, empty, non-string and too-short passcodes are refused", async () => {
    const env = makeEnv();
    for (const p of ["wrong passcode", "", 12345678, null, "short"]) expect((await login(env, p)).status).toBe(401);
    expect((await bare(env, "/api/login", { method: "POST", body: "not json" })).status).toBe(401);
  });

  test("login is rate limited", async () => {
    const env = makeEnv({ RL_LOGIN: { limit: async () => ({ success: false }) } });
    expect((await login(env, PASSCODE)).status).toBe(429);
  });

  test("logout clears the cookie", async () => {
    const res = await bare(makeEnv(), "/api/logout", { method: "POST" });
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  test("no stored passcode fails closed", async () => {
    const env = makeEnv({ DB: createTestDb() });
    expect((await call(env, "/api/generate", { method: "POST" })).status).toBe(503);
    expect((await login(env, PASSCODE)).status).toBe(503);
    expect(await (await call(env, "/api/config")).json()).toEqual({ setup: true, configured: false });
  });

  test("only a bcrypt hash is stored, never the passcode", async () => {
    const stored = await getSetting(makeEnv().DB, "passcodeHash");
    expect(stored).toMatch(/^\$2[aby]\$\d\d\$/);
    expect(stored).not.toContain(PASSCODE);
  });

  test("config tells the UI a passcode is in use", async () => {
    expect(((await (await call(makeEnv(), "/api/config")).json()) as { passcode: boolean }).passcode).toBe(true);
  });
});
