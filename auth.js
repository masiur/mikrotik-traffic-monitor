// Email one-time-code login for the whole app (pages, API and Socket.IO).
// Only addresses in ALLOWED_EMAILS can log in. Codes are sent through an HTTPS email API:
//   EMAIL_API_URL  e.g. https://api.resend.com/emails (any API taking the same JSON)
//   EMAIL_API_KEY  sent as "Authorization: Bearer <key>"
//   EMAIL_FROM     e.g. "Traffic Monitor <noreply@yourdomain.com>"
//   APP_URL        public address, e.g. https://authnet.example.com. When set, the email also has a
//                  one-click sign-in link (never built from the request's Host header, which can be forged).
// Set AUTH_DISABLED=true only for a private LAN-only install.
const crypto = require("crypto");
const express = require("express");

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5; // wrong guesses per code
const OTP_MAX_REQUESTS = 5; // codes per email per 15 min
const OPEN_PATHS = new Set([
  "/login", "/login.html", "/api/auth/request-otp", "/api/auth/verify", "/auth/magic", "/api/auth/magic",
]);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const normEmail = (x) => String(x ?? "").trim().toLowerCase();
const hash = (s) => crypto.createHash("sha256").update(s).digest("hex");
const sameHash = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// publicPaths: extra paths anyone can open without logging in (e.g. the public WAN page).
function setupEmailAuth(app, io, sessionMiddleware, loginPage, publicPaths = []) {
  const openPaths = new Set([...OPEN_PATHS, ...publicPaths]);
  const env = process.env;
  const disabled = env.AUTH_DISABLED === "true";
  const allowed = env.ALLOWED_EMAILS ? env.ALLOWED_EMAILS.split(",").map(normEmail).filter(Boolean) : [];
  if (disabled) console.log("[!] AUTH_DISABLED=true: dashboard is open to anyone who can reach it");
  else if (!allowed.length) console.log("[!] ALLOWED_EMAILS is empty: nobody can log in");
  else if (!env.EMAIL_API_URL && env.DEV_LOG_OTP !== "true") console.log("[!] EMAIL_API_URL is not set: login codes cannot be sent");

  const appUrl = String(env.APP_URL || "").replace(/\/$/, "");
  if (!disabled && !appUrl) console.log("[!] APP_URL is not set: login emails will have a code but no sign-in link");

  // email -> { codeHash, tokenHash, expiresAt, attempts }, plus request times for rate limiting.
  // ponytail: in-memory, so pending codes are lost on restart (users just request a new one).
  const codes = new Map();
  const requests = new Map();

  async function sendCode(email, code, link) {
    if (!env.EMAIL_API_URL) {
      if (env.DEV_LOG_OTP === "true") {
        console.log(`[dev] login code for ${email}: ${code}`);
        if (link) console.log(`[dev] magic link: ${link}`);
        return;
      }
      throw new Error("EMAIL_API_URL not set");
    }
    const headers = { "Content-Type": "application/json" };
    if (env.EMAIL_API_KEY) headers.Authorization = `Bearer ${env.EMAIL_API_KEY}`;
    // Resend-compatible body; adjust here if your email API expects another shape.
    const res = await fetch(env.EMAIL_API_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({
        from: env.EMAIL_FROM,
        to: [email],
        subject: "Your traffic monitor login code",
        text: link
          ? `Sign in: ${link}\n\nOr enter this code: ${code}\n\nThe link and code work once and expire in 10 minutes.`
          : `Your login code is ${code}. It expires in 10 minutes.`,
        html: `<p>${link ? `<a href="${esc(link)}" style="display:inline-block;padding:10px 18px;background:#3b82f6;color:#fff;border-radius:6px;text-decoration:none;font-weight:600">Sign in to Traffic Monitor</a></p><p>Or enter this code:` : "Your login code:"} <b style="font-size:20px;letter-spacing:3px">${code}</b></p><p style="color:#666">Works once, expires in 10 minutes. If you didn't ask for it, ignore this email.</p>`,
      }),
    });
    if (!res.ok) throw new Error(`email API ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }

  app.post("/api/auth/request-otp", async (req, res) => {
    const email = normEmail(req.body?.email);
    // Same answer for unknown addresses, so the response doesn't reveal the allowlist.
    if (!allowed.includes(email)) return res.json({ ok: true });
    const now = Date.now();
    const recent = (requests.get(email) || []).filter((t) => now - t < 15 * 60 * 1000);
    if (recent.length >= OTP_MAX_REQUESTS) return res.json({ ok: true });
    requests.set(email, [...recent, now]);

    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    const token = crypto.randomBytes(32).toString("base64url");
    codes.set(email, {
      codeHash: hash(`${email}:${code}`), tokenHash: hash(`${email}:${token}`), expiresAt: now + OTP_TTL_MS, attempts: 0,
    });
    const link = appUrl && `${appUrl}/auth/magic?email=${encodeURIComponent(email)}&token=${token}`;
    try {
      await sendCode(email, code, link);
      res.json({ ok: true });
    } catch (err) {
      console.log(`[-] Login code email failed: ${err.message}`);
      res.status(502).json({ error: "Could not send the code" });
    }
  });

  app.post("/api/auth/verify", (req, res) => {
    const email = normEmail(req.body?.email);
    const code = String(req.body?.code ?? "");
    const entry = codes.get(email);
    const fail = () => res.status(401).json({ error: "Invalid or expired code" });
    if (!/^\d{6}$/.test(code) || !entry || entry.expiresAt < Date.now() || entry.attempts >= OTP_MAX_ATTEMPTS) {
      return fail();
    }
    entry.attempts++;
    if (!sameHash(entry.codeHash, hash(`${email}:${code}`))) return fail();
    codes.delete(email);
    logIn(req, email, (err) => (err ? res.status(500).json({ error: "Session error" }) : res.json({ ok: true, email })));
  });

  // Magic link. The GET only shows a page that POSTs the token, so email scanners that pre-fetch
  // links don't use up the one-time token; a real browser submits it straight away.
  app.get("/auth/magic", (req, res) => {
    res.type("html").send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Signing in…</title><body style="font:16px system-ui;display:grid;place-items:center;min-height:90vh">
<form method="post" action="/api/auth/magic"><input type="hidden" name="email" value="${esc(req.query.email || "")}">
<input type="hidden" name="token" value="${esc(req.query.token || "")}"><p>Signing you in…</p>
<button style="font:inherit;padding:10px 18px">Continue</button></form>
<script>document.forms[0].submit()</script>`);
  });

  app.post("/api/auth/magic", express.urlencoded({ extended: false }), (req, res) => {
    const email = normEmail(req.body?.email);
    const token = String(req.body?.token ?? "");
    const entry = codes.get(email);
    if (!token || !entry || entry.expiresAt < Date.now() || !sameHash(entry.tokenHash, hash(`${email}:${token}`))) {
      return res.redirect("/login?expired=1");
    }
    codes.delete(email);
    logIn(req, email, (err) => (err ? res.status(500).send("Session error") : res.redirect("/")));
  });

  // New session id on login (prevents session fixation).
  function logIn(req, email, done) {
    req.session.regenerate((err) => {
      if (err) return done(err);
      req.session.email = email;
      done();
    });
  }

  app.get("/login", (req, res) => res.sendFile(loginPage));
  app.get("/logout", (req, res) => req.session.destroy(() => res.redirect("/login")));

  // Everything else needs a logged-in session.
  app.use((req, res, next) => {
    if (disabled || openPaths.has(req.path) || req.session?.email) return next();
    if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Not authenticated" });
    res.redirect("/login");
  });

  // Socket.IO accepts everyone (the public WAN page needs live data); socket.data.authed tells
  // server.js which sockets may receive private events.
  io.engine.use(sessionMiddleware);
  io.use((socket, next) => {
    socket.data.authed = disabled || Boolean(socket.request.session?.email);
    next();
  });
}

module.exports = { setupEmailAuth };
