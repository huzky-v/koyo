export class CfError extends Error {
  constructor(public status: number, public codes: number[], message: string) {
    super(message);
  }
}

const BASE = "https://api.cloudflare.com/client/v4";

interface Envelope<T> {
  success: boolean;
  result: T;
  errors?: { code: number; message: string }[];
  result_info?: { page: number; total_pages: number };
}

export interface Zone {
  id: string;
  name: string;
  status: string;
  name_servers?: string[];
  account: { id: string; name: string };
}
export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
}
export interface RequiredDns {
  type: string;
  name: string;
  content?: string;
  priority?: number;
}
export interface RoutingRule {
  id: string;
  name?: string;
  enabled?: boolean;
  matchers: { type: string; field?: string; value?: string }[];
  actions: { type: string; value?: string[] }[];
}

export class CF {
  constructor(private token: string, private fetcher: (input: string, init?: RequestInit) => Promise<Response> = (i, init) => fetch(i, init)) {}

  async raw<T>(method: string, path: string, body?: unknown): Promise<Envelope<T>> {
    const res = await this.fetcher(`${BASE}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const env = (await res.json().catch(() => null)) as Envelope<T> | null;
    if (!res.ok || !env?.success) {
      const errs = env?.errors ?? [];
      throw new CfError(res.status, errs.map((e) => e.code), `${method} ${path} failed (${res.status}): ${errs.map((e) => `${e.code} ${e.message}`).join("; ") || res.statusText}`);
    }
    return env;
  }

  async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.raw<T>(method, path, body)).result;
  }

  async list<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes("?") ? "&" : "?";
    for (let page = 1; page < 50; page++) {
      const env = await this.raw<T[]>("GET", `${path}${sep}per_page=50&page=${page}`);
      out.push(...env.result);
      if (!env.result_info || page >= env.result_info.total_pages) break;
    }
    return out;
  }

  verifyToken = () => this.req<{ status: string }>("GET", "/user/tokens/verify");
  zones = () => this.list<Zone>("/zones");
  zone = (id: string) => this.req<Zone>("GET", `/zones/${id}`);
  dnsRecords = (zoneId: string) => this.list<DnsRecord>(`/zones/${zoneId}/dns_records`);

  routingStatus = (zoneId: string) => this.req<{ enabled: boolean; status?: string }>("GET", `/zones/${zoneId}/email/routing`);
  enableRouting = (zoneId: string) => this.req("POST", `/zones/${zoneId}/email/routing/enable`, {});
  routingRules = (zoneId: string) => this.list<RoutingRule>(`/zones/${zoneId}/email/routing/rules`);
  requiredDns = (zoneId: string) => this.req<RequiredDns[]>("GET", `/zones/${zoneId}/email/routing/dns`);
  enableDns = (zoneId: string, name: string) => this.req("POST", `/zones/${zoneId}/email/routing/dns`, { name });
  attachDomain = (accountId: string, body: { hostname: string; service: string; zone_id: string }) =>
    this.req("PUT", `/accounts/${accountId}/workers/domains`, { ...body, environment: "production" });
  createRule = (zoneId: string, rule: Omit<RoutingRule, "id">) => this.req<RoutingRule>("POST", `/zones/${zoneId}/email/routing/rules`, rule);
  deleteRule = (zoneId: string, id: string) => this.req("DELETE", `/zones/${zoneId}/email/routing/rules/${id}`);
  catchAll = (zoneId: string) => this.req<RoutingRule>("GET", `/zones/${zoneId}/email/routing/rules/catch_all`);
  setCatchAll = (zoneId: string, rule: Omit<RoutingRule, "id">) => this.req("PUT", `/zones/${zoneId}/email/routing/rules/catch_all`, rule);
}
