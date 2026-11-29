export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface HubStub {
  broadcast(address: string, payload: string): Promise<void>;
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  DB: D1Database;
  HUB: DurableObjectNamespace;
  ASSETS?: Fetcher;
  RL_GENERATE?: RateLimit;
  RL_API?: RateLimit;
  RL_LOGIN?: RateLimit;
  /** Mail domain (apex or subdomain of a zone). Empty = auto-pick when CF_TOKEN sees exactly one zone. */
  MAIL_HOST?: string;
  /** Optional custom hostname for the UI (attached via the Workers domains API). */
  UI_HOSTNAME?: string;
  /** Cloudflare Access team domain (e.g. team.cloudflareaccess.com). Set by `koyo` when Access is enabled. */
  ACCESS_TEAM_DOMAIN?: string;
  /** Cloudflare Access application AUD tag. Non-empty turns on Access enforcement for /api and /ws (fails closed). */
  ACCESS_AUD?: string;
  /** Secret: Cloudflare API token used to set up Email Routing. */
  CF_TOKEN?: string;
}

export interface AddressRow {
  address: string;
  kind: "ephemeral" | "reserved";
  source: "api";
  owner: string | null;
  token_hash: string | null;
  label: string | null;
  valid_from: number;
  valid_until: number | null;
  created_at: number;
}

export interface MessageMeta {
  id: string;
  from: string;
  subject: string;
  size: number;
  receivedAt: number;
}

export interface RuntimeConfig {
  mailHost: string;
  defaultTtlMinutes: number;
  maxTtlMinutes: number;
  maxActiveAddresses: number;
  dailyGenerateCap: number;
  localPartLength: number;
  maxMessageBytes: number;
  maxMessagesPerAddress: number;
  retentionHours: number;
}
