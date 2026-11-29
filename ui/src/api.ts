export interface Finding {
  level: "ok" | "warn" | "fail";
  msg: string;
}

export interface SetupResult {
  ok: true;
  url: string;
  access: boolean;
  provision: { ok: boolean; error?: string; steps: string[]; findings: Finding[] };
}

export interface SetupForm {
  token: string;
  mailHost: string;
  uiHostname: string;
  passcode: string;
}

export interface SetupHandlers {
  onStage(label: string): void;
  onDone(result: SetupResult): void;
  onError(message: string): void;
}

/** Runs the wizard's last step over a WebSocket: the server streams a `stage` message per phase, then `done` or `error`. Returns a function that aborts. */
export function runSetup(form: SetupForm, h: SetupHandlers): () => void {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/setup/ws`);
  let finished = false;
  const end = (fn: () => void) => {
    if (finished) return;
    finished = true;
    fn();
  };
  ws.onopen = () => ws.send(JSON.stringify(form));
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data)) as { type: string; label?: string; message?: string } & Partial<SetupResult>;
    if (m.type === "stage") h.onStage(m.label ?? "");
    else if (m.type === "done") end(() => h.onDone(m as SetupResult));
    else if (m.type === "error") end(() => h.onError(m.message ?? "Setup failed"));
  };
  ws.onerror = () => end(() => h.onError("Could not reach the setup service"));
  ws.onclose = () => end(() => h.onError("The connection closed before setup finished. Reload and try again; setup is safe to repeat."));
  return () => {
    finished = true;
    ws.close();
  };
}

export interface PublicConfig {
  /** True while the first-run setup wizard is open (no passcode and no Access yet). */
  setup?: boolean;
  configured: boolean;
  mailHost: string;
  defaultTtlMinutes: number;
  maxTtlMinutes: number;
  maxMessageKb: number;
  /** True when a passcode (not Cloudflare Access) guards this deployment. */
  passcode: boolean;
}

export interface Inbox {
  address: string;
  token: string;
  expiresAt: number;
}

export interface MailMeta {
  id: string;
  from: string;
  subject: string;
  size: number;
  receivedAt: number;
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}, token?: string | null): Promise<T> {
  const headers = new Headers(init.headers);
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (init.body) headers.set("content-type", "application/json");
  const res = await fetch(path, { ...init, headers, credentials: "same-origin" });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, body.error ?? res.statusText);
  }
  return res.json() as Promise<T>;
}

export const api = {
  login: (passcode: string) => request<{ ok: true }>("/api/login", { method: "POST", body: JSON.stringify({ passcode }) }),
  logout: () => request<{ ok: true }>("/api/logout", { method: "POST" }),
  config: () => request<PublicConfig>("/api/config"),
  setupVerify: (token: string) => request<{ account: string; zones: string[]; access: boolean }>("/api/setup/verify", { method: "POST", body: JSON.stringify({ token }) }),
  generate: (ttlMinutes: number) => request<Inbox>("/api/generate", { method: "POST", body: JSON.stringify({ ttlMinutes }) }),
  inbox: (a: Inbox) => request<{ expiresAt: number; messages: MailMeta[] }>(`/api/inbox/${encodeURIComponent(a.address)}`, {}, a.token),
  extend: (a: Inbox, minutes: number) =>
    request<{ expiresAt: number }>(`/api/inbox/${encodeURIComponent(a.address)}/extend`, { method: "POST", body: JSON.stringify({ minutes }) }, a.token),
  remove: (a: Inbox) => request(`/api/inbox/${encodeURIComponent(a.address)}`, { method: "DELETE" }, a.token),
  raw: async (a: Inbox, id: string) => {
    const res = await fetch(`/api/inbox/${encodeURIComponent(a.address)}/messages/${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${a.token}` },
      credentials: "same-origin",
    });
    if (!res.ok) throw new ApiError(res.status, "failed to load message");
    return res.arrayBuffer();
  },
  wsUrl: (a: Inbox) =>
    `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?address=${encodeURIComponent(a.address)}&token=${encodeURIComponent(a.token)}`,
};
