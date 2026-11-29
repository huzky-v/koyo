import { afterEach, describe, expect, test } from "bun:test";
import { createApp } from "../src/routes";
import { getSetting } from "../src/db";
import { complete, NONCE_KEY, SetupError } from "../src/setup";
import { createTestDb } from "./d1";
import { createProtectedDb } from "./passcode";
import type { Env } from "../src/types";

const hub = { broadcast: async () => {}, fetch: async () => new Response("hub") };
const app = createApp(() => hub);
const realFetch = globalThis.fetch;
afterEach(() => (globalThis.fetch = realFetch));

const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result, result_info: { page: 1, total_pages: 1 } }));
const zone = (id: string, name: string) => ({ id, name, status: "active", name_servers: [], account: { id: "acc", name: "me" } });

/** Fake Cloudflare: the token can read the deployment's D1 only when `owner` is true. */
function fakeCloudflare(env: Env, owner = true) {
  const calls: { call: string; body?: unknown }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const call = `${init?.method ?? "GET"} ${url.pathname}`;
    calls.push({ call, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (call === "GET /client/v4/user/tokens/verify") return ok({ status: "active" });
    if (call.endsWith("/settings")) return ok({ bindings: [{ type: "d1", name: "DB", id: "db1" }] });
    if (call === "GET /client/v4/accounts") return ok([{ id: "acc", name: "me" }]);
    if (call === "GET /client/v4/accounts/acc/d1/database") return ok([{ uuid: "db1", name: "koyo" }]);
    if (call === "POST /client/v4/accounts/acc/d1/database/db1/query") {
      const nonce = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(NONCE_KEY).first<{ value: string }>();
      return ok([{ results: [{ value: owner ? nonce?.value : "someone-else" }] }]);
    }
    if (call === "GET /client/v4/zones") return ok([zone("z1", "example.com")]);
    if (call === "GET /client/v4/zones/z1") return ok(zone("z1", "example.com"));
    if (url.pathname.endsWith("/dns_records")) return ok([]);
    if (call === "GET /client/v4/accounts/acc/access/organizations") return ok({ auth_domain: "team.cloudflareaccess.com" });
    if (call === "GET /client/v4/accounts/acc/access/apps") return ok([]);
    if (call === "POST /client/v4/accounts/acc/access/apps") return ok({ id: "app1", aud: "aud-123" });
    return ok({});
  }) as never;
  return calls;
}

const fresh = () => ({ DB: createTestDb() }) as unknown as Env;
const post = (env: Env, path: string, body: unknown) =>
  app.fetch(new Request(`https://koyo.workers.dev${path}`, { method: "POST", body: JSON.stringify(body) }), env);
const get = (env: Env, path: string) => app.fetch(new Request(`https://koyo.workers.dev${path}`), env);

/** Runs the wizard's last step the way the WebSocket does and reports the HTTP-like outcome. */
async function finish(env: Env, form: Record<string, string>, host = "koyo.workers.dev", access: { team: string; aud: string } | null = null) {
  const stages: string[] = [];
  try {
    const result = await complete(env, host, form as never, { access, progress: (l) => stages.push(l) });
    return { status: 200, result, stages };
  } catch (e) {
    if (e instanceof SetupError) return { status: e.status, error: e.message, stages };
    throw e;
  }
}

const FORM = { token: "tok", mailHost: "mail.example.com", passcode: "correct horse 1" };

describe("first-run setup wizard", () => {
  test("an unconfigured deployment reports setup and refuses everything else", async () => {
    const env = fresh();
    expect(await (await get(env, "/api/config")).json()).toEqual({ setup: true, configured: false });
    expect((await get(env, "/api/setup")).status).toBe(200);
    expect((await post(env, "/api/generate", {})).status).toBe(503);
  });

  test("a token that cannot read this deployment's database is refused and nothing changes", async () => {
    const env = fresh();
    fakeCloudflare(env, false);
    expect((await post(env, "/api/setup/verify", { token: "tok" })).status).toBe(401);
    expect((await finish(env, FORM)).status).toBe(401);
    expect(await getSetting(env.DB, "passcodeHash")).toBeNull();
    expect(await getSetting(env.DB, "mailHost")).toBeNull();
  });

  test("the ownership check stays inside the subrequest budget however many accounts the token sees", async () => {
    const env = fresh();
    const calls = fakeCloudflare(env, false);
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/accounts?per_page=50") ? ok(Array.from({ length: 45 }, (_, i) => ({ id: `a${i}`, name: `n${i}` }))) : inner(input, init)) as never;
    const res = await post(env, "/api/setup/verify", { token: "tok" });
    expect(res.status).toBe(400);
    expect(calls.length).toBeLessThanOrEqual(26);
  });

  test("the nonce is never exposed", async () => {
    const env = fresh();
    fakeCloudflare(env);
    const res = await post(env, "/api/setup/verify", { token: "tok" });
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ account: "me", zones: ["example.com"], access: false });
    expect(text).not.toContain((await getSetting(env.DB, NONCE_KEY))!);
  });

  test("owner completes setup with a passcode: settings stored, secret set, progress reported, wizard closes", async () => {
    const env = fresh();
    const calls = fakeCloudflare(env);
    const res = await finish(env, FORM);
    expect(res.status).toBe(200);
    expect(res.stages).toEqual(expect.arrayContaining(["Verifying your API token", "Checking your domains", "Storing the API token as a Worker secret", "Saving your settings", "Enabling Email Routing"]));
    expect(res.result?.record.error).toBeUndefined();
    expect(await getSetting(env.DB, "mailHost")).toBe("mail.example.com");
    expect(await getSetting(env.DB, "passcodeHash")).toMatch(/^\$2[aby]\$/);
    expect(await getSetting(env.DB, "passcodeHash")).not.toContain(FORM.passcode);
    expect(await getSetting(env.DB, NONCE_KEY)).toBeNull();
    const secret = calls.find((c) => c.call.endsWith("/workers/scripts/koyo/secrets"));
    expect(secret?.body).toMatchObject({ name: "CF_TOKEN", text: "tok" });
    expect(calls.some((c) => c.call.includes("/email/routing"))).toBe(true);
    expect((await get(env, "/api/setup")).status).toBe(404);
    expect((await finish(env, FORM)).status).toBe(404);
    expect((await get(env, "/api/config")).status).toBe(401);
  });

  test("the wizard socket refuses plain requests and a finished setup", async () => {
    const env = fresh();
    expect((await get(env, "/api/setup/ws")).status).toBe(426);
    const done = { DB: createProtectedDb() } as unknown as Env;
    expect((await app.fetch(new Request("https://koyo.workers.dev/api/setup/ws", { headers: { upgrade: "websocket" } }), done)).status).toBe(404);
  });

  test("the Worker name comes from the workers.dev hostname", async () => {
    const env = fresh();
    const calls = fakeCloudflare(env);
    await finish(env, FORM, "my-mail.me.workers.dev");
    expect(calls.some((c) => c.call === "PUT /client/v4/accounts/acc/workers/scripts/my-mail/secrets")).toBe(true);
  });

  test("a mail domain outside the account's zones is rejected before anything is written", async () => {
    const env = fresh();
    const calls = fakeCloudflare(env);
    const res = await finish(env, { ...FORM, mailHost: "mail.other.org" });
    expect(res.status).toBe(400);
    expect(await getSetting(env.DB, "passcodeHash")).toBeNull();
    expect(calls.some((c) => c.call.endsWith("/secrets"))).toBe(false);
  });

  test("weak passcodes are rejected", async () => {
    const env = fresh();
    fakeCloudflare(env);
    expect((await finish(env, { ...FORM, passcode: "short" })).status).toBe(400);
  });

  test("when Access already fronts the Worker, no passcode is needed: its team and AUD are enforced instead", async () => {
    const env = fresh();
    fakeCloudflare(env);
    const access = { team: "team.cloudflareaccess.com", aud: "aud-123" };
    const withUi = await finish(env, { token: "tok", mailHost: "mail.example.com", uiHostname: "inbox.example.com" }, "koyo.workers.dev", access);
    expect(withUi.status).toBe(400);
    const res = await finish(env, { token: "tok", mailHost: "mail.example.com" }, "koyo.workers.dev", access);
    expect(res.status).toBe(200);
    expect(res.result?.access).toBe(true);
    expect(await getSetting(env.DB, "accessAud")).toBe("aud-123");
    expect(await getSetting(env.DB, "accessTeam")).toBe("team.cloudflareaccess.com");
    expect(await getSetting(env.DB, "passcodeHash")).toBeNull();
    expect((await get(env, "/api/setup")).status).toBe(404);
    expect((await get(env, "/api/config")).status).toBe(401);
  });

  test("an Access team that is not the token's account's team is refused", async () => {
    const env = fresh();
    fakeCloudflare(env);
    const res = await finish(env, { token: "tok", mailHost: "mail.example.com" }, "koyo.workers.dev", { team: "evil.cloudflareaccess.com", aud: "x" });
    expect(res.status).toBe(400);
    expect(await getSetting(env.DB, "accessAud")).toBeNull();
  });

  test("without Access a passcode is mandatory", async () => {
    const env = fresh();
    fakeCloudflare(env);
    expect((await finish(env, { token: "tok", mailHost: "mail.example.com" })).status).toBe(400);
  });

  test("a deployment configured by `koyo` never exposes the wizard", async () => {
    const env = { DB: createProtectedDb() } as unknown as Env;
    expect((await get(env, "/api/setup")).status).toBe(404);
    expect((await post(env, "/api/setup/verify", { token: "x" })).status).toBe(404);
  });

  test("a D1 read failure keeps the wizard closed", async () => {
    const db = { prepare: () => { throw new Error("d1 down"); } } as unknown as D1Database;
    const env = { DB: db } as unknown as Env;
    expect((await get(env, "/api/setup")).status).toBe(404);
    expect((await post(env, "/api/setup/verify", { token: "x" })).status).toBe(404);
  });

  test("setup attempts are rate limited", async () => {
    const env = { ...fresh(), RL_LOGIN: { limit: async () => ({ success: false }) } } as unknown as Env;
    expect((await post(env, "/api/setup/verify", { token: "x" })).status).toBe(429);
  });
});
