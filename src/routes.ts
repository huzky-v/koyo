import { Hono } from "hono";
import { accessEnabled, detectAccess, verifyAccess } from "./access";
import { getConfig, withSettings } from "./config";
import { checkPasscode, createSession, getPasscodeHash, isBcryptHash, SESSION_COOKIE, verifySession } from "./passcode";
import { provisionLazily } from "./provision";
import { complete, needsSetup, SetupError, verify } from "./setup";
import {
  countActiveEphemeral,
  deleteAddress,
  extendAddress,
  getAddress,
  getMessageRaw,
  insertAddress,
  listMessages,
  takeDaily,
} from "./db";
import type { AddressRow, Env, HubStub, RateLimit, RuntimeConfig } from "./types";
import { now, randomLocalPart, randomToken, safeEqual, sha256hex } from "./util";

type Vars = { cfg: RuntimeConfig; eff: Env };
type Ctx = import("hono").Context<{ Bindings: Env; Variables: Vars }>;

/** Routes that skip the inbox token. Every other guarded route must go through `authorizeInbox`. Without Cloudflare Access they still need the passcode session, except `PASSCODE_OPEN`. */
export const PUBLIC_ROUTES = new Set(["GET /healthz", "GET /api/config", "POST /api/generate", "POST /api/login", "POST /api/logout", "GET /api/setup", "POST /api/setup/verify", "GET /api/setup/ws"]);
/** The only routes reachable without a passcode session (they establish or end one). */
const PASSCODE_OPEN = new Set(["POST /api/login", "POST /api/logout"]);
const GUARDED = /^\/(api|ws)(\/|$)/;

const json = (c: Ctx, body: unknown, status = 200) => c.json(body as never, status as never);
const fail = (c: Ctx, status: number, error: string) => json(c, { error }, status);

async function limited(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    return !(await rl.limit({ key })).success;
  } catch {
    return false;
  }
}

const bearer = (c: Ctx): string | null => {
  const h = c.req.header("authorization");
  const b = h?.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
  return b || c.req.query("token") || null;
};

/** Single ownership check used by every inbox route (REST and WebSocket): the inbox token is the only credential. */
async function authorizeInbox(c: Ctx, address: string): Promise<AddressRow | Response> {
  const token = bearer(c);
  if (!token) return fail(c, 401, "inbox token required");
  const row = await getAddress(c.env.DB, address.toLowerCase());
  if (!row || !row.token_hash || !(await safeEqual(await sha256hex(token), row.token_hash))) return fail(c, 403, "forbidden");
  if (row.kind === "ephemeral" && row.valid_until !== null && row.valid_until <= now()) return fail(c, 410, "expired");
  return row;
}

export function createApp(hubOf: (env: Env) => HubStub) {
  const app = new Hono<{ Bindings: Env; Variables: Vars }>();

  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    if (!GUARDED.test(url.pathname)) return next();
    c.set("cfg", await getConfig(c.env));
    const eff = await withSettings(c.env);
    c.set("eff", eff);
    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");

    const setup = /^\/api\/setup(\/|$)/.test(url.pathname);
    if (accessEnabled(eff)) {
      if (setup) return fail(c, 404, "not found");
      if ((await verifyAccess(c.req.raw, eff)) === null) return fail(c, 401, "cloudflare access required");
    }

    const route = `${c.req.method} ${url.pathname}`;
    if (!accessEnabled(eff)) {
      const hash = await getPasscodeHash(c.env);
      if (!isBcryptHash(hash)) {
        if (setup || route === "GET /api/config") return next();
        return fail(c, 503, "setup is not finished: open the site in a browser to complete it");
      }
      if (setup) return fail(c, 404, "not found");
      if (!PASSCODE_OPEN.has(route) && !(await verifySession(c.req.header("cookie"), hash))) return fail(c, 401, "passcode required");
    }

    if (!PUBLIC_ROUTES.has(route)) {
      const token = bearer(c);
      const key = token ? (await sha256hex(token)).slice(0, 16) : `ip:${c.req.header("cf-connecting-ip") ?? "unknown"}`;
      if (await limited(c.env.RL_API, key)) return fail(c, 429, "rate limited");
    }
    return next();
  });

  app.get("/healthz", (c) => c.text("ok"));

  const cookie = (c: Ctx, value: string, maxAge: number) =>
    `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${new URL(c.req.url).protocol === "https:" ? "; Secure" : ""}`;

  app.post("/api/login", async (c) => {
    if (accessEnabled(c.get("eff"))) return fail(c, 400, "passcode login is disabled while Cloudflare Access is on");
    if (await limited(c.env.RL_LOGIN, `ip:${c.req.header("cf-connecting-ip") ?? "unknown"}`)) return fail(c, 429, "too many attempts, try later");
    const body = (await c.req.json().catch(() => ({}))) as { passcode?: unknown };
    const hash = await getPasscodeHash(c.env);
    if (typeof body.passcode !== "string" || !checkPasscode(body.passcode, hash)) return fail(c, 401, "incorrect passcode");
    const session = await createSession(hash);
    c.header("set-cookie", cookie(c, session.value, session.maxAge));
    return json(c, { ok: true });
  });

  const setupGuard = async (c: Ctx) => {
    if (await limited(c.env.RL_LOGIN, `ip:${c.req.header("cf-connecting-ip") ?? "unknown"}`)) return fail(c, 429, "too many attempts, try later");
    if (!(await needsSetup(c.env))) return fail(c, 404, "not found");
    return null;
  };

  const setupFailure = (c: Ctx, e: unknown) => {
    if (e instanceof SetupError) return fail(c, e.status, e.message);
    return fail(c, 502, `setup failed: ${(e as Error).message}`);
  };

  app.get("/api/setup", async (c) => {
    if (!(await needsSetup(c.env))) return fail(c, 404, "not found");
    return json(c, { needed: true, host: new URL(c.req.url).host });
  });

  app.post("/api/setup/verify", async (c) => {
    const blocked = await setupGuard(c);
    if (blocked) return blocked;
    const body = (await c.req.json().catch(() => ({}))) as { token?: unknown };
    if (typeof body.token !== "string" || !body.token.trim()) return fail(c, 400, "enter the API token");
    try {
      return json(c, await verify(c.env, body.token.trim(), new URL(c.req.url).host, (await detectAccess(c.req.raw)) !== null));
    } catch (e) {
      return setupFailure(c, e);
    }
  });

  /** The wizard's last step runs over a WebSocket so the page can show each stage as it happens. The first message carries the form; the server then streams stages and ends with `done` or `error`. */
  app.get("/api/setup/ws", async (c) => {
    if (c.req.header("upgrade") !== "websocket") return fail(c, 426, "expected websocket");
    const blocked = await setupGuard(c);
    if (blocked) return blocked;
    const host = new URL(c.req.url).host;
    const access = await detectAccess(c.req.raw);
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    server.accept();
    const send = (msg: unknown) => {
      try {
        server.send(JSON.stringify(msg));
      } catch {
        /* the client went away */
      }
    };
    let started = false;
    const finished = new Promise<void>((resolve) => {
      server.addEventListener("close", () => resolve());
      server.addEventListener("message", async (ev) => {
        if (started) return;
        started = true;
        try {
          const b = JSON.parse(String(ev.data)) as Record<string, unknown>;
          const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : "");
          if (!str("token").trim()) throw new SetupError(400, "enter the API token");
          const done = await complete(
            c.env,
            host,
            { token: str("token").trim(), mailHost: str("mailHost"), uiHostname: str("uiHostname"), passcode: str("passcode") },
            { access, progress: (label) => send({ type: "stage", label }) },
          );
          send({ type: "done", ok: true, url: done.url, access: done.access, provision: done.record });
        } catch (e) {
          send({ type: "error", message: e instanceof SetupError ? e.message : `setup failed: ${(e as Error).message}` });
        }
        try {
          server.close(1000, "done");
        } catch {
          /* already closed */
        }
        resolve();
      });
    });
    try {
      c.executionCtx.waitUntil(finished);
    } catch {
      /* no execution context (tests) */
    }
    return new Response(null, { status: 101, webSocket: client });
  });

  app.post("/api/logout", (c) => {
    c.header("set-cookie", cookie(c, "", 0));
    return json(c, { ok: true });
  });

  app.get("/api/config", async (c) => {
    const cfg = c.get("cfg");
    if (!accessEnabled(c.get("eff")) && !isBcryptHash(await getPasscodeHash(c.env))) return json(c, { setup: true, configured: false });
    let ctx: { waitUntil(p: Promise<unknown>): void } | undefined;
    try {
      ctx = c.executionCtx;
    } catch {
      /* no execution context (tests) */
    }
    provisionLazily(c.env, ctx, new URL(c.req.url).host);
    return json(c, {
      configured: cfg.mailHost !== "",
      mailHost: cfg.mailHost,
      defaultTtlMinutes: cfg.defaultTtlMinutes,
      maxTtlMinutes: cfg.maxTtlMinutes,
      maxMessageKb: Math.floor(cfg.maxMessageBytes / 1024),
      passcode: !accessEnabled(c.get("eff")),
    });
  });

  app.post("/api/generate", async (c) => {
    const cfg = c.get("cfg");
    if (!cfg.mailHost) return fail(c, 503, "not configured yet: set MAIL_HOST (and CF_TOKEN) in the Worker variables");
    const body = (await c.req.json().catch(() => ({}))) as { ttlMinutes?: number };
    if (await limited(c.env.RL_GENERATE, `ip:${c.req.header("cf-connecting-ip") ?? "unknown"}`)) return fail(c, 429, "rate limited");
    if (!(await takeDaily(c.env.DB, "gen", cfg.dailyGenerateCap, now()))) return fail(c, 503, "daily limit reached, try later");
    if ((await countActiveEphemeral(c.env.DB, now())) >= cfg.maxActiveAddresses) return fail(c, 503, "busy, try later");

    const ttl = Math.min(Math.max(Math.floor(Number(body.ttlMinutes) || cfg.defaultTtlMinutes), 1), cfg.maxTtlMinutes);
    const token = randomToken(32);
    const token_hash = await sha256hex(token);
    const at = now();
    for (let i = 0; i < 3; i++) {
      const address = `${randomLocalPart(cfg.localPartLength)}@${cfg.mailHost}`;
      const row: AddressRow = {
        address,
        kind: "ephemeral",
        source: "api",
        owner: null,
        token_hash,
        label: null,
        valid_from: at,
        valid_until: at + ttl * 60_000,
        created_at: at,
      };
      if (await insertAddress(c.env.DB, row)) return json(c, { address, token, expiresAt: row.valid_until }, 201);
    }
    return fail(c, 503, "could not allocate address");
  });

  app.get("/api/inbox/:address", async (c) => {
    const row = await authorizeInbox(c, c.req.param("address"));
    if (row instanceof Response) return row;
    const since = Number(c.req.query("since")) || 0;
    return json(c, { address: row.address, expiresAt: row.valid_until, messages: await listMessages(c.env.DB, row.address, since) });
  });

  app.get("/api/inbox/:address/messages/:id", async (c) => {
    const row = await authorizeInbox(c, c.req.param("address"));
    if (row instanceof Response) return row;
    const raw = await getMessageRaw(c.env.DB, row.address, c.req.param("id"));
    if (!raw) return fail(c, 404, "not found");
    return new Response(raw, { headers: { "content-type": "message/rfc822", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
  });

  app.post("/api/inbox/:address/extend", async (c) => {
    const row = await authorizeInbox(c, c.req.param("address"));
    if (row instanceof Response) return row;
    if (row.kind !== "ephemeral") return fail(c, 400, "not extendable");
    const cfg = c.get("cfg");
    const body = (await c.req.json().catch(() => ({}))) as { minutes?: number };
    const add = Math.max(1, Math.floor(Number(body.minutes) || cfg.defaultTtlMinutes));
    const until = now() + Math.min(add, cfg.maxTtlMinutes) * 60_000;
    await extendAddress(c.env.DB, row.address, until);
    return json(c, { address: row.address, expiresAt: until });
  });

  app.delete("/api/inbox/:address", async (c) => {
    const row = await authorizeInbox(c, c.req.param("address"));
    if (row instanceof Response) return row;
    await deleteAddress(c.env.DB, row.address);
    return json(c, { ok: true });
  });

  app.get("/ws", async (c) => {
    if (c.req.header("upgrade") !== "websocket") return fail(c, 426, "expected websocket");
    const row = await authorizeInbox(c, c.req.query("address") ?? "");
    if (row instanceof Response) return row;
    const req = new Request(c.req.raw);
    req.headers.set("x-koyo-address", row.address);
    return hubOf(c.env).fetch(req);
  });

  app.notFound(async (c) => {
    if (GUARDED.test(new URL(c.req.url).pathname)) return fail(c, 404, "not found");
    if (c.env.ASSETS) return c.env.ASSETS.fetch(c.req.raw);
    return c.text("not found", 404);
  });

  return app;
}
