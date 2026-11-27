// Dashboard simple protégé par DASHBOARD_PASSWORD (session par cookie signé, HttpOnly, SameSite=Strict).
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");

const COOKIE = "ytdlp_session";
const SESSION_MS = 12 * 3600 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const ID_RE = /^[A-Za-z0-9_-]{11}$/;

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();

module.exports = function mountDashboard(app, ctx) {
  const secret = sha(`dashboard:${ctx.password}:${ctx.token || ""}`);
  const sign = (v) => crypto.createHmac("sha256", secret).update(v).digest("base64url");
  const samePassword = (given) => crypto.timingSafeEqual(sha(given), sha(ctx.password));

  const makeSession = () => { const exp = String(Date.now() + SESSION_MS); return `${exp}.${sign(exp)}`; };
  function validSession(req) {
    const m = (req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith(COOKIE + "="));
    if (!m) return false;
    const [exp, sig] = m.slice(COOKIE.length + 1).split(".");
    if (!exp || !sig || Number(exp) < Date.now()) return false;
    const a = Buffer.from(sig), b = Buffer.from(sign(exp));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  function setSession(req, res, value, maxAgeSec) {
    const flags = ["Path=/dashboard", "HttpOnly", "SameSite=Strict", `Max-Age=${maxAgeSec}`];
    if (req.secure) flags.push("Secure");
    res.append("Set-Cookie", `${COOKIE}=${value}; ${flags.join("; ")}`);
  }

  // Anti brute-force : 5 échecs par IP => blocage 15 min.
  const fails = new Map();
  const locked = (ip) => { const f = fails.get(ip); return f && f.count >= MAX_FAILS && f.until > Date.now(); };
  function fail(ip) {
    const f = fails.get(ip);
    if (!f || f.until <= Date.now()) fails.set(ip, { count: 1, until: Date.now() + LOCK_MS });
    else f.count++;
    if (fails.size > 1000) for (const [k, v] of fails) if (v.until <= Date.now()) fails.delete(k);
  }

  const r = express.Router();
  const views = path.join(__dirname, "views");

  r.use((req, res, next) => {
    res.set({
      "Content-Security-Policy": "default-src 'self'; media-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
      "Cache-Control": "no-store",
    });
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) { // protection CSRF en plus de SameSite=Strict
      const site = req.get("Sec-Fetch-Site");
      if (site && site !== "same-origin" && site !== "none") return res.status(403).json({ error: "forbidden" });
      const origin = req.get("Origin");
      if (origin) {
        try { if (new URL(origin).host !== req.get("Host")) return res.status(403).json({ error: "forbidden" }); }
        catch { return res.status(403).json({ error: "forbidden" }); }
      }
    }
    next();
  });

  r.use("/assets", express.static(path.join(__dirname, "public"), { index: false, setHeaders: (res) => res.set("Cache-Control", "no-cache") }));

  function loginPage(res, message, status = 200) {
    const html = fs.readFileSync(path.join(views, "login.html"), "utf8").replace("{{message}}", message || "");
    res.status(status).type("html").send(html);
  }

  r.get("/", (req, res) => {
    if (validSession(req)) return res.sendFile(path.join(views, "dashboard.html"));
    loginPage(res, req.query.e === "1" ? "Mot de passe incorrect." : "");
  });

  r.post("/login", express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
    if (locked(req.ip)) return loginPage(res, "Trop de tentatives. Réessaie dans quelques minutes.", 429);
    const given = typeof req.body.password === "string" ? req.body.password : "";
    if (!given || !samePassword(given)) { fail(req.ip); return res.redirect(303, "/dashboard?e=1"); }
    fails.delete(req.ip);
    setSession(req, res, makeSession(), SESSION_MS / 1000);
    res.redirect(303, "/dashboard");
  });

  r.post("/logout", (req, res) => { setSession(req, res, "", 0); res.redirect(303, "/dashboard"); });

  // Tout ce qui suit demande une session valide.
  r.use((req, res, next) => (validSession(req) ? next() : res.status(401).json({ error: "session expirée" })));
  r.use("/api", express.json({ limit: "1mb" }));

  r.get("/api/status", async (req, res) => {
    res.json({ ytdlp: await ctx.ytdlpVersion(), ...ctx.status() });
  });

  r.post("/api/trailer", async (req, res) => {
    const id = ctx.videoId(req.body && req.body.url);
    if (!id) return res.status(400).json({ error: "Lien ou identifiant YouTube invalide." });
    try {
      const file = await ctx.getFile(id);
      res.json({ id, bytes: fs.statSync(file).size, url: `/dashboard/trailer/${id}.mp4`, apiPath: `/trailer/${id}.mp4` });
    } catch (e) {
      res.status(e.status || 502).json({ error: String(e.message).slice(0, 300) });
    }
  });

  r.get("/trailer/:id.mp4", async (req, res) => {
    if (!ID_RE.test(req.params.id)) return res.sendStatus(404);
    try {
      const file = await ctx.getFile(req.params.id);
      res.sendFile(file, { headers: { "Content-Type": "video/mp4" }, cacheControl: false, dotfiles: "allow" });
    } catch { res.sendStatus(404); }
  });

  r.get("/api/cache", (req, res) => {
    res.json({ files: ctx.listCache().sort((a, b) => b.mtime - a.mtime).map((e) => ({
      id: path.basename(e.file, ".mp4"), bytes: e.size, mtime: e.mtime,
    })) });
  });
  r.delete("/api/cache/:id", (req, res) => {
    if (!ID_RE.test(req.params.id)) return res.status(400).json({ error: "identifiant invalide" });
    res.json({ removed: ctx.removeFromCache(req.params.id) });
  });
  r.delete("/api/cache", (req, res) => res.json({ removed: ctx.clearCache() }));

  r.get("/api/cookies", (req, res) => res.json(ctx.cookies.status()));
  r.post("/api/cookies", (req, res) => {
    try { ctx.cookies.save(req.body && req.body.cookies); res.json(ctx.cookies.status()); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  r.delete("/api/cookies", (req, res) => { ctx.cookies.remove(); res.json(ctx.cookies.status()); });

  r.use((err, req, res, next) => { // JSON invalide, corps trop gros...
    if (res.headersSent) return next(err);
    res.status(err.status >= 400 && err.status < 500 ? err.status : 500).json({ error: "Requête invalide." });
  });

  app.use("/dashboard", r);
  app.get("/", (req, res) => res.redirect("/dashboard"));
};
