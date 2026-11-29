import { describe, expect, test } from "bun:test";
import { handleEmail, type InboundMessage } from "../src/email";
import { insertAddress, insertMessage, listMessages, purge, getAddress } from "../src/db";
import { decodeMimeWords } from "../src/util";
import { createTestDb } from "./d1";
import type { AddressRow, Env } from "../src/types";

const HOST = "mail.example.com";
const baseEnv = { MAIL_HOST: HOST };

function row(over: Partial<AddressRow>): AddressRow {
  return { address: "a@" + HOST, kind: "ephemeral", source: "api", owner: null, token_hash: null, label: null, valid_from: 0, valid_until: null, created_at: 0, ...over };
}

function msg(to: string, body = "Subject: hi\r\n\r\nhello", over: Partial<InboundMessage> = {}) {
  const bytes = new TextEncoder().encode(body);
  const rejects: string[] = [];
  const m: InboundMessage = {
    from: "sender@x.org",
    to,
    headers: new Headers({ subject: "=?UTF-8?B?w6l0w6k=?=" }),
    raw: new Response(bytes).body!,
    rawSize: bytes.length,
    setReject: (r) => rejects.push(r),
    ...over,
  };
  return { m, rejects };
}

const ctx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}) };

function setup(vars: Record<string, unknown> = {}) {
  const broadcasts: string[] = [];
  const env = { DB: createTestDb(), ...baseEnv, ...vars } as unknown as Env;
  const hub = () => ({ broadcast: async (_a: string, p: string) => void broadcasts.push(p), fetch: async () => new Response() });
  return { env, hub, broadcasts };
}

describe("inbound acceptance window", () => {
  test("accepts mail inside the validity window and stores it", async () => {
    const { env, hub, broadcasts } = setup();
    await insertAddress(env.DB, row({ valid_from: Date.now() - 1000, valid_until: Date.now() + 60_000 }));
    const { m, rejects } = msg("A@" + HOST);
    await handleEmail(m, env, ctx, hub);
    expect(rejects).toEqual([]);
    const list = await listMessages(env.DB, "a@" + HOST);
    expect(list).toHaveLength(1);
    expect(list[0].subject).toBe("été");
    await Promise.resolve();
    expect(broadcasts.length).toBe(1);
  });

  test("rejects unknown, expired and not-yet-valid addresses", async () => {
    const { env, hub } = setup();
    const t = Date.now();
    await insertAddress(env.DB, row({ address: "old@" + HOST, valid_until: t - 1 }));
    await insertAddress(env.DB, row({ address: "future@" + HOST, valid_from: t + 60_000, valid_until: null }));
    for (const to of ["nobody@" + HOST, "old@" + HOST, "future@" + HOST, "a@other.com"]) {
      const { m, rejects } = msg(to);
      await handleEmail(m, env, ctx, hub);
      expect(rejects[0], to).toStartWith("550");
    }
  });

  test("rejects when the address mailbox is full (50 messages)", async () => {
    const { env, hub } = setup();
    await insertAddress(env.DB, row({ valid_until: Date.now() + 60_000 }));
    for (let i = 0; i < 50; i++) {
      await insertMessage(env.DB, { id: `m${i}`, address: "a@" + HOST, from: "x", subject: "s", size: 1, receivedAt: Date.now(), raw: new Uint8Array([1]) });
    }
    const { m, rejects } = msg("a@" + HOST);
    await handleEmail(m, env, ctx, hub);
    expect(rejects[0]).toStartWith("452");
    expect(await listMessages(env.DB, "a@" + HOST)).toHaveLength(50);
  });

  test("the 1 MB limit is fixed and ignores MAX_MESSAGE_KB", async () => {
    const { env, hub } = setup({ MAX_MESSAGE_KB: "99999" });
    await insertAddress(env.DB, row({ valid_until: Date.now() + 60_000 }));
    const ok = msg("a@" + HOST, "x", { rawSize: 1024 * 1024 });
    await handleEmail(ok.m, env, ctx, hub);
    expect(ok.rejects).toEqual([]);
    const big = msg("a@" + HOST, "x", { rawSize: 1024 * 1024 + 1 });
    await handleEmail(big.m, env, ctx, hub);
    expect(big.rejects[0]).toStartWith("552");
  });

  test("rejects oversized mail before reading it", async () => {
    const { env, hub } = setup();
    await insertAddress(env.DB, row({}));
    const { m, rejects } = msg("a@" + HOST, "x", { rawSize: 2 * 1024 * 1024 });
    await handleEmail(m, env, ctx, hub);
    expect(rejects[0]).toStartWith("552");
  });
});

describe("purge", () => {
  test("removes long-expired ephemeral addresses and their mail; keeps reserved", async () => {
    const { env, hub } = setup();
    const t = Date.now();
    await insertAddress(env.DB, row({ address: "e@" + HOST, valid_until: t + 1000 }));
    await insertAddress(env.DB, row({ address: "r@" + HOST, kind: "reserved", valid_until: null }));
    await handleEmail(msg("e@" + HOST).m, env, ctx, hub);
    await purge(env.DB, t + 48 * 3_600_000, 24);
    expect(await getAddress(env.DB, "e@" + HOST)).toBeNull();
    expect(await listMessages(env.DB, "e@" + HOST)).toHaveLength(0);
    expect(await getAddress(env.DB, "r@" + HOST)).not.toBeNull();
  });
});

test("decodes mime words", () => {
  expect(decodeMimeWords("=?UTF-8?Q?caf=C3=A9_ok?=")).toBe("café ok");
  expect(decodeMimeWords("plain")).toBe("plain");
});
