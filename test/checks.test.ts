import { describe, expect, test } from "bun:test";
import { CF, CfError } from "../src/cf";
import { analyzeDomain } from "../src/checks";

const zone = { name: "example.com", status: "active", name_servers: ["a.ns.cloudflare.com", "b.ns.cloudflare.com"] };
const rec = (type: string, name: string, content: string) => ({ id: "x", type, name, content });
const levels = (f: { level: string; msg: string }[]) => f.filter((x) => x.level === "fail").map((x) => x.msg);

describe("domain analysis", () => {
  test("clean apex passes", () => {
    expect(levels(analyzeDomain({ zone, records: [], mailHost: "example.com" }))).toEqual([]);
  });
  test("inactive zone fails with nameservers", () => {
    const f = levels(analyzeDomain({ zone: { ...zone, status: "pending" }, records: [], mailHost: "example.com" }));
    expect(f[0]).toContain("a.ns.cloudflare.com");
  });
  test("foreign MX blocks (error 2008 case)", () => {
    const f = levels(analyzeDomain({ zone, records: [rec("MX", "example.com", "aspmx.l.google.com")], mailHost: "example.com" }));
    expect(f[0]).toContain("2008");
  });
  test("existing Cloudflare MX is fine", () => {
    expect(levels(analyzeDomain({ zone, records: [rec("MX", "example.com", "route1.mx.cloudflare.net")], mailHost: "example.com" }))).toEqual([]);
  });
  test("apex MX does not block a mail subdomain", () => {
    const f = analyzeDomain({ zone, records: [rec("MX", "example.com", "aspmx.l.google.com")], mailHost: "mail.example.com" });
    expect(levels(f)).toEqual([]);
    expect(f.some((x) => x.level === "warn" && x.msg.includes("catch-all"))).toBe(true);
  });
  test("delegated subdomain and CNAME fail", () => {
    expect(levels(analyzeDomain({ zone, records: [rec("NS", "mail.example.com", "ns.other.net")], mailHost: "a.mail.example.com" })).length).toBe(1);
    expect(levels(analyzeDomain({ zone, records: [rec("CNAME", "mail.example.com", "x.net")], mailHost: "mail.example.com" })).length).toBe(1);
  });
  test("host outside zone fails", () => {
    expect(levels(analyzeDomain({ zone, records: [], mailHost: "mail.other.com" })).length).toBe(1);
  });
  test("SPF without cloudflare include warns", () => {
    const f = analyzeDomain({ zone, records: [rec("TXT", "example.com", "v=spf1 include:_spf.google.com ~all")], mailHost: "example.com" });
    expect(f.some((x) => x.level === "warn" && x.msg.includes("SPF"))).toBe(true);
  });
});

describe("cloudflare client", () => {
  test("surfaces API errors with codes", async () => {
    const cf = new CF("t", (async () => new Response(JSON.stringify({ success: false, errors: [{ code: 2008, message: "Non-Cloudflare MX" }] }), { status: 400 })) as never);
    const err = (await cf.req("GET", "/x").catch((e) => e)) as CfError;
    expect(err).toBeInstanceOf(CfError);
    expect(err.codes).toEqual([2008]);
  });
  test("paginates", async () => {
    let n = 0;
    const cf = new CF("t", (async () => {
      n++;
      return new Response(JSON.stringify({ success: true, result: [n], result_info: { page: n, total_pages: 2 } }));
    }) as never);
    expect(await cf.list("/x")).toEqual([1, 2]);
  });
});

import { missingRoutingDns } from "../src/checks";
describe("missingRoutingDns", () => {
  const req = [
    { type: "MX", name: "@", content: "route1.mx.cloudflare.net", priority: 1 },
    { type: "TXT", name: "@", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
  ];
  const rec = (type: string, name: string, content: string) => ({ id: "1", type, name, content });
  test("reports absent records and accepts present ones", () => {
    expect(missingRoutingDns(req, [], "example.com")).toHaveLength(2);
    const have = [rec("MX", "example.com", "route1.mx.cloudflare.net"), rec("TXT", "example.com", '"v=spf1 include:_spf.mx.cloudflare.net ~all"')];
    expect(missingRoutingDns(req, have, "example.com")).toEqual([]);
  });
  test("ignores non-array responses", () => expect(missingRoutingDns({}, [], "example.com")).toEqual([]));
});
