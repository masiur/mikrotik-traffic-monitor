// IP -> network owner (ASN + organisation) via Team Cymru's DNS service. Stdlib only.
// Note: this sends destination IPs (not who visited them) to Team Cymru's public DNS.
const dns = require("dns").promises;

const TTL_MS = 24 * 3600 * 1000;
const MISS_TTL_MS = 10 * 60 * 1000; // failed lookups are often transient: retry after 10 min
const TIMEOUT_MS = 5000;
const CONCURRENCY = 8;
const cache = new Map(); // ip -> { asn, org, at } (org null when lookup failed)
const asnNames = new Map(); // asn -> org

const withTimeout = (p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), TIMEOUT_MS))]);

const { orgLabel } = require("./core");

async function lookup(ip) {
  const hit = cache.get(ip);
  if (hit && Date.now() - hit.at < (hit.org ? TTL_MS : MISS_TTL_MS)) return hit.org ? hit : null;
  let result = { asn: null, org: null, at: Date.now() };
  try {
    const origin = (await withTimeout(dns.resolveTxt(`${ip.split(".").reverse().join(".")}.origin.asn.cymru.com`)))[0].join("");
    const asn = Number(origin.split("|")[0].trim().split(" ")[0]);
    let org = asnNames.get(asn);
    if (!org) {
      const rec = (await withTimeout(dns.resolveTxt(`AS${asn}.asn.cymru.com`)))[0].join("");
      org = orgLabel(rec.split("|").pop().trim());
      asnNames.set(asn, org);
    }
    result = { asn, org, at: Date.now() };
  } catch {
    // unknown or unreachable: cache the miss too, so we don't retry every flush
  }
  cache.set(ip, result);
  return result.org ? result : null;
}

// Looks up many IPs, a few at a time. Returns Map ip -> { asn, org } for the ones that resolved.
async function lookupAll(ips) {
  const out = new Map();
  const list = [...new Set(ips)];
  for (let i = 0; i < list.length; i += CONCURRENCY) {
    const chunk = list.slice(i, i + CONCURRENCY);
    const res = await Promise.all(chunk.map(lookup));
    chunk.forEach((ip, j) => res[j] && out.set(ip, res[j]));
  }
  return out;
}

module.exports = { lookupAll, orgLabel };
