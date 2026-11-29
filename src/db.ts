import type { AddressRow, MessageMeta } from "./types";
import { dayKey } from "./util";

export function toBytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (Array.isArray(v)) return Uint8Array.from(v as number[]);
  return new Uint8Array();
}

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const r = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return r?.value ?? null;
}

export async function getSettings(db: D1Database, keys: string[]): Promise<Record<string, string>> {
  const rows = await db.prepare(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => "?").join(",")})`).bind(...keys).all<{ key: string; value: string }>();
  return Object.fromEntries((rows.results ?? []).map((r) => [r.key, r.value]));
}

export async function putSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value).run();
}

export async function deleteSetting(db: D1Database, key: string): Promise<void> {
  await db.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

export async function getAddress(db: D1Database, address: string): Promise<AddressRow | null> {
  return db.prepare("SELECT * FROM addresses WHERE address = ?").bind(address).first<AddressRow>();
}

/** The accept/reject rule for inbound mail: an address is valid only inside its window. */
export async function getValidAddress(db: D1Database, address: string, at: number): Promise<AddressRow | null> {
  return db
    .prepare(
      "SELECT * FROM addresses WHERE address = ? AND valid_from <= ? AND (valid_until IS NULL OR valid_until > ?)",
    )
    .bind(address, at, at)
    .first<AddressRow>();
}

export async function insertAddress(db: D1Database, row: AddressRow): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO addresses (address, kind, source, owner, token_hash, label, valid_from, valid_until, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(row.address, row.kind, row.source, row.owner, row.token_hash, row.label, row.valid_from, row.valid_until, row.created_at)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function countActiveEphemeral(db: D1Database, at: number): Promise<number> {
  const r = await db
    .prepare("SELECT COUNT(*) AS n FROM addresses WHERE kind = 'ephemeral' AND valid_until > ?")
    .bind(at)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

/** Daily counter with a read-before-write so rejected attempts cost no writes. */
export async function takeDaily(db: D1Database, name: string, cap: number, at: number): Promise<boolean> {
  const key = `${name}:${dayKey(at)}`;
  const cur = await db.prepare("SELECT n FROM counters WHERE key = ?").bind(key).first<{ n: number }>();
  if ((cur?.n ?? 0) >= cap) return false;
  await db
    .prepare("INSERT INTO counters (key, n) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET n = n + 1")
    .bind(key)
    .run();
  return true;
}

export async function extendAddress(db: D1Database, address: string, until: number): Promise<void> {
  await db.prepare("UPDATE addresses SET valid_until = ? WHERE address = ? AND kind = 'ephemeral'").bind(until, address).run();
}

export async function deleteAddress(db: D1Database, address: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM messages WHERE address = ?").bind(address),
    db.prepare("DELETE FROM addresses WHERE address = ?").bind(address),
  ]);
}

export async function insertMessage(
  db: D1Database,
  m: { id: string; address: string; from: string; subject: string; size: number; receivedAt: number; raw: Uint8Array },
): Promise<void> {
  await db
    .prepare("INSERT INTO messages (id, address, from_addr, subject, size, received_at, raw) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(m.id, m.address, m.from, m.subject, m.size, m.receivedAt, m.raw.buffer.slice(m.raw.byteOffset, m.raw.byteOffset + m.raw.byteLength))
    .run();
}

interface MessageRow {
  id: string;
  from_addr: string;
  subject: string;
  size: number;
  received_at: number;
}

const toMeta = (r: MessageRow): MessageMeta => ({
  id: r.id,
  from: r.from_addr,
  subject: r.subject,
  size: r.size,
  receivedAt: r.received_at,
});

export async function listMessages(db: D1Database, address: string, since = 0): Promise<MessageMeta[]> {
  const { results } = await db
    .prepare(
      "SELECT id, from_addr, subject, size, received_at FROM messages WHERE address = ? AND received_at > ? ORDER BY received_at DESC LIMIT 100",
    )
    .bind(address, since)
    .all<MessageRow>();
  return results.map(toMeta);
}

export async function getMessageRaw(db: D1Database, address: string, id: string): Promise<Uint8Array | null> {
  const r = await db.prepare("SELECT raw FROM messages WHERE id = ? AND address = ?").bind(id, address).first<{ raw: unknown }>();
  return r ? toBytes(r.raw) : null;
}

/** Delete expired ephemeral addresses (after a grace period), their mail, aged mail and stale counters. */
export async function purge(db: D1Database, at: number, retentionHours: number) {
  const cutoff = at - retentionHours * 3_600_000;
  await db.batch([
    db.prepare("DELETE FROM messages WHERE address IN (SELECT address FROM addresses WHERE valid_until IS NOT NULL AND valid_until < ?)").bind(cutoff),
    db.prepare("DELETE FROM addresses WHERE valid_until IS NOT NULL AND valid_until < ?").bind(cutoff),
    db.prepare("DELETE FROM messages WHERE received_at < ?").bind(cutoff),
    db.prepare("DELETE FROM counters WHERE key < ?").bind(`gen:${dayKey(at - 3 * 86_400_000)}`),
  ]);
}

export async function countMessages(db: D1Database, address: string): Promise<number> {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM messages WHERE address = ?").bind(address).first<{ n: number }>();
  return r?.n ?? 0;
}
