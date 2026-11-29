import { afterEach, describe, expect, test } from "bun:test";
import { createApp } from "../src/routes";
import { handleEmail, type InboundMessage } from "../src/email";
import { getConfig } from "../src/config";
import { getSetting } from "../src/db";
import { matchZone, provision, resetProvisionGate, provisionIfStale, readProvision } from "../src/provision";
import { COOKIE, createProtectedDb } from "./passcode";
import type { Env } from "../src/types";

const hub = { broadcast: async () => {}, fetch: async () => new Response("hub") };
const app = createApp(() => hub);
const realFetch = globalThis.fetch;
afterEach(() => (globalThis.fetch = realFetch));

const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result, result_info: { page: 1, total_pages: 1 } }));
const zone = (id: string, name: string, status = "active") => ({ id, name, status, name_servers: ["a.ns.cloudflare.com"], account: { id: "acc", name: "me" } });
const ZONE = zone("z1", "koyo.pw");
const MX = [{ id: "m", type: "MX", name: "koyo.pw", content: "route1.mx.cloudflare.net" }];

/** Stateful fake: mutating calls change what later reads return, so idempotency is observable. */
function fakeCloudflare(opts: { zones?: ReturnType<typeof zone>[]; records?: unknown[]; healthy?: boolean } = {}) {
  const zones = opts.zones ?? [ZONE];
  const calls: string[] = [];
  const st = { enabled: !!opts.healthy, records: opts.records ?? (opts.healthy ? MX : []), catchAll: opts.healthy ? { enabled: true, actions: [{ type: "worker", value: ["koyo"] }] } : null, domains: [] as unknown[], workersDev: true };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const call = `${init?.method ?? "GET"} ${url.pathname}`;
    calls.push(call);
    const z = zones.find((x) => url.pathname.startsWith(`/client/v4/zones/${x.id}`));
    const tail = z ? url.pathname.slice(`/client/v4/zones/${z.id}`.length) : "";
    switch (true) {
      case call === "GET /client/v4/zones": return ok(zones);
      case call === `GET /client/v4/zones/${z?.id}`: return ok(z);
      case tail === "/dns_records": return ok(st.records);
      case call.startsWith("GET") && tail === "/email/routing": return ok({ enabled: st.enabled });
      case call.startsWith("POST") && tail === "/email/routing/enable": st.enabled = true; st.records = MX; return ok({});
      case call.startsWith("GET") && tail === "/email/routing/dns": return ok([]);
      case call.startsWith("GET") && tail === "/email/routing/rules/catch_all":
        return st.catchAll ? ok(st.catchAll) : new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: "none" }] }), { status: 404 });
      case call.startsWith("PUT") && tail === "/email/routing/rules/catch_all": st.catchAll = JSON.parse(String(init!.body)); return ok({});
      case call.startsWith("GET") && url.pathname.endsWith("/workers/domains"): return ok(st.domains);
      case call.startsWith("PUT") && url.pathname.endsWith("/workers/domains"): st.domains = [JSON.parse(String(init!.body))]; return ok({});
      case call.startsWith("GET") && url.pathname.endsWith("/subdomain"): return ok({ enabled: st.workersDev });
      case call.startsWith("POST") && url.pathname.endsWith("/subdomain"): st.workersDev = JSON.parse(String(init!.body)).enabled; return ok({});
      default: return ok({});
    }
  }) as never;
  return { calls, st, mutations: () => calls.filter((c) => !c.startsWith("GET")) };
}

const makeEnv = (extra: Record<string, unknown> = {}) => ({ DB: createProtectedDb(), CF_TOKEN: "tok", ...extra }) as unknown as Env;
const ctxOf = () => {
  const p: Promise<unknown>[] = [];
  return { ctx: { waitUntil: (x: Promise<unknown>) => void p.push(x), passThroughOnException() {} } as unknown as ExecutionContext, done: () => Promise.all(p) };
};
const call = (env: Env, path: string, init: RequestInit = {}, ctx?: ExecutionContext) => app.fetch(new Request(`https://koyo.test${path}`, { ...init, headers: { cookie: COOKIE, ...(init.headers as Record<string, string>) } }), env, ctx);

describe("zone selection", () => {
  test("longest suffix wins", () => {
    const zs = [zone("a", "example.com"), zone("b", "mail.example.com"), zone("c", "ample.com")] as never[];
    expect(matchZone(zs, "x.mail.example.com")?.name).toBe("mail.example.com");
    expect(matchZone(zs, "example.com")?.name).toBe("example.com");
    expect(matchZone(zs, "notexample.com")).toBeUndefined();
  });

  test("subdomain MAIL_HOST resolves to its parent zone", async () => {
    fakeCloudflare();
    const rec = await provision(makeEnv({ MAIL_HOST: "tmp.koyo.pw" }));
    expect(rec.zone).toBe("koyo.pw");
    expect(rec.mailHost).toBe("tmp.koyo.pw");
  });

  test("empty MAIL_HOST + single active zone auto-selects and persists", async () => {
    const f = fakeCloudflare();
    const env = makeEnv({ MAIL_HOST: "" });
    const rec = await provision(env);
    expect(rec.ok).toBe(true);
    expect(await getSetting(env.DB, "mailHost")).toBe("koyo.pw");
    expect((await getConfig(env)).mailHost).toBe("koyo.pw");
    expect(f.mutations()).toContain("PUT /client/v4/zones/z1/email/routing/rules/catch_all");
  });

  test("several zones: no guessing, failure lists names", async () => {
    const f = fakeCloudflare({ zones: [ZONE, zone("z2", "other.dev")] });
    const env = makeEnv();
    const rec = await provision(env);
    expect(rec.ok).toBe(false);
    expect(rec.error).toContain("koyo.pw");
    expect(rec.error).toContain("other.dev");
    expect(rec.error).toContain("MAIL_HOST");
    expect(f.mutations()).toEqual([]);
    expect(await getSetting(env.DB, "mailHost")).toBeNull();
    expect((await readProvision(env.DB))?.ok).toBe(false);
  });
});

describe("provision", () => {
  test("first run enables routing, DNS and the catch-all; stores the record", async () => {
    const f = fakeCloudflare();
    const env = makeEnv({ MAIL_HOST: "koyo.pw" });
    const rec = await provision(env, { host: "koyo.test" });
    expect(rec.ok).toBe(true);
    expect(f.calls).toContain("POST /client/v4/zones/z1/email/routing/enable");
    expect(f.calls).toContain("PUT /client/v4/zones/z1/email/routing/rules/catch_all");
    expect(f.st.catchAll).toMatchObject({ actions: [{ type: "worker", value: ["koyo"] }] });
    expect(JSON.parse((await getSetting(env.DB, "provision"))!)).toMatchObject({ ok: true, zone: "koyo.pw" });
  });

  test("second run on a healthy setup makes no mutating calls", async () => {
    const f = fakeCloudflare();
    const env = makeEnv({ MAIL_HOST: "koyo.pw", UI_HOSTNAME: "ui.koyo.pw" });
    await provision(env);
    const first = f.mutations().length;
    expect(first).toBeGreaterThan(0);
    const rec = await provision(env);
    expect(rec.ok).toBe(true);
    expect(f.mutations().length).toBe(first);
  });

  test("UI_HOSTNAME is attached to the worker", async () => {
    const f = fakeCloudflare({ healthy: true });
    const rec = await provision(makeEnv({ MAIL_HOST: "koyo.pw", UI_HOSTNAME: "ui.koyo.pw" }));
    expect(rec.steps.join()).toContain("ui.koyo.pw");
    expect(f.calls).toContain("PUT /client/v4/accounts/acc/workers/domains");
    expect(f.st.domains[0]).toMatchObject({ hostname: "ui.koyo.pw", service: "koyo" });
    expect(f.st.workersDev).toBe(false);
  });

  test("foreign MX blocks provisioning and mutates nothing", async () => {
    const f = fakeCloudflare({ records: [{ id: "r", type: "MX", name: "koyo.pw", content: "aspmx.l.google.com" }] });
    const rec = await provision(makeEnv({ MAIL_HOST: "koyo.pw" }));
    expect(rec.ok).toBe(false);
    expect(rec.findings.some((x) => x.level === "fail")).toBe(true);
    expect(f.mutations()).toEqual([]);
  });

  test("no CF_TOKEN: no calls, nothing recorded", async () => {
    const f = fakeCloudflare();
    const env = makeEnv({ MAIL_HOST: "koyo.pw", CF_TOKEN: undefined });
    await provisionIfStale(env);
    const { ctx, done } = ctxOf();
    await call(env, "/api/config", {}, ctx);
    await done();
    expect(f.calls).toEqual([]);
    expect(await readProvision(env.DB)).toBeNull();
  });

  test("a CF error is recorded, never thrown", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }), { status: 403 })) as never;
    const env = makeEnv({ MAIL_HOST: "koyo.pw" });
    const rec = await provision(env);
    expect(rec.ok).toBe(false);
    expect(rec.error).toContain("Authentication error");
  });
});

describe("triggers", () => {
  test("lazy trigger via /api/config runs once, then cooldown / success suppress it", async () => {
    const f = fakeCloudflare();
    const env = makeEnv({ MAIL_HOST: "koyo.pw" });
    let c = ctxOf();
    await call(env, "/api/config", {}, c.ctx);
    await c.done();
    expect(f.mutations().length).toBeGreaterThan(0);
    const n = f.calls.length;
    c = ctxOf();
    await call(env, "/api/config", {}, c.ctx);
    await c.done();
    expect(f.calls.length).toBe(n);
  });

  test("failed record is not retried within 10 minutes (D1 cooldown)", async () => {
    const f = fakeCloudflare({ zones: [ZONE, zone("z2", "other.dev")] });
    const env = makeEnv();
    let c = ctxOf();
    await call(env, "/api/config", {}, c.ctx);
    await c.done();
    expect((await readProvision(env.DB))?.ok).toBe(false);
    const n = f.calls.length;
    // a fresh isolate (new gate) still respects the stored record
    resetProvisionGate(env);
    c = ctxOf();
    await call(env, "/api/config", {}, c.ctx);
    await c.done();
    expect(f.calls.length).toBe(n);
  });

  test("cron provisions when there is no record, and skips a fresh success", async () => {
    const f = fakeCloudflare();
    const env = makeEnv({ MAIL_HOST: "koyo.pw" });
    await provisionIfStale(env); // what `scheduled` in src/index.ts calls
    expect((await readProvision(env.DB))?.ok).toBe(true);
    const n = f.calls.length;
    await provisionIfStale(env);
    expect(f.calls.length).toBe(n);
    await provisionIfStale(env, Date.now() + 25 * 3600_000);
    expect(f.calls.length).toBeGreaterThan(n);
    expect(f.mutations().filter((m) => m.startsWith("PUT")).length).toBe(1);
  });
});

describe("unconfigured deployment", () => {
  test("fails closed: no generate, no inbound mail, config says not configured", async () => {
    const env = makeEnv();
    expect(((await (await call(env, "/api/config")).json()) as { configured: boolean }).configured).toBe(false);
    expect((await call(env, "/api/generate", { method: "POST" })).status).toBe(503);
    const rejects: string[] = [];
    await handleEmail({ from: "a@b.c", to: "x@koyo.pw", headers: new Headers(), raw: new Response("x").body!, rawSize: 1, setReject: (r) => rejects.push(r) } as InboundMessage, env, { waitUntil() {} }, () => hub);
    expect(rejects[0]).toContain("550");
  });
});
