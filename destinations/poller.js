// Destination poller: every DEST_POLL_SECONDS, reads connections and uplink counters from the router,
// works out where traffic goes (Claude, ChatGPT, top sites, everything else) and which uplink carries
// it, and pushes per-minute totals to the Cloudflare Worker dashboard (router-destination-monitor).
// Runs inside server.js on the app's shared router connection. Enabled when WORKER_URL and
// AGENT_TOKEN are set.
const core = require("./core");
const names = require("./names");

const list = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);
const log = (...a) => console.log("[dest]", ...a);

// getApi(): returns the connected routeros-client api, reconnecting if needed (null on failure).
// defaultUplinks: interface names to chart when UPLINKS is not set.
function startDestinationPoller(getApi, defaultUplinks = []) {
  const env = process.env;
  const cfg = {
    lan: list(env.LAN_CIDR || "192.168.88.0/24"),
    uplinks: core.parseUplinks(env.UPLINKS || defaultUplinks.map((i) => `${i}=${i}`).join(",")),
    workerUrl: String(env.WORKER_URL).replace(/\/$/, ""),
    agentToken: env.AGENT_TOKEN,
    pollMs: parseFloat(env.DEST_POLL_SECONDS || "5") * 1000,
    flushMs: parseFloat(env.FLUSH_SECONDS || "300") * 1000,
    topN: parseInt(env.TOP_N || "50", 10),
  };

  let prevConns = new Map();
  let prevUplinks = new Map();
  let baselined = false;
  let sniMap = new Map();
  let sniFetchedAt = 0;
  const dnsMemory = new Map();
  const buckets = new Map();
  let lastFlush = Date.now();

  async function poll() {
    const api = await getApi();
    if (!api) throw new Error("router not connected");
    const now = Date.now();
    const minute = Math.floor(now / 60000) * 60;

    const dns = await api.menu("/ip/dns/cache").getAll();
    const conns = await api.menu("/ip/firewall/connection").getAll();
    const ifaces = cfg.uplinks.size ? await api.menu("/interface").getAll() : [];
    core.mergeDns(dnsMemory, dns, now);
    core.pruneDns(dnsMemory, now, 3600 * 1000);

    // SNI address-lists change slowly and the router may hold big unrelated lists: once a minute.
    if (now - sniFetchedAt > 60000) {
      const rows = await api.menu("/ip/firewall/address-list").getAll();
      sniMap = core.mapAddressLists(rows.filter((r) => String(r.list).startsWith(core.LIST_PREFIX)));
      sniFetchedAt = now;
    }

    const c = core.computeDeltas(conns, prevConns, cfg.lan);
    const u = core.computeUplinkDeltas(ifaces, prevUplinks, cfg.uplinks);
    prevConns = c.next;
    prevUplinks = u.next;
    // First poll (and the first after an error) only sets the baseline.
    if (baselined) {
      core.addDeltas(buckets, c.deltas, dnsMemory, minute, sniMap);
      core.addUplinkDeltas(buckets, u.deltas, minute);
    }
    baselined = true;
  }

  async function flush() {
    if (buckets.size === 0) return;
    let items = core.toItems(buckets, cfg.topN);
    // Name the raw IPs that made the top N with their network owner, e.g. "Cloudflare, Inc. (1.2.3.4)".
    const ips = items.filter((i) => i.kind === "domain" && core.isIPv4(i.name)).map((i) => i.name);
    items = core.relabel(items, await names.lookupAll(ips));
    // Ingest adds to existing rows. Buckets are cleared only after the Worker accepts the batch.
    const res = await fetch(`${cfg.workerUrl}/api/ingest`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.agentToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ items }),
    });
    if (!res.ok) throw new Error(`ingest failed: ${res.status} ${await res.text()}`);
    log(`flushed ${items.length} rows`);
    buckets.clear();
  }

  async function tick() {
    try {
      await poll();
    } catch (err) {
      log("poll error:", err.message);
      baselined = false;
    }
    if (Date.now() - lastFlush >= cfg.flushMs) {
      try {
        await flush();
        lastFlush = Date.now();
      } catch (err) {
        log("flush error (will retry):", err.message);
      }
    }
    setTimeout(tick, cfg.pollMs);
  }

  const ups = [...cfg.uplinks].map(([i, l]) => `${l}=${i}`).join(",") || "none";
  log(`started: lan=${cfg.lan.join(",")} uplinks=${ups} poll=${cfg.pollMs / 1000}s flush=${cfg.flushMs / 1000}s -> ${cfg.workerUrl}`);
  tick();
}

module.exports = { startDestinationPoller };
