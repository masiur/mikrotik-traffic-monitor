// Installs (or replaces) the TLS SNI mangle rules on the router over the API.
// Needs a router user with write permission. Usage:
//   npm run router-rules:apply             install / replace
//   npm run router-rules:apply -- --remove remove rules and dm- address-lists
const { RouterOSAPI } = require("node-routeros");
const { sniRules, LIST_PREFIX } = require("./core");

const env = process.env;
const remove = process.argv.includes("--remove");

(async () => {
  // A write-capable login, kept apart from the agent's read-only one.
  const api = new RouterOSAPI({
    host: (env.MIKROTIK_HOSTS || env.MIKROTIK_HOST || "").split(",")[0].trim(),
    user: env.MIKROTIK_ADMIN_USER || env.MIKROTIK_USER,
    password: env.MIKROTIK_ADMIN_USER ? env.MIKROTIK_ADMIN_PASSWORD : env.MIKROTIK_PASSWORD,
    port: parseInt(env.MIKROTIK_PORT || "8728", 10), timeout: 30,
  });
  await api.connect();

  const ours = (await api.write("/ip/firewall/mangle/print")).filter((r) => String(r.comment || "").startsWith("dm:"));
  if (ours.length) await api.write("/ip/firewall/mangle/remove", [`=.id=${ours.map((r) => r[".id"]).join(",")}`]);
  console.log(`removed ${ours.length} old rules`);

  if (remove) {
    const lists = (await api.write("/ip/firewall/address-list/print")).filter((r) => String(r.list).startsWith(LIST_PREFIX));
    if (lists.length) await api.write("/ip/firewall/address-list/remove", [`=.id=${lists.map((r) => r[".id"]).join(",")}`]);
    console.log(`removed ${lists.length} address-list entries`);
    await api.close();
    return;
  }

  const [jump, ...rest] = sniRules();
  const existing = await api.write("/ip/firewall/mangle/print");
  const params = (r) => Object.entries(r).map(([k, v]) => `=${k}=${v}`);
  for (const r of rest) await api.write("/ip/firewall/mangle/add", params(r));
  // Jump rule last (RouterOS marks a jump to a not-yet-existing chain invalid) and at the very top,
  // so existing passthrough=no rules can't hide traffic from it.
  await api.write("/ip/firewall/mangle/add", [
    ...params(jump),
    ...(existing.length ? [`=place-before=${existing[0][".id"]}`] : []),
  ]);
  console.log(`added ${rest.length + 1} rules`);
  await api.close();
})().catch((err) => {
  console.error("failed:", err.message);
  process.exit(1);
});
