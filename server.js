require("dotenv").config(); // charge un éventuel fichier .env (local ou compose)
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const { execFile, spawn } = require("child_process");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { TRAILER_ID, trailerId, parseTrailerId, findAllocineTrailers, resolveAllocine } = require("./trailerSources");

const app = express();
app.disable("x-powered-by");
// Derrière un unique reverse proxy de confiance (WDook, nginx...) : TRUST_PROXY=1 (cookie Secure, IP réelle).
if (process.env.TRUST_PROXY) app.set("trust proxy", /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY);

// ---------- Configuration ----------
function intEnv(name, def) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
}
const TOKEN = process.env.API_TOKEN;
const BIN = process.env.YTDLP_BIN || "yt-dlp";
const EXTRA_ARGS = String(process.env.YTDLP_EXTRA_ARGS || "").split(/\s+/).filter(Boolean);
// Runtime JS facultatif pour les extracteurs configurés par l’administrateur.
const JS_RUNTIME = process.env.YTDLP_JS_RUNTIME || "off";
// Liste blanche facultative pour les routes génériques.
const ALLOWED_HOSTS = String(process.env.ALLOWED_HOSTS || "")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const DATA_DIR = path.resolve(process.env.DATA_DIR || (fs.existsSync("/data") ? "/data" : path.join(process.cwd(), "data")));
const CACHE_DIR = path.join(DATA_DIR, "trailer-cache");
const MAX_CONCURRENT_DOWNLOADS = intEnv("MAX_CONCURRENT_DOWNLOADS", 2);
const DOWNLOAD_TIMEOUT_MS = intEnv("DOWNLOAD_TIMEOUT_SEC", 7200) * 1000;
const TRAILER_TIMEOUT_MS = intEnv("TRAILER_TIMEOUT_SEC", 180) * 1000;
const TRAILER_CONCURRENCY = Math.min(4, Math.max(1, Math.floor(intEnv("TRAILER_CONCURRENCY", 2))));
const TRAILER_CONNECTIONS = Math.min(8, Math.max(1, Math.floor(intEnv("TRAILER_CONNECTIONS", 8))));
const FILE_TTL_MS = intEnv("CACHE_TTL_HOURS", 168) * 3600 * 1000;
const MAX_CACHE_BYTES = intEnv("CACHE_MAX_MB", 2000) * 1024 * 1024;
const MAX_FILE_MB = intEnv("MAX_FILE_MB", 300);
const MAX_QUEUE = intEnv("MAX_QUEUE", 5);
const MAX_HEIGHT = Math.min(2160, Math.max(240, intEnv("TRAILER_MAX_HEIGHT", 1080)));
// Dashboard (/dashboard) : activé seulement si DASHBOARD_PASSWORD est défini (8 caractères minimum).
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || "";
const DASHBOARD_ENABLED = DASHBOARD_PASSWORD.length >= 8;
if (DASHBOARD_PASSWORD && !DASHBOARD_ENABLED) console.error("DASHBOARD_PASSWORD doit faire au moins 8 caractères : dashboard désactivé.");

// ---------- Auth ----------
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Préférer l'en-tête "Authorization: Bearer <token>" (ou "x-api-token") : ?token= reste accepté
// pour ne pas casser l'existant, mais finit dans les logs du reverse proxy.
function givenToken(req) {
  const auth = req.get("authorization") || "";
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  return (bearer && bearer[1]) || req.get("x-api-token") || req.query.token;
}

app.get("/health", (req, res) => res.json({ ok: true, trailerSources: ["allocine", "dailymotion"] }));

app.use((req, res, next) => {
  // Le dashboard a sa propre authentification (mot de passe + session).
  if (DASHBOARD_ENABLED && (req.path === "/" || req.path === "/dashboard" || req.path.startsWith("/dashboard/"))) return next();
  if (!TOKEN || !safeEqual(givenToken(req), TOKEN)) return res.status(401).json({ error: "unauthorized" });
  next();
});

// ---------- Validation ----------
function isPrivateHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const version = net.isIP(h);
  if (version === 4) {
    const [a, b] = h.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (version === 6) return h === "::1" || h === "::" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith("::ffff:");
  return false;
}

// http/https uniquement, pas d'hôte interne (SSRF), liste blanche optionnelle, "--" devant l'URL côté yt-dlp.
function getUrl(req, res) {
  try {
    const u = new URL(String(req.query.url || ""));
    if (!["http:", "https:"].includes(u.protocol)) throw new Error("bad protocol");
    const host = u.hostname.toLowerCase();
    if (isPrivateHost(host)) throw new Error("private host");
    if (/(^|\.)(youtube(?:-nocookie)?\.com|youtu\.be|googlevideo\.com)\.?$/.test(host)) throw new Error("source disabled");
    if (ALLOWED_HOSTS.length && !ALLOWED_HOSTS.some((a) => host === a || host.endsWith("." + a))) throw new Error("host not allowed");
    return u.toString();
  } catch {
    res.status(400).json({ error: "invalid url" });
    return null;
  }
}

// ---------- yt-dlp ----------
function prepare(extra = [], defaults = []) {
  const args = ["--ignore-config", "--no-warnings", "--no-color"];
  if (JS_RUNTIME !== "off") args.push("--js-runtimes", JS_RUNTIME);
  return [...args, ...defaults, ...EXTRA_ARGS, ...extra];
}

function ytdlp(extra, timeout = 30000, defaults = []) {
  return runFile(BIN, prepare(extra, defaults), timeout);
}

function runFile(bin, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      err ? reject(new Error(String(stderr || "").slice(-500) || err.message)) : resolve(stdout);
    });
  });
}

// /info?url=...  -> métadonnées JSON
app.get("/info", async (req, res) => {
  const url = getUrl(req, res); if (!url) return;
  try {
    res.json(JSON.parse(await ytdlp(["-J", "--no-playlist", "--", url])));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// /stream?url=...  -> URL directe du flux.
// Attention : ces liens sont liés à l'IP de ce serveur, ils ne sont pas lisibles depuis une autre machine.
// Pour retransmettre une vidéo à un autre projet, utiliser /trailer.
app.get("/stream", async (req, res) => {
  const url = getUrl(req, res); if (!url) return;
  try {
    const out = await ytdlp(["-g", "-f", "bv*+ba/b", "--no-playlist", "--", url]);
    res.json({ urls: out.trim().split("\n") });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- Cache d'extraction ----------
// On garde le résultat INFO_CACHE_MIN minutes (20 par défaut)
// et /download le réutilise via --load-info-json au lieu de ré-extraire. INFO_CACHE_MIN=0 désactive le cache.
const INFO_TTL_MS = Number(process.env.INFO_CACHE_MIN ?? 20) * 60 * 1000;
const infoCache = new Map();   // url -> { at, file }
const infoPending = new Map(); // url -> extraction en cours (évite les doublons simultanés)

function getInfoFile(url) {
  const hit = infoCache.get(url);
  if (hit && Date.now() - hit.at < INFO_TTL_MS && fs.existsSync(hit.file)) return Promise.resolve(hit.file);
  if (infoPending.has(url)) return infoPending.get(url);
  const job = ytdlp(["-J", "--no-clean-info-json", "--no-playlist", "--", url], 60000)
    .then((raw) => {
      const info = JSON.parse(raw);
      delete info.requested_formats;   // chaque appel choisit son propre format
      delete info.requested_downloads;
      const file = path.join(os.tmpdir(), `ytdlp-info-${crypto.randomUUID()}.json`);
      fs.writeFileSync(file, JSON.stringify(info), { mode: 0o600 });
      if (hit) fs.unlink(hit.file, () => {});
      infoCache.set(url, { at: Date.now(), file });
      return file;
    })
    .finally(() => infoPending.delete(url));
  infoPending.set(url, job);
  return job;
}

function clearInfoCache() {
  for (const e of infoCache.values()) { try { fs.unlinkSync(e.file); } catch { /* déjà supprimé */ } }
  infoCache.clear();
}
if (INFO_TTL_MS > 0) {
  setInterval(() => {
    for (const [u, e] of infoCache) {
      if (Date.now() - e.at > INFO_TTL_MS) { fs.unlink(e.file, () => {}); infoCache.delete(u); }
    }
  }, 60000).unref();
}
process.once("exit", clearInfoCache);

// /download?url=...&quality=1080&filename=ma_vod
// Télécharge la VOD et la renvoie en streaming (pas de stockage), en MPEG-TS.
let activeDownloads = 0;
app.get("/download", async (req, res) => {
  const url = getUrl(req, res); if (!url) return;
  if (activeDownloads >= MAX_CONCURRENT_DOWNLOADS) {
    res.set("Retry-After", "30");
    return res.status(429).json({ error: "trop de téléchargements en cours" });
  }

  const q = parseInt(req.query.quality, 10);
  const fmt = q > 0 ? `b[height<=${q}]/b` : "b";
  const name = String(req.query.filename || "vod").replace(/[^\w.-]+/g, "_").slice(0, 100);

  activeDownloads++;
  // Extraction réutilisée depuis le cache ; si elle échoue, on retombe sur la commande d'origine.
  let source = ["--", url];
  if (INFO_TTL_MS > 0) {
    try { source = ["--no-clean-info-json", "--load-info-json", await getInfoFile(url)]; }
    catch { /* repli : yt-dlp ré-extrait lui-même */ }
  }
  if (res.destroyed) { activeDownloads--; return; } // le client a coupé pendant l'extraction
  const prep = prepare(["-f", fmt, "--no-playlist", "--hls-use-mpegts", "--concurrent-fragments", "4", "-q", "-o", "-", ...source]);
  const p = spawn(BIN, prep);
  const timer = setTimeout(() => p.kill("SIGKILL"), DOWNLOAD_TIMEOUT_MS);
  let finished = false;
  const done = () => { if (finished) return; finished = true; clearTimeout(timer); activeDownloads--; };

  let started = false;
  let err = "";
  p.stderr.on("data", (d) => { if (err.length < 20000) err += d; });
  p.stdout.once("data", () => {
    started = true;
    res.setHeader("Content-Type", "video/mp2t");
    res.setHeader("Content-Disposition", `attachment; filename="${name}.ts"`);
  });
  p.stdout.pipe(res);
  p.on("error", (e) => {
    done();
    if (!res.headersSent) res.status(500).json({ error: `yt-dlp: ${e.message}` });
    else res.end();
  });
  p.on("close", (code) => {
    done();
    if (res.writableEnded) return;
    if (!started && !res.headersSent) res.status(500).json({ error: err.slice(-500) || `yt-dlp exit ${code}` });
    else res.end();
  });
  res.on("close", () => p.kill("SIGKILL")); // le client coupe -> on arrête yt-dlp
});

// ---------- /trailer : MP4 téléchargé une fois, gardé en cache disque, servi avec Range ----------
const TRAILER_FORMAT = `b[ext=mp4][vcodec^=avc1][acodec^=mp4a][height<=${MAX_HEIGHT}]`;
const fileFor = (id) => path.join(CACHE_DIR, `${id}.mp4`);

// Un vrai MP4 commence par une boîte « ftyp » (octets 4 à 8).
function isMp4(file) {
  try {
    const fd = fs.openSync(file, "r");
    const head = Buffer.alloc(8);
    fs.readSync(fd, head, 0, 8, 0);
    fs.closeSync(fd);
    return head.toString("latin1", 4, 8) === "ftyp";
  } catch { return false; }
}

function freshFile(id) {
  try {
    const st = fs.statSync(fileFor(id));
    if (st.size > 0 && Date.now() - st.mtimeMs < FILE_TTL_MS && isMp4(fileFor(id))) return fileFor(id);
  } catch { /* absent */ }
  return null;
}

function listCache() {
  try {
    return fs.readdirSync(CACHE_DIR).filter((n) => n.endsWith(".mp4")).map((name) => {
      const file = path.join(CACHE_DIR, name);
      const st = fs.statSync(file);
      return { file, size: st.size, mtime: st.mtimeMs };
    });
  } catch { return []; }
}

function prune() {
  const now = Date.now();
  const entries = listCache().filter((e) => {
    if (now - e.mtime < FILE_TTL_MS) return true;
    try { fs.unlinkSync(e.file); return false; } catch { return true; }
  });
  let total = entries.reduce((n, e) => n + e.size, 0);
  if (total > MAX_CACHE_BYTES) {
    for (const e of entries.sort((a, b) => a.mtime - b.mtime)) {
      if (total <= MAX_CACHE_BYTES * 0.8) break;
      try { fs.unlinkSync(e.file); total -= e.size; } catch { /* ignoré */ }
    }
  }
  try { // restes de téléchargements interrompus
    for (const name of fs.readdirSync(CACHE_DIR)) {
      if (/^\.trailer-[\w-]+$/.test(name)) {
        const staging = path.join(CACHE_DIR, name);
        const info = fs.lstatSync(staging);
        if (info.isDirectory() && now - info.mtimeMs > Math.max(600_000, 2 * TRAILER_TIMEOUT_MS)) {
          fs.rmSync(staging, { recursive: true, force: true });
        }
      } else if (/\.(part|ytdl|temp)/.test(name)) {
        const f = path.join(CACHE_DIR, name);
        if (now - fs.statSync(f).mtimeMs > 10 * 60 * 1000) fs.unlinkSync(f);
      }
    }
  } catch { /* dossier absent */ }
}

async function downloadAllocineMp4(url, output, timeout) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeout) });
  const maxBytes = MAX_FILE_MB * 1024 * 1024;
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes ||
      !/^video\/mp4\b/i.test(response.headers.get("content-type") || "")) {
    await response.body?.cancel();
    return false;
  }
  let bytes = 0;
  const limit = new Transform({ transform(chunk, encoding, callback) {
    bytes += chunk.length;
    if (bytes > maxBytes) callback(new Error("fichier trop volumineux"));
    else callback(null, chunk);
  } });
  await pipeline(Readable.fromWeb(response.body), limit, fs.createWriteStream(output));
  return isMp4(output);
}

async function download(id) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  prune();
  const staging = fs.mkdtempSync(path.join(CACHE_DIR, ".trailer-"));
  const target = fileFor(id);
  const deadline = performance.now() + TRAILER_TIMEOUT_MS;
  const remainingTime = () => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error("délai de préparation dépassé");
    return remaining;
  };
  try {
    const source = parseTrailerId(id);
    const { dailymotion, mp4 } = source.url ? await resolveAllocine(source, Math.min(3500, remainingTime())) : source;
    const original = path.join(staging, "allocine.mp4");
    if (mp4 && await downloadAllocineMp4(mp4, original, Math.min(8000, remainingTime())).catch(() => false)) {
      fs.renameSync(original, target);
      return target;
    }
    if (!dailymotion) throw new Error("Bande-annonce AlloCiné indisponible.");

    const output = path.join(staging, "dailymotion.mp4");
    await runFile(BIN, ["--ignore-config", "--no-playlist", "--no-warnings", "--no-mtime",
      "--socket-timeout", "8", "--retries", "2", "--fragment-retries", "2", "--abort-on-unavailable-fragments",
      "--concurrent-fragments", String(Math.min(TRAILER_CONNECTIONS, 4)),
      "--max-filesize", `${MAX_FILE_MB}M`, "-f", TRAILER_FORMAT, "-q", "-o", output,
      "--", `https://www.dailymotion.com/video/${dailymotion}`], remainingTime());
    if (!isMp4(output) || fs.statSync(output).size > MAX_FILE_MB * 1024 * 1024) {
      throw new Error("Le téléchargement Dailymotion n’a pas produit de MP4 lisible.");
    }
    fs.renameSync(output, target);
    return target;
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* repris par le nettoyage du cache */ }
  }
}

// Une seule tâche par vidéo. Les échecs sont mémorisés 10 min.
const failed = new Map();   // id -> { until, error }
const inflight = new Map(); // id -> promesse
const trailerQueue = [];
let activeTrailers = 0;
let preloadingTrailer = false;

function startQueuedTrailers() {
  while (activeTrailers < TRAILER_CONCURRENCY && trailerQueue.length) {
    const { id, resolve, reject } = trailerQueue.shift();
    activeTrailers++;
    Promise.resolve().then(() => freshFile(id) || download(id))
      .then(resolve, reject)
      .finally(() => { activeTrailers--; startQueuedTrailers(); });
  }
}

function getFile(id) {
  const ready = freshFile(id);
  if (ready) { try { const now = new Date(); fs.utimesSync(ready, now, now); } catch { /* ignoré */ } return Promise.resolve(ready); }
  const known = failed.get(id);
  if (known && known.until > Date.now()) return Promise.reject(known.error);
  if (inflight.has(id)) return inflight.get(id);
  if (inflight.size >= MAX_QUEUE) return Promise.reject(Object.assign(new Error("trop de téléchargements en attente"), { status: 429 }));
  const job = new Promise((resolve, reject) => trailerQueue.push({ id, resolve, reject }));
  const work = job
    .then((file) => { failed.delete(id); return file; })
    .catch((e) => { if (e.status !== 429) failed.set(id, { until: Date.now() + 10 * 60 * 1000, error: e }); throw e; })
    .finally(() => { inflight.delete(id); });
  inflight.set(id, work);
  startQueuedTrailers();
  return work;
}

async function sendTrailer(id, res) {
  if (!id) return res.status(400).json({ error: "Lien AlloCiné ou Dailymotion invalide." });
  const started = performance.now();
  let file;
  try { file = await getFile(id); } catch (e) {
    if (e.status === 429) res.set("Retry-After", "30");
    return res.status(e.status || 502).json({ error: String(e.message).slice(0, 300) });
  }
  res.sendFile(file, {
    headers: {
      "Content-Type": "video/mp4",
      "Cache-Control": "private, max-age=600",
      "Server-Timing": `trailer;dur=${(performance.now() - started).toFixed(1)}`,
    },
    cacheControl: false,
    dotfiles: "allow",
  });
}

app.get("/trailer/:id.mp4", (req, res) => sendTrailer(TRAILER_ID.test(req.params.id) ? req.params.id : null, res));
app.get("/trailer", (req, res) => sendTrailer(trailerId(req.query.url || req.query.id), res));

const titleSearches = new Map();
let activeTitleSearches = 0;

app.get("/trailers/search", async (req, res) => {
  const { title, originalTitle = "", year, frenchYear = "" } = req.query;
  if (typeof title !== "string" || !title.trim() || title.length > 200 || typeof originalTitle !== "string" ||
      originalTitle.length > 200 || typeof year !== "string" || !/^\d{4}$/.test(year) ||
      typeof frenchYear !== "string" || (frenchYear && !/^\d{4}$/.test(frenchYear))) return res.sendStatus(400);
  const key = JSON.stringify([title, originalTitle, year, frenchYear]);
  let entry = titleSearches.get(key);
  if (!entry || entry.until <= Date.now()) {
    if (activeTitleSearches >= 6) return res.set("Retry-After", "2").sendStatus(429);
    titleSearches.delete(key);
    if (titleSearches.size >= 512) titleSearches.delete(titleSearches.keys().next().value);
    entry = { until: Infinity };
    activeTitleSearches++;
    entry.result = findAllocineTrailers({ title: title.trim(), originalTitle: originalTitle.trim(), year, frenchYear })
      .then((trailers) => {
        entry.until = Date.now() + (trailers.length ? 6 * 3600_000 : 15 * 60_000);
        return trailers;
      }).catch(() => {
        entry.until = Date.now() + 30_000;
        return null;
      }).finally(() => { activeTitleSearches--; });
    titleSearches.set(key, entry);
  }
  const trailers = await entry.result;
  if (!trailers) return res.sendStatus(502);
  res.json({ trailers });
});

app.post("/trailer/:id/preload", async (req, res) => {
  const { id } = req.params;
  res.set("Cache-Control", "no-store");
  if (!TRAILER_ID.test(id)) return res.sendStatus(400);
  if (freshFile(id)) return res.sendStatus(204);
  if (inflight.has(id)) return res.sendStatus(202);
  // Le préchargement ne rejoint jamais la file et laisse un créneau aux lectures.
  if (preloadingTrailer || trailerQueue.length || activeTrailers >= TRAILER_CONCURRENCY - 1 || inflight.size >= MAX_QUEUE) {
    return res.set("Retry-After", "60").sendStatus(429);
  }
  preloadingTrailer = true;
  try {
    await getFile(id);
    return res.sendStatus(204);
  } catch (error) {
    return res.sendStatus(error.status || 502);
  } finally {
    preloadingTrailer = false;
  }
});

// ---------- Cache : taille / vidage ----------
function cacheStats() {
  const entries = listCache();
  return { files: entries.length, bytes: entries.reduce((n, e) => n + e.size, 0) };
}
function removeFromCache(id) {
  failed.delete(id);
  try { fs.unlinkSync(fileFor(id)); return 1; } catch { return 0; }
}
function clearCache() {
  const entries = listCache();
  for (const e of entries) { try { fs.unlinkSync(e.file); } catch { /* ignoré */ } }
  failed.clear();
  return entries.length;
}
app.get("/cache", (req, res) => res.json(cacheStats()));
app.delete("/cache", (req, res) => res.json({ removed: clearCache() }));

let versionCache = { at: 0, value: null };
function ytdlpVersion() {
  if (Date.now() - versionCache.at < 60000) return Promise.resolve(versionCache.value);
  return new Promise((resolve) => execFile(BIN, ["--version"], { timeout: 10000 }, (err, out) => {
    versionCache = { at: Date.now(), value: err ? null : String(out).trim() };
    resolve(versionCache.value);
  }));
}

// ---------- Dashboard ----------
if (DASHBOARD_ENABLED) {
  require("./dashboard")(app, {
    password: DASHBOARD_PASSWORD,
    token: TOKEN,
    getFile, trailerId, listCache, removeFromCache, clearCache, ytdlpVersion,
    status: () => ({
      activeDownloads: activeDownloads + activeTrailers, waiting: trailerQueue.length,
      maxHeight: MAX_HEIGHT, cacheTtlHours: FILE_TTL_MS / 3600000,
      cache: cacheStats(),
    }),
  });
}

const server = app.listen(process.env.PORT || 3000, () => console.log("yt-dlp API ready"));
for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => server.close(() => process.exit(0)));
