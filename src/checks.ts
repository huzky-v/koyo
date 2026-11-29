import type { DnsRecord, RequiredDns, Zone } from "./cf";

export type Level = "ok" | "info" | "warn" | "fail";
export interface Finding {
  level: Level;
  msg: string;
}

export interface DomainInput {
  zone: Pick<Zone, "name" | "status" | "name_servers">;
  records: DnsRecord[];
  mailHost: string;
}

const CF_MX = /\.mx\.cloudflare\.net\.?$/i;
const norm = (s: string) => s.toLowerCase().replace(/\.$/, "");

/** Pure analysis of whether Cloudflare controls DNS for the target hosts and mail can be routed there. */
export function analyzeDomain(i: DomainInput): Finding[] {
  const out: Finding[] = [];
  const zone = norm(i.zone.name);
  const host = norm(i.mailHost);

  if (i.zone.status === "active") out.push({ level: "ok", msg: `zone ${zone} is active on Cloudflare DNS` });
  else
    out.push({
      level: "fail",
      msg: `zone ${zone} is "${i.zone.status}", not active. Point the registrar to Cloudflare nameservers${i.zone.name_servers?.length ? `: ${i.zone.name_servers.join(", ")}` : ""}`,
    });

  if (host !== zone && !host.endsWith(`.${zone}`)) {
    out.push({ level: "fail", msg: `${host} is not inside zone ${zone}` });
    return out;
  }

  const at = (name: string, type: string) => i.records.filter((r) => norm(r.name) === name && r.type === type);

  for (let h = host; h !== zone && h.endsWith(`.${zone}`); h = h.slice(h.indexOf(".") + 1)) {
    if (at(h, "NS").length) out.push({ level: "fail", msg: `${h} is delegated to other nameservers (NS records); Cloudflare cannot manage it` });
  }
  if (at(host, "CNAME").length) out.push({ level: "fail", msg: `${host} has a CNAME, which cannot coexist with MX records` });

  const mx = at(host, "MX");
  const foreign = mx.filter((r) => !CF_MX.test(r.content));
  if (foreign.length) {
    out.push({
      level: "fail",
      msg: `${host} has non-Cloudflare MX records (${foreign.map((r) => r.content).join(", ")}); Email Routing would fail with error 2008. Use another hostname or remove them yourself`,
    });
  } else if (mx.length) out.push({ level: "ok", msg: `${host} already has Cloudflare Email Routing MX records` });
  else out.push({ level: "ok", msg: `${host} has no MX records, free to enable Email Routing` });

  if (host !== zone && at(zone, "MX").length) out.push({ level: "info", msg: `apex ${zone} has its own MX records; unaffected by the mail subdomain` });

  const spf = at(host, "TXT").filter((r) => /v=spf1/i.test(r.content));
  if (spf.length && !spf.some((r) => r.content.includes("_spf.mx.cloudflare.net"))) {
    out.push({ level: "warn", msg: `${host} has an SPF record without include:_spf.mx.cloudflare.net; merge it manually, only one SPF record may exist` });
  }

  if (host !== zone) {
    out.push({ level: "warn", msg: "Cloudflare supports catch-all rules only on the apex. On a subdomain, UI-generated addresses will not receive mail" });
  }

  return out;
}

/** Records Cloudflare says Email Routing needs (MX, SPF) that are absent from the zone. */
export function missingRoutingDns(required: unknown, records: DnsRecord[], zoneName: string): RequiredDns[] {
  if (!Array.isArray(required)) return [];
  const zone = norm(zoneName);
  const fqdn = (n: string) => (n === "@" ? zone : norm(n).endsWith(`.${zone}`) || norm(n) === zone ? norm(n) : `${norm(n)}.${zone}`);
  return (required as RequiredDns[]).filter((r) => {
    if (!r?.type || !r.name) return false;
    const name = fqdn(r.name);
    return !records.some((x) => x.type === r.type && norm(x.name) === name && (r.type === "MX" || r.type === "TXT" ? norm(x.content.replace(/^"|"$/g, "")) === norm(String(r.content ?? "").replace(/^"|"$/g, "")) : true));
  });
}

export function dnsFindings(missing: RequiredDns[]): Finding[] {
  if (!missing.length) return [{ level: "ok", msg: "Email Routing DNS records (MX, SPF) are all present" }];
  return missing.map((r) => ({ level: "warn", msg: `missing ${r.type} record ${r.name}${r.content ? ` -> ${r.content}` : ""}` }) as Finding);
}
