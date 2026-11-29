import { getConfig } from "./config";
import { countMessages, getValidAddress, insertMessage } from "./db";
import type { Env, HubStub } from "./types";
import { clean, decodeMimeWords, now, randomToken } from "./util";

export interface InboundMessage {
  from: string;
  to: string;
  headers: Headers;
  raw: ReadableStream<Uint8Array>;
  rawSize: number;
  setReject(reason: string): void;
}

/**
 * Inbound mail. Order matters for the free-plan CPU budget: validity check and size check are cheap
 * rejects; the raw message is stored untouched and only parsed in the browser.
 */
export async function handleEmail(
  message: InboundMessage,
  env: Env,
  ctx: { waitUntil(p: Promise<unknown>): void },
  hub: () => HubStub,
) {
  const cfg = await getConfig(env);
  const at = now();
  const to = message.to.trim().toLowerCase();

  if (!cfg.mailHost || !to.endsWith(`@${cfg.mailHost}`)) return message.setReject("550 5.1.1 No such user");
  if (message.rawSize > cfg.maxMessageBytes) return message.setReject("552 5.3.4 Message too large");

  const valid = await getValidAddress(env.DB, to, at);
  if (!valid) return message.setReject("550 5.1.1 No such user");

  if ((await countMessages(env.DB, to)) >= cfg.maxMessagesPerAddress) return message.setReject("452 4.2.2 Mailbox full");

  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const id = `${at.toString(36)}-${randomToken(6)}`;
  const from = clean(message.from, 320);
  const subject = clean(decodeMimeWords(message.headers.get("subject") ?? ""), 300);
  await insertMessage(env.DB, { id, address: to, from, subject, size: raw.byteLength, receivedAt: at, raw });

  const meta = { id, from, subject, size: raw.byteLength, receivedAt: at };
  ctx.waitUntil(Promise.allSettled([hub().broadcast(to, JSON.stringify({ type: "mail", message: meta }))]));
}
