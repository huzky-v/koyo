import PostalMime from "postal-mime";

export interface ParsedMail {
  subject: string;
  from: string;
  to: string;
  date: string;
  /** Complete, locked-down document for a sandboxed iframe. */
  doc: string;
  attachments: { name: string; size: number; url: string }[];
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

// No scripts, no network: remote images/trackers are blocked, only inline data: images render.
const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`;
const DOC_STYLE = `<style>:root{color-scheme:light}body{margin:16px 20px;background:#fff;color:#1c1917;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;font-size:14.5px;line-height:1.6;overflow-wrap:anywhere}a{color:#c2410c}img{max-width:100%;height:auto}blockquote{margin:12px 0;padding-left:12px;border-left:3px solid #e6e0d6;color:#57534e}pre{margin:0;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:13.5px;line-height:1.62;color:#1c1917}</style>`;

export async function parseMail(raw: ArrayBuffer): Promise<ParsedMail> {
  const m = await PostalMime.parse(raw);
  const toBytes = (c: string | ArrayBuffer | Uint8Array) => (typeof c === "string" ? new TextEncoder().encode(c) : new Uint8Array(c));
  const toBase64 = (b: Uint8Array) => {
    let s = "";
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return btoa(s);
  };
  // Inline images (cid: references) become data: URIs and are not listed as attachments.
  const norm = (id: string) => id.replace(/^<|>$/g, "");
  let html = m.html;
  const inlined = new Set<unknown>();
  if (html) {
    for (const a of m.attachments ?? []) {
      if (!a.contentId || !a.mimeType?.startsWith("image/")) continue;
      const cid = norm(a.contentId);
      const re = new RegExp(`cid:${cid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "gi");
      if (!re.test(html)) continue;
      html = html.replace(re, `data:${a.mimeType};base64,${toBase64(toBytes(a.content))}`);
      inlined.add(a);
    }
  }
  const body = html
    ? html
    : `<pre>${escapeHtml(m.text ?? "(empty message)")}</pre>`;
  const fmt = (a?: { name?: string; address?: string }[]) => (a ?? []).map((x) => (x.name ? `${x.name} <${x.address}>` : x.address)).join(", ");
  return {
    subject: m.subject ?? "(no subject)",
    from: m.from ? fmt([m.from]) : "",
    to: fmt(m.to),
    date: m.date ?? "",
    doc: `<!doctype html><html><head><meta charset="utf-8">${CSP}<base target="_blank">${DOC_STYLE}</head><body>${body}</body></html>`,
    attachments: (m.attachments ?? []).filter((a) => !inlined.has(a)).map((a) => {
      const bytes = toBytes(a.content);
      return { name: a.filename ?? "attachment", size: bytes.byteLength, url: URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" })) };
    }),
  };
}
