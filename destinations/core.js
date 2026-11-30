// Pure logic for the router agent: no network, no RouterOS client. Unit-tested in test/core.test.js.
const { SERVICES, TOP_SITES, SERVICE_ASNS } = require("./services");

const PRIVATE_RANGES = [
  "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8",
  "169.254.0.0/16", "100.64.0.0/10", "224.0.0.0/4", "0.0.0.0/8", "255.255.255.255/32",
];
const IPV4 = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

const ipToInt = (ip) => ip.split(".").reduce((a, o) => ((a << 8) | Number(o)) >>> 0, 0);
const isIPv4 = (s) => typeof s === "string" && IPV4.test(s);
const num = (x) => Number(x) || 0;
// RouterOS gives "10.10.50.135:56522" for TCP/UDP and a bare IP for ICMP. IPv6 is left as is (and skipped).
const stripPort = (a) => (typeof a === "string" && a.split(":").length === 2 ? a.split(":")[0] : a);

function inCidr(ip, cidr) {
  const [net, bits] = cidr.split("/");
  const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return ((ipToInt(ip) & mask) >>> 0) === ((ipToInt(net) & mask) >>> 0);
}

const isPrivate = (ip) => PRIVATE_RANGES.some((r) => inCidr(ip, r));

function classify(hostname) {
  const name = hostname.toLowerCase().replace(/\.$/, "");
  const matches = (d) => name === d || name.endsWith("." + d);
  for (const [label, domains] of Object.entries(SERVICES)) {
    if (domains.some(matches)) return { kind: "service", name: label };
  }
  const site = TOP_SITES.find(matches);
  if (site) return { kind: "site", name: site };
  return { kind: "domain", name };
}

// ---- TLS SNI address-lists ----
// Router mangle rules match the TLS SNI (tls-host) and add the server IP to an address-list named
// after the service or site. The agent maps IP -> service from those lists. See routerScript().
const LIST_PREFIX = "dm-";
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-|-$/g, "");

// list name -> { kind, name, domains }
const LISTS = new Map([
  ...Object.entries(SERVICES).map(([label, domains]) => [
    `${LIST_PREFIX}svc-${slug(label)}`, { kind: "service", name: label, domains },
  ]),
  ...TOP_SITES.map((d) => [`${LIST_PREFIX}site-${d}`, { kind: "site", name: d, domains: [d] }]),
]);

// rows: /ip/firewall/address-list entries. Returns Map ip -> {kind, name}; a service beats a site
// when a shared CDN IP is in both.
function mapAddressLists(rows) {
  const map = new Map();
  for (const r of rows) {
    const target = LISTS.get(r.list);
    const ip = r.address;
    if (!target || !isIPv4(ip)) continue;
    const cur = map.get(ip);
    if (!cur || (cur.kind !== "service" && target.kind === "service")) {
      map.set(ip, { kind: target.kind, name: target.name });
    }
  }
  return map;
}

// The SNI mangle rules as RouterOS parameter objects. The jump rule comes first. Only the first
// 8 KB of each HTTPS connection (where the TLS ClientHello is) enters the custom chain.
function sniRules(timeout = "1h") {
  const rules = [{
    chain: "forward", protocol: "tcp", "dst-port": "443", "connection-bytes": "0-8000",
    action: "jump", "jump-target": "dm-sni", comment: "dm: SNI classification",
  }];
  for (const [list, t] of LISTS) {
    for (const d of t.domains) {
      for (const host of [d, `*.${d}`]) {
        rules.push({
          chain: "dm-sni", protocol: "tcp", "tls-host": host, action: "add-dst-to-address-list",
          "address-list": list, "address-list-timeout": timeout, comment: `dm: ${t.name}`,
        });
      }
    }
  }
  return rules;
}

// Same rules as a RouterOS script for /import. The jump rule goes to the top of mangle so
// existing rules with passthrough=no can't hide traffic from it.
function routerScript(timeout = "1h") {
  const fmt = (r) => Object.entries(r).map(([k, v]) => (/[\s"]/.test(v) ? `${k}="${v}"` : `${k}=${v}`)).join(" ");
  const [jump, ...rest] = sniRules(timeout);
  return [
    "# Router Destination Monitor: TLS SNI -> address-list rules.",
    "# Remove everything this script adds with:",
    '#   /ip firewall mangle remove [find comment~"^dm:"]',
    '#   /ip firewall address-list remove [find list~"^dm-"]',
    // Full paths on every line so it also works when lines are run one by one (e.g. over SSH).
    '/ip firewall mangle remove [/ip firewall mangle find comment~"^dm:"]',
    ...rest.map((r) => `/ip firewall mangle add ${fmt(r)}`),
    // Jump rule last: added before the dm-sni chain exists, RouterOS marks it invalid.
    `:if ([:len [/ip firewall mangle find]] > 0) do={ /ip firewall mangle add ${fmt(jump)} place-before=[:pick [/ip firewall mangle find] 0] } else={ /ip firewall mangle add ${fmt(jump)} }`,
  ].join("\n") + "\n";
}

// dns: rows from /ip/dns/cache. Keeps the latest name seen for each IPv4 answer.
// The router's cache expires entries, so the agent keeps its own memory.
function mergeDns(memory, rows, now) {
  for (const r of rows) {
    if (isIPv4(r.data) && r.name) memory.set(r.data, { name: r.name, seen: now });
  }
  return memory;
}

function pruneDns(memory, now, ttlMs) {
  for (const [ip, v] of memory) if (now - v.seen > ttlMs) memory.delete(ip);
}

// conns: rows from /ip/firewall/connection as routeros-client returns them (camelCase keys).
// origBytes = LAN -> internet, replBytes = internet -> LAN.
// prev: Map id -> {orig, repl} from the previous poll. lanCidrs: array of office subnets.
function computeDeltas(conns, prev, lanCidrs) {
  const next = new Map();
  const deltas = [];
  for (const c of conns) {
    const id = c.id;
    const src = stripPort(c.srcAddress);
    const dst = stripPort(c.dstAddress);
    if (!id || !isIPv4(src) || !isIPv4(dst)) continue;
    if (!lanCidrs.some((n) => inCidr(src, n)) || isPrivate(dst)) continue;

    const orig = num(c.origBytes);
    const repl = num(c.replBytes);
    next.set(id, { orig, repl });

    const p = prev.get(id);
    let out = p ? orig - p.orig : orig;
    let inb = p ? repl - p.repl : repl;
    if (out < 0) out = orig; // counter reset: connection was recycled
    if (inb < 0) inb = repl;
    if (out === 0 && inb === 0) continue;
    deltas.push({ dst, bytesOut: out, bytesIn: inb });
  }
  return { deltas, next };
}

// Adds deltas into minute buckets keyed by minute|kind|name.
// Naming order: SNI address-list match, then DNS cache name, then the raw IP.
function addDeltas(buckets, deltas, dnsMemory, minute, sniMap = new Map()) {
  for (const d of deltas) {
    const { kind, name } = sniMap.get(d.dst) || classify(dnsMemory.get(d.dst)?.name || d.dst);
    addToBucket(buckets, { minute, kind, name, bytes_out: d.bytesOut, bytes_in: d.bytesIn });
  }
  return buckets;
}

function addToBucket(buckets, row) {
  const key = `${row.minute}|${row.kind}|${row.name}`;
  const b = buckets.get(key);
  if (!b) buckets.set(key, { ...row });
  else {
    b.bytes_out += row.bytes_out;
    b.bytes_in += row.bytes_in;
  }
  return buckets;
}

// ---- uplinks ----
// "BracNet=ether5-bracnet,Orbit=OrbitPPP" -> Map interface -> label
function parseUplinks(s) {
  return new Map(
    String(s || "").split(",").map((p) => p.split("=").map((x) => x.trim()))
      .filter(([label, iface]) => label && iface).map(([label, iface]) => [iface, label])
  );
}

// rows: /interface entries (camelCase: name, rxByte, txByte). rx = download, tx = upload.
// prev: Map interface -> {rx, tx}. Counter resets (reboot, PPP reconnect) count the new value.
function computeUplinkDeltas(rows, prev, uplinks) {
  const next = new Map();
  const deltas = [];
  for (const r of rows) {
    const label = uplinks.get(r.name);
    if (!label) continue;
    const rx = num(r.rxByte);
    const tx = num(r.txByte);
    next.set(r.name, { rx, tx });
    const p = prev.get(r.name);
    if (!p) continue;
    const inb = rx >= p.rx ? rx - p.rx : rx;
    const out = tx >= p.tx ? tx - p.tx : tx;
    if (inb || out) deltas.push({ name: label, bytesIn: inb, bytesOut: out }); // idle/down links: no rows
  }
  return { deltas, next };
}

function addUplinkDeltas(buckets, deltas, minute) {
  for (const d of deltas) {
    addToBucket(buckets, { minute, kind: "uplink", name: d.name, bytes_out: d.bytesOut, bytes_in: d.bytesIn });
  }
  return buckets;
}

// ---- IP labels ----
// Team Cymru AS name "CLOUDFLARENET - Cloudflare, Inc., US" -> "Cloudflare, Inc."
function orgLabel(asName) {
  const s = asName.includes(" - ") ? asName.split(" - ").slice(1).join(" - ") : asName;
  return s.replace(/,\s*[A-Z]{2}$/, "").trim() || asName;
}

// info: Map ip -> { asn, org } from agent/names.js. Raw-IP rows become "Org (ip)"; IPs in a known
// service network (SERVICE_ASNS) are moved to that service. Rows that collide are merged.
function relabel(items, info) {
  const merged = new Map();
  for (const it of items) {
    let row = it;
    const i = it.kind === "domain" && isIPv4(it.name) ? info.get(it.name) : null;
    if (i) {
      const svc = Object.entries(SERVICE_ASNS).find(([, asns]) => asns.includes(i.asn));
      row = svc ? { ...it, kind: "service", name: svc[0] } : { ...it, name: `${i.org} (${it.name})` };
    }
    addToBucket(merged, row);
  }
  return [...merged.values()];
}

// Turns buckets into ingest rows. Per minute: all services, top N sites/domains, the rest as "(other)".
function toItems(buckets, topN) {
  const byMinute = new Map();
  for (const b of buckets.values()) {
    if (!byMinute.has(b.minute)) byMinute.set(b.minute, []);
    byMinute.get(b.minute).push(b);
  }
  const items = [];
  for (const rows of byMinute.values()) {
    const total = (r) => r.bytes_out + r.bytes_in;
    const keep = (r) => r.kind === "service" || r.kind === "uplink";
    const services = rows.filter(keep);
    const others = rows.filter((r) => !keep(r)).sort((a, b) => total(b) - total(a));
    items.push(...services, ...others.slice(0, topN));
    const rest = others.slice(topN);
    if (rest.length) {
      items.push({
        minute: rows[0].minute,
        kind: "domain",
        name: "(other)",
        bytes_out: rest.reduce((s, r) => s + r.bytes_out, 0),
        bytes_in: rest.reduce((s, r) => s + r.bytes_in, 0),
      });
    }
  }
  return items.map(({ minute, kind, name, bytes_out, bytes_in }) => ({ minute, kind, name, bytes_out, bytes_in }));
}

module.exports = {
  inCidr, isPrivate, isIPv4, classify, mergeDns, pruneDns, computeDeltas, addDeltas, toItems,
  mapAddressLists, routerScript, sniRules, LIST_PREFIX,
  parseUplinks, computeUplinkDeltas, addUplinkDeltas, relabel, orgLabel,
};
