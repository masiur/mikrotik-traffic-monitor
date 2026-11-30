# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Real-time MikroTik router traffic monitor. Single-process Node.js server that connects to MikroTik RouterOS API, polls interface stats every second, and pushes live speed data to browser clients via WebSocket.

## Commands

- `npm start` — run the server (production)
- `npm run dev` — run with `--watch` for auto-restart on file changes
- `docker compose up --build` — run via Docker

- `npm test` — checks for the destination monitor logic (`test/destinations.test.js`)
- `npm run router-rules` / `npm run router-rules:apply` — print or install the TLS SNI mangle rules

No linter is configured.

## Architecture

**Single entry point:** `server.js` — Express HTTP server + Socket.IO WebSocket server in one process.

**Data flow:**
1. Server connects to MikroTik router(s) via RouterOS API (TCP port 8728) with failover across multiple hosts
2. Polls `/interface` menu every `POLL_INTERVAL` seconds for byte counters
3. Calculates delta between polls to derive Mbps speeds
4. Emits `traffic` (WAN) and `vlan_traffic` (VLAN) events to all connected Socket.IO clients
5. Auto-reconnects on connection loss, trying each host in `MIKROTIK_HOSTS`

**Frontend pages (all in `public/`):**
- `index.html` — WAN traffic dashboard (Chart.js graphs, download=rx, upload=tx from router perspective)
- `vlans.html` — VLAN traffic dashboard (perspective is swapped: download=tx, upload=rx from user perspective)
- `admin.html` — Connected users table (IP, MAC, hostname from ARP + DHCP data), protected by HTTP Basic Auth

**Destination monitor (`destinations/`):** started from `server.js` when `WORKER_URL` and `AGENT_TOKEN` are set. Every `DEST_POLL_SECONDS` it reads `/ip/firewall/connection`, `/interface` (uplinks from `UPLINKS`, default `MIKROTIK_INTERFACES`) and the `dm-` SNI address-lists on the shared connection, aggregates per-minute bytes by service/site/destination/uplink (`core.js`, pure and tested), labels raw IPs with their network owner (`names.js`, Team Cymru DNS), and POSTs to the Cloudflare Worker in `../router-destination-monitor`. First poll after start or an error is only a baseline.

**Login (`auth.js`):** every page, `/api/*` and Socket.IO need `req.session.email`, set by email one-time code (`POST /api/auth/request-otp` + `/api/auth/verify`) or the single-use magic link (`/auth/magic`, built from `APP_URL`). Only `ALLOWED_EMAILS`; mail goes through `EMAIL_API_URL`/`EMAIL_API_KEY`/`EMAIL_FROM`. Codes live in memory. `/admin` keeps its separate username/password.

**Key API endpoints:**
- `GET /api/config` — returns app title/logo/interface list for frontend init (needs login)
- `GET /api/admin/users` — Basic Auth protected, returns ARP/DHCP user list from router

**Socket.IO events:**
- Server emits: `connected`, `traffic`, `vlan_traffic`, `error`, `status`
- Client emits: `start_monitor` (triggers polling loop if not already running)

## Configuration

All config via `.env` (see `.env.example`). Key variables:
- `MIKROTIK_HOSTS` — comma-separated router IPs (failover order)
- `MIKROTIK_INTERFACES` / `MIKROTIK_VLAN_INTERFACES` — which interfaces to monitor
- `ADMIN_USER` / `ADMIN_PASSWORD` — credentials for `/admin`
- `ALLOWED_EMAILS`, `EMAIL_API_URL`, `EMAIL_API_KEY`, `EMAIL_FROM`, `APP_URL`, `SESSION_SECRET` — email login

## Important Patterns

- The `apiClient` global holds the active RouterOS connection (`{ client, api }`). The monitor loop, admin endpoint and destination poller share it. `connectRouter()` shares one in-flight connect between concurrent callers.
- `routeros-client` returns string values for booleans and numbers — always compare with both `true` and `"true"`, and `parseInt` byte counters.
- Byte counter rollover (64-bit wrap) is handled by clamping negative diffs to 0.
- No external dependencies for auth — Basic Auth is implemented inline using `Buffer.from(base64)`.
