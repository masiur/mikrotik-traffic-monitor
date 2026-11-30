// Email one-time-code login for the whole app (pages, API and Socket.IO).
// Only addresses in ALLOWED_EMAILS can log in. Codes are sent through an HTTPS email API:
//   EMAIL_API_URL  e.g. https://api.resend.com/emails (any API taking the same JSON)
//   EMAIL_API_KEY  sent as "Authorization: Bearer <key>"
//   EMAIL_FROM     e.g. "Traffic Monitor <noreply@yourdomain.com>"
// Set AUTH_DISABLED=true only for a private LAN-only install.
const crypto = require("crypto");

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5; // wrong guesses per code
const OTP_MAX_REQUESTS = 5; // codes per email per 15 min
const OPEN_PATHS = new Set(["/login", "/login.html", "/api/auth/request-otp", "/api/auth/verify"]);

const normEmail = (x) => String(x ?? "").trim().toLowerCase();
const hash = (s) => crypto.createHash("sha256").update(s).digest("hex");
const sameHash = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function setupEmailAuth(app, io, sessionMiddleware, loginPage) {
  const env = process.env;
  const disabled = env.AUTH_DISABLED === "true";
  const allowed = env.ALLOWED_EMAILS ? env.ALLOWED_EMAILS.split(",").map(normEmail).filter(Boolean) : [];
  if (disabled) console.log("[!] AUTH_DISABLED=true: dashboard is open to anyone who can reach it");
  else if (!allowed.length) console.log("[!] ALLOWED_EMAILS is empty: nobody can log in");
  else if (!env.EMAIL_API_URL && env.DEV_LOG_OTP !== "true") console.log("[!] EMAIL_API_URL is not set: login codes cannot be sent");

  // email -> { codeHash, expiresAt, attempts }, plus request times for rate limiting.
  // ponytail: in-memory, so pending codes are lost on restart (users just request a new one).
  const codes = new Map();
  const requests = new Map();

  async function sendCode(email, code) {
    if (!env.EMAIL_API_URL) {
      if (env.DEV_LOG_OTP === "true") return console.log(`[dev] login code for ${email}: ${code}`);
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
        text: `Your login code is ${code}. It expires in 10 minutes.`,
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
    codes.set(email, { codeHash: hash(`${email}:${code}`), expiresAt: now + OTP_TTL_MS, attempts: 0 });
    try {
      await sendCode(email, code);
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
    // New session id on login (prevents session fixation).
    req.session.regenerate((err) => {
      if (err) return res.status(500).json({ error: "Session error" });
      req.session.email = email;
      res.json({ ok: true, email });
    });
  });

  app.get("/login", (req, res) => res.sendFile(loginPage));
  app.get("/logout", (req, res) => req.session.destroy(() => res.redirect("/login")));

  // Everything else needs a logged-in session.
  app.use((req, res, next) => {
    if (disabled || OPEN_PATHS.has(req.path) || req.session?.email) return next();
    if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Not authenticated" });
    res.redirect("/login");
  });

  // Live data over Socket.IO too.
  io.engine.use(sessionMiddleware);
  io.use((socket, next) => {
    if (disabled || socket.request.session?.email) return next();
    next(new Error("Not authenticated"));
  });
}

module.exports = { setupEmailAuth };
