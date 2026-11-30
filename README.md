# MikroTik Real-Time Traffic Monitor

A real-time web dashboard for monitoring WAN interface traffic on MikroTik routers. Built with Node.js, Socket.IO, and Chart.js.

## Features

- **Real-time graphs** — live download/upload speed per interface (updates every second)
- **Multi-host failover** — configure multiple router IPs; app tries each until one connects
- **Auto-reconnect** — recovers automatically if the router connection drops
- **Summary cards** — total bandwidth and per-interface speed at a glance
- **Interface status** — shows RUNNING / DOWN / DISABLED state
- **Dark UI** — clean, minimal dashboard designed for always-on monitoring

## Prerequisites

- **Node.js** v18+ installed on the monitoring machine
- **MikroTik RouterOS** with API service enabled
- Network connectivity from the monitoring machine to the router's API port

### Enable RouterOS API

On your MikroTik router (via Winbox, WebFig, or terminal):

```
/ip service enable api
```

The default API port is **8728**. Verify it's enabled under **IP > Services**.

### Create a dedicated API user (recommended)

```
/user add name=netmonitor password=netmonitor group=read
```

The `read` group is sufficient — the app only reads interface statistics.

## Setup

1. **Clone / copy the project**

2. **Install dependencies**

   ```bash
   npm install
   ```

3. **Configure environment**

   Copy `.env.example` to `.env` and edit:

   ```bash
   cp .env.example .env
   ```

   ```env
   # Router IPs — comma-separated, tries each in order until one connects
   MIKROTIK_HOSTS=192.168.88.1,10.0.0.1

   # RouterOS API credentials
   MIKROTIK_USER=netmonitor
   MIKROTIK_PASSWORD=netmonitor

   # API port (default 8728, SSL: 8729)
   MIKROTIK_PORT=8728

   # Interfaces to monitor (must match exact names from /interface/print)
   MIKROTIK_INTERFACES=ether5-bracnet,ether8-Orbit,ether9-starlink

   # Polling interval in seconds
   POLL_INTERVAL=1

   # Web server
   WEB_HOST=0.0.0.0
   WEB_PORT=3000
   ```

   **To find your interface names**, run on the router terminal:

   ```
   /interface print
   ```

4. **Start the server**

   ```bash
   npm start
   ```

   Or with auto-reload during development:

   ```bash
   npm run dev
   ```

5. **Open the dashboard**

   ```
   http://localhost:3000
   ```

## How It Works

1. **server.js** connects to the MikroTik router via the RouterOS API (port 8728) using the `routeros-client` library
2. Every second, it reads `/interface` stats (tx/rx byte counters) for the configured interfaces
3. It calculates the speed delta (Mbps) between consecutive polls
4. Results are pushed to the browser via **Socket.IO** (WebSocket)
5. The browser renders live-updating **Chart.js** line graphs per interface

```
MikroTik Router ──(API port 8728)──> server.js ──(WebSocket)──> Browser Dashboard
```

## Project Structure

```
mikrotik/
├── .env                # Router credentials & config (not committed)
├── .env.example        # Template for .env
├── .gitignore
├── package.json
├── server.js           # Node.js backend — API polling + WebSocket server
├── public/
│   └── index.html      # Dashboard UI — charts, summary cards
└── README.md
```

## Performance Impact on Router

**Minimal.** The app makes one lightweight API read (`/interface getAll`) per second — the same call Winbox uses to display interface traffic. MikroTik routers handle this without measurable CPU or memory impact. Safe for production use.

## Tech Stack

- **Node.js** + **Express** — web server
- **Socket.IO** — real-time WebSocket communication
- **routeros-client** — MikroTik RouterOS API client
- **Chart.js** — browser-side charting
- **dotenv** — environment configuration

## Login (email link or code)

Every page, API call and the live feed require a login. Enter your email on `/login`; the app emails a one-click sign-in link and a 6-digit code (both single-use, valid 10 minutes). Only addresses in `ALLOWED_EMAILS` get one.

Set in `.env` (see `.env.example`):

| Setting | Example |
|---|---|
| `ALLOWED_EMAILS` | `you@example.com,ops@example.com` |
| `EMAIL_API_URL` | `https://api.resend.com/emails` (any HTTPS API taking `{from, to, subject, text, html}`) |
| `EMAIL_API_KEY` | sent as `Authorization: Bearer ...` |
| `EMAIL_FROM` | `Traffic Monitor <noreply@yourdomain.com>` (domain verified with the provider) |
| `APP_URL` | `https://monitor.yourdomain.com` (needed for the sign-in link) |
| `SESSION_SECRET` | `openssl rand -hex 32` (so logins survive restarts) |

The separate `/admin` page still has its own username/password on top of this.

## Destination monitor (Cloudflare dashboard)

Besides the live speed graphs, the app can report **where** office traffic goes (Claude, ChatGPT/OpenAI, Cursor, a top-100 sites list, every other destination labelled with its network owner) and **which uplink** carries it. It pushes per-minute totals to the separate Cloudflare Worker dashboard in `../router-destination-monitor` (email-OTP login).

It starts with the server when `WORKER_URL` and `AGENT_TOKEN` are set in `.env` (see `.env.example`), and uses the same router connection. Code is in `destinations/`; `npm test` runs its checks. Run only one copy of the app with these set, or traffic is counted twice.

### Security first: the router's public IP

Do not expose the RouterOS API (8728/8729), Winbox (8291), SSH or WebFig to the internet. Run the app on a machine in the office: it talks to the router on the LAN and only makes outbound HTTPS calls.

Check from **outside** the office (a phone hotspot, for example):

```bash
nmap -Pn -p 21,22,23,80,443,8291,8728,8729 YOUR_PUBLIC_IP
```

Every port should be `filtered` or `closed`. On the router:

```
/ip service print
/ip firewall filter print where chain=input
```

Disable services you don't use (`/ip service disable telnet,ftp,www,api-ssl`) and restrict the API to the app's address (`/ip service set api address=192.168.88.50/32`).


### Router setup

Create a read-only user for the app:

```
/user group add name=monitor policy=read,api,!write,!policy,!sensitive
/user add name=monitor group=monitor password=CHANGE_ME address=192.168.88.50/32
```

Requirements:

- **Office devices use the router as their DNS server.** Without this, the DNS cache is empty and destinations show up as raw IPs.
- **Connection byte counters.** Check that `/ip firewall connection print detail` shows `orig-bytes` and `repl-bytes` on your RouterOS version. The app reads them as `origBytes`/`replBytes` (see `destinations/core.js`).


### Name destinations with TLS SNI (recommended)

Office devices often don't use the router for DNS, so the DNS cache can't name destinations. Instead, mangle rules read the site name from each HTTPS handshake (`tls-host`) and add the server IP to an address-list per service or site (`dm-svc-claude`, `dm-site-google.com`, ...). The poller reads those lists every minute.

```bash
npm run -s router-rules > router-rules.rsc   # or: npm run router-rules:apply (needs MIKROTIK_ADMIN_USER/PASSWORD)
```

Upload `router-rules.rsc` to the router (Files), then run `/import router-rules.rsc`. Or send it over SSH with a write-capable user (every line uses full paths, so this works without file upload):

```bash
ssh -i ~/.ssh/KEY USER@ROUTER "$(grep -v '^#' router-rules.rsc)"
```

Re-running it replaces the old rules. To remove everything:

```
/ip firewall mangle remove [find comment~"^dm:"]
/ip firewall address-list remove [find list~"^dm-"]
```

Notes:
- Only the first 8 KB of each HTTPS connection goes through the rules, so the CPU cost stays low. Check `/system resource` CPU after applying.
- QUIC (HTTP/3 over UDP) has no `tls-host` match, but its traffic is still named when the same server IP was seen over TCP.
- Run `/ip firewall address-list print where list~"^dm-"` a few minutes after applying. If it stays empty, your RouterOS build doesn't match large (split) ClientHellos, and SNI naming won't work on it.
- After editing `destinations/services.js`, regenerate and re-import the script.


### Uplinks, IP names

- `UPLINKS=BracNet=ether5-bracnet,Orbit=OrbitPPP` (defaults to `MIKROTIK_INTERFACES`): each WAN interface's byte counters are charted on the **Uplinks** tab (download = rx, upload = tx). Down or idle links write no rows.
- Destination IPs without an SNI/DNS name are labelled with their network owner via Team Cymru's DNS service, e.g. `Cloudflare, Inc. (104.18.2.204)`. IPs in a network a service owns outright (`SERVICE_ASNS` in `destinations/services.js`, e.g. Anthropic AS399358) count as that service. This sends destination IPs, not who visited them, to Team Cymru.


### Known limits

- **Encrypted DNS / ECH:** browsers using DNS-over-HTTPS skip the router's DNS cache, so their traffic shows as raw IPs. Block DoH, or force DNS to the router, if you need full coverage.
- **Shared CDN IPs:** one IP can serve many sites. Names come from the last DNS answer seen for that IP, so attribution is approximate.
- **Retries can double-count:** ingest adds to existing totals. If the Worker applied a batch but the response was lost, the app resends it.
- **D1 write budget:** about 55 rows per minute with the defaults (TOP_N=50, FLUSH_SECONDS=300). Raising TOP_N may need the Workers Paid plan.
- **Dashboard refresh:** polls every 30 s, not live streaming.
- **Top-100 list:** hand-picked in `destinations/services.js`. Swap in the Tranco list for the exact ranking.
- **Privacy:** this logs where staff browse. Have a written policy and tell employees before you turn it on.
