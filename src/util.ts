const enc = new TextEncoder();

export const now = () => Date.now();

export function toHex(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function b64url(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256hex(input: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(input)));
}

export async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

/** Constant-time string comparison via digest comparison. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256hex(a), sha256hex(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0 && a.length === b.length;
}

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export function randomLocalPart(length: number): string {
  const out: string[] = [];
  const limit = 256 - (256 % ALPHABET.length);
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < limit && out.length < length) out.push(ALPHABET[b % ALPHABET.length]);
    }
  }
  return out.join("");
}

/** Decode RFC 2047 encoded words (B/Q) so subjects are readable in lists. */
export function decodeMimeWords(input: string): string {
  return input
    .replace(/(=\?[^?]+\?[bBqQ]\?[^?]*\?=)\s+(?==\?)/g, "$1")
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, charset: string, enc2: string, text: string) => {
      try {
        let bytes: Uint8Array;
        if (enc2.toLowerCase() === "b") {
          bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
        } else {
          const t = text.replace(/_/g, " ");
          const arr: number[] = [];
          for (let i = 0; i < t.length; i++) {
            if (t[i] === "=" && /^[0-9a-fA-F]{2}$/.test(t.slice(i + 1, i + 3))) {
              arr.push(parseInt(t.slice(i + 1, i + 3), 16));
              i += 2;
            } else arr.push(t.charCodeAt(i));
          }
          bytes = Uint8Array.from(arr);
        }
        return new TextDecoder(charset).decode(bytes);
      } catch {
        return text;
      }
    });
}

export function clean(s: string, max: number): string {
  const v = s.replace(/[\r\n\t]+/g, " ").trim();
  return v.length > max ? `${v.slice(0, max - 1)}…` : v;
}

export function dayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}
