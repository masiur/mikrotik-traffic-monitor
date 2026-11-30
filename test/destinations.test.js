// Run: npm test
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../destinations/core");

test("classify: services, top sites, raw domains", () => {
  assert.deepEqual(core.classify("api.openai.com"), { kind: "service", name: "ChatGPT / OpenAI" });
  assert.deepEqual(core.classify("claude.ai"), { kind: "service", name: "Claude" });
  assert.deepEqual(core.classify("www.google.com."), { kind: "site", name: "google.com" });
  assert.deepEqual(core.classify("notopenai.com"), { kind: "domain", name: "notopenai.com" });
});

test("computeDeltas: counts growth, handles counter reset, skips non-LAN and private", () => {
  const lan = ["192.168.88.0/24"];
  const first = [
    { "id": "*1", "srcAddress": "192.168.88.10:51000", "dstAddress": "1.2.3.4:443", "origBytes": "100", "replBytes": "1000" },
    { "id": "*2", "srcAddress": "10.0.0.5", "dstAddress": "1.2.3.4:443", "origBytes": "5", "replBytes": "5" },
    { "id": "*3", "srcAddress": "192.168.88.10:51000", "dstAddress": "192.168.88.1", "origBytes": "5", "replBytes": "5" },
  ];
  const a = core.computeDeltas(first, new Map(), lan);
  assert.equal(a.deltas.length, 1);
  assert.deepEqual(a.deltas[0], { dst: "1.2.3.4", bytesOut: 100, bytesIn: 1000 });

  const second = [
    { "id": "*1", "srcAddress": "192.168.88.10:51000", "dstAddress": "1.2.3.4:443", "origBytes": "150", "replBytes": "1800" },
  ];
  const b = core.computeDeltas(second, a.next, lan);
  assert.deepEqual(b.deltas[0], { dst: "1.2.3.4", bytesOut: 50, bytesIn: 800 });

  // Connection recycled: counters went down, so count the new values in full.
  const reset = [
    { "id": "*1", "srcAddress": "192.168.88.10:51000", "dstAddress": "1.2.3.4:443", "origBytes": "20", "replBytes": "30" },
  ];
  const c = core.computeDeltas(reset, b.next, lan);
  assert.deepEqual(c.deltas[0], { dst: "1.2.3.4", bytesOut: 20, bytesIn: 30 });
});

test("addDeltas + toItems: names via DNS memory, services kept, rest rolled into (other)", () => {
  const dns = core.mergeDns(new Map(), [
    { name: "api.openai.com", data: "1.1.1.1", type: "A" },
    { name: "random.example", data: "2.2.2.2", type: "A" },
    { name: "cname.example", data: "x.example", type: "CNAME" },
  ], 0);
  const buckets = new Map();
  core.addDeltas(buckets, [
    { dst: "1.1.1.1", bytesOut: 10, bytesIn: 100 },
    { dst: "2.2.2.2", bytesOut: 1, bytesIn: 1 },
    { dst: "9.9.9.9", bytesOut: 2, bytesIn: 2 },
  ], dns, 600);
  const items = core.toItems(buckets, 1);
  const byName = Object.fromEntries(items.map((i) => [i.name, i]));
  assert.equal(byName["ChatGPT / OpenAI"].bytes_in, 100);
  // topN=1 keeps the busiest non-service row (raw IP 9.9.9.9, total 4); random.example (total 2) rolls into (other).
  assert.equal(byName["9.9.9.9"].bytes_out, 2);
  assert.equal(byName["random.example"], undefined);
  assert.equal(byName["(other)"].bytes_out, 1);
  assert.equal(byName["(other)"].bytes_in, 1);
});

test("SNI address-lists: list rows map IPs to services/sites, service wins on shared IP", () => {
  const map = core.mapAddressLists([
    { list: "dm-site-google.com", address: "5.5.5.5" },
    { list: "dm-svc-chatgpt-openai", address: "5.5.5.5" },
    { list: "dm-svc-claude", address: "160.79.104.10" },
    { list: "some-other-list", address: "6.6.6.6" },
  ]);
  assert.deepEqual(map.get("5.5.5.5"), { kind: "service", name: "ChatGPT / OpenAI" });
  assert.deepEqual(map.get("160.79.104.10"), { kind: "service", name: "Claude" });
  assert.equal(map.has("6.6.6.6"), false);

  const buckets = core.addDeltas(new Map(), [{ dst: "160.79.104.10", bytesOut: 3, bytesIn: 9 }], new Map(), 60, map);
  assert.deepEqual([...buckets.values()][0], { minute: 60, kind: "service", name: "Claude", bytes_out: 3, bytes_in: 9 });

  const script = core.routerScript();
  assert.match(script, /protocol=tcp tls-host=\*\.claude\.ai action=add-dst-to-address-list address-list=dm-svc-claude /);
  assert.match(script, /protocol=tcp tls-host=google\.com action=add-dst-to-address-list address-list=dm-site-google\.com /);
});

test("uplinks: deltas per labelled interface, reset handling, kept uncapped in toItems", () => {
  const up = core.parseUplinks("BracNet=ether5-bracnet, Orbit=OrbitPPP");
  assert.equal(up.get("OrbitPPP"), "Orbit");
  const a = core.computeUplinkDeltas([
    { name: "ether5-bracnet", rxByte: "1000", txByte: "100" },
    { name: "OrbitPPP", rxByte: "50", txByte: "5" },
    { name: "vlan30", rxByte: "9", txByte: "9" },
  ], new Map(), up);
  assert.equal(a.deltas.length, 0); // first sample is the baseline
  const b = core.computeUplinkDeltas([
    { name: "ether5-bracnet", rxByte: "1600", txByte: "180" },
    { name: "OrbitPPP", rxByte: "20", txByte: "2" }, // PPP reconnect reset the counters
  ], a.next, up);
  assert.deepEqual(b.deltas, [
    { name: "BracNet", bytesIn: 600, bytesOut: 80 },
    { name: "Orbit", bytesIn: 20, bytesOut: 2 },
  ]);
  const buckets = core.addUplinkDeltas(new Map(), b.deltas, 60);
  const items = core.toItems(buckets, 0); // topN=0 must not drop uplinks
  assert.equal(items.filter((i) => i.kind === "uplink").length, 2);
});

test("relabel: raw IPs get org names, service ASNs move to the service and merge", () => {
  const items = [
    { minute: 60, kind: "domain", name: "198.41.200.53", bytes_out: 1, bytes_in: 2 },
    { minute: 60, kind: "domain", name: "160.79.104.10", bytes_out: 3, bytes_in: 4 },
    { minute: 60, kind: "service", name: "Claude", bytes_out: 10, bytes_in: 20 },
    { minute: 60, kind: "domain", name: "9.9.9.9", bytes_out: 5, bytes_in: 5 },
  ];
  const info = new Map([
    ["198.41.200.53", { asn: 13335, org: "Cloudflare, Inc." }],
    ["160.79.104.10", { asn: 399358, org: "Anthropic, PBC" }],
  ]);
  const out = Object.fromEntries(core.relabel(items, info).map((i) => [i.name, i]));
  assert.equal(out["Cloudflare, Inc. (198.41.200.53)"].bytes_in, 2);
  assert.deepEqual([out.Claude.kind, out.Claude.bytes_out, out.Claude.bytes_in], ["service", 13, 24]);
  assert.equal(out["9.9.9.9"].bytes_out, 5); // no lookup result: left as is
});

test("orgLabel trims the ASN handle and country", () => {
  const { orgLabel } = require("../destinations/names");
  assert.equal(orgLabel("CLOUDFLARENET - Cloudflare, Inc., US"), "Cloudflare, Inc.");
  assert.equal(orgLabel("AKAMAI-LINODE-AP - Akamai Connected Cloud, SG"), "Akamai Connected Cloud");
});
