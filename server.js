require("dotenv").config(); // charge un éventuel fichier .env (local ou compose)
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const { execFile, spawn } = require("child_process");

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
// YouTube a besoin d'un runtime JS externe pour résoudre certains liens ("off" pour désactiver).
const JS_RUNTIME = process.env.YTDLP_JS_RUNTIME || "node";
// Liste blanche optionnelle de domaines (ex. "youtube.com,youtu.be,twitch.tv"). Vide = tout domaine public.
const ALLOWED_HOSTS = String(process.env.ALLOWED_HOSTS || "")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const DATA_DIR = path.resolve(process.env.DATA_DIR || (fs.existsSync("/data") ? "/data" : path.join(process.cwd(), "data")));
const CACHE_DIR = path.join(DATA_DIR, "cache");
// Cookies Netscape d'un compte Google jetable (YouTube bloque souvent les IP de VPS).
const COOKIES_FILE = process.env.COOKIES_FILE || path.join(DATA_DIR, "cookies.txt");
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

app.get("/health", (req, res) => res.json({ ok: true }));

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
    if (ALLOWED_HOSTS.length && !ALLOWED_HOSTS.some((a) => host === a || host.endsWith("." + a))) throw new Error("host not allowed");
    return u.toString();
  } catch {
    res.status(400).json({ error: "invalid url" });
    return null;
  }
}

const ID_RE = /^[A-Za-z0-9_-]{11}$/;
// Accepte un identifiant YouTube ou un lien youtube.com / youtu.be / shorts / embed.
function videoId(input) {
  const text = typeof input === "string" ? input.trim() : "";
  if (ID_RE.test(text)) return text;
  try {
    const u = new URL(text);
    if (u.protocol !== "https:") return null;
    let id = null;
    if (["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"].includes(u.hostname)) {
      id = u.searchParams.get("v") || (/^\/(?:shorts|embed|live)\/([^/?#]+)/.exec(u.pathname) || [])[1];
    } else if (u.hostname === "youtu.be") {
      id = u.pathname.slice(1).split("/")[0];
    }
    return ID_RE.test(id || "") ? id : null;
  } catch { return null; }
}

// ---------- yt-dlp ----------
// Arguments communs : runtime JS, cookies (copie temporaire : yt-dlp réécrit parfois le fichier), extras.
function prepare(extra = [], defaults = []) {
  const args = ["--no-warnings", "--no-color"];
  if (JS_RUNTIME !== "off") args.push("--js-runtimes", JS_RUNTIME);
  let copy = null;
  if (fs.existsSync(COOKIES_FILE)) {
    copy = path.join(os.tmpdir(), `ytdlp-cookies-${crypto.randomUUID()}.txt`);
    try { fs.copyFileSync(COOKIES_FILE, copy); fs.chmodSync(copy, 0o600); args.push("--cookies", copy); } catch { copy = null; }
  }
  args.push(...defaults, ...EXTRA_ARGS, ...extra);
  return { args, cleanup() { if (copy) { try { fs.unlinkSync(copy); } catch { /* déjà supprimé */ } } } };
}

function explain(stderr, fallback) {
  const text = String(stderr || "");
  if (/Sign in to confirm|not a bot/i.test(text)) {
    return "YouTube bloque l'IP du serveur : ajoute un fichier de cookies (COOKIES_FILE, compte Google jetable).";
  }
  return text.slice(-500) || fallback;
}

function ytdlp(extra, timeout = 30000, defaults = []) {
  const p = prepare(extra, defaults);
  return runFile(BIN, p.args, timeout).finally(p.cleanup);
}

function runFile(bin, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      err ? reject(new Error(explain(stderr, err.message))) : resolve(stdout);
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
// L'extraction (YouTube surtout) coûte ~5 s : on garde le résultat INFO_CACHE_MIN minutes (20 par défaut)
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
  const p = spawn(BIN, prep.args);
  const timer = setTimeout(() => p.kill("SIGKILL"), DOWNLOAD_TIMEOUT_MS);
  let finished = false;
  const done = () => { if (finished) return; finished = true; clearTimeout(timer); prep.cleanup(); activeDownloads--; };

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
    if (!started && !res.headersSent) res.status(500).json({ error: explain(err, `yt-dlp exit ${code}`) });
    else res.end();
  });
  res.on("close", () => p.kill("SIGKILL")); // le client coupe -> on arrête yt-dlp
});

// ---------- /trailer : MP4 téléchargé une fois, gardé en cache disque, servi avec Range ----------
// GET /trailer/<id>.mp4  ou  GET /trailer?url=<lien YouTube ou id>
// MP4 H.264 jusqu'à TRAILER_MAX_HEIGHT, image + son assemblés par ffmpeg (repli : MP4 tout-en-un).
const SIMPLE_FORMAT = `b[ext=mp4][protocol=https][height<=${MAX_HEIGHT}]/b[ext=mp4][protocol=https]`;
const TRAILER_FORMAT = `bv*[height<=${MAX_HEIGHT}][vcodec^=avc1][ext=mp4]+ba[ext=m4a]/${SIMPLE_FORMAT}`;
const TRACK_PROTOCOLS = new Set(["http", "https", "m3u8_native", "http_dash_segments"]);
const TRAILER_OPTIONS = ["--no-playlist", "--merge-output-format", "mp4", "--max-filesize", `${MAX_FILE_MB}M`,
  "--no-mtime", "--force-overwrites", "-q"];
const TRAILER_FRAGMENT_ARGS = ["--concurrent-fragments", String(Math.min(TRAILER_CONNECTIONS, 4))];
const TRAILER_DOWNLOAD_ARGS = [...TRAILER_FRAGMENT_ARGS];
if (TRAILER_CONNECTIONS > 1) {
  TRAILER_DOWNLOAD_ARGS.push("--downloader", "http:aria2c", "--downloader-args",
    `aria2c:-x ${TRAILER_CONNECTIONS} -s ${TRAILER_CONNECTIONS} -k 1M --max-tries=2 --timeout=10`);
}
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

function separatedTracks(info) {
  const tracks = info.requested_formats;
  if (info.is_live || !Array.isArray(tracks) || tracks.length !== 2 || !tracks.every((track) =>
    typeof track?.format_id === "string" && /^[\w-]+$/.test(track.format_id) && TRACK_PROTOCOLS.has(track.protocol))) return null;
  const [video, audio] = tracks;
  return video.ext === "mp4" && video.vcodec?.startsWith("avc1") && video.acodec === "none" &&
    audio.ext === "m4a" && audio.vcodec === "none" && audio.acodec?.startsWith("mp4a") ? tracks : null;
}

async function downloadTrailerFormat(format, output, source, metadata, remainingTime, useParallel = true, saveMetadata = []) {
  const args = [...TRAILER_OPTIONS, "-f", format];
  try {
    await ytdlp([...args, ...saveMetadata, "-o", output, ...source], remainingTime(), useParallel ? TRAILER_DOWNLOAD_ARGS : []);
    return output;
  } catch (e) {
    if (!useParallel || TRAILER_CONNECTIONS === 1 || !/aria2c exited with code \d+/i.test(e.message)) throw e;
    // Repartir d'un fichier neuf pour ne pas reprendre des fragments aria2 avec le téléchargeur natif.
    const nativeOutput = path.join(path.dirname(output), `native-${path.basename(output)}`);
    const retrySource = fs.existsSync(metadata) ? ["--no-clean-info-json", "--load-info-json", metadata] : source;
    await ytdlp([...args, "--no-write-info-json", "--downloader", "http:native", "-o", nativeOutput, ...retrySource],
      remainingTime(), TRAILER_FRAGMENT_ARGS);
    return nativeOutput;
  }
}

async function mergeTrailerTracks(tracks, staging, source, metadata, remainingTime) {
  const [video, audio] = tracks;
  const [image, sound] = await Promise.allSettled([
    downloadTrailerFormat(video.format_id, path.join(staging, "picture.mp4"), source, metadata, remainingTime),
    downloadTrailerFormat(audio.format_id, path.join(staging, "sound.m4a"), source, metadata, remainingTime, false),
  ]);
  if (image.status === "rejected") throw image.reason;
  if (sound.status === "rejected") throw sound.reason;
  const output = path.join(staging, "merged.mp4");
  await runFile("ffmpeg", ["-nostdin", "-v", "error", "-i", image.value, "-i", sound.value,
    "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-movflags", "+faststart", output], remainingTime());
  return output;
}

async function download(id) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  prune();
  const staging = fs.mkdtempSync(path.join(CACHE_DIR, ".trailer-"));
  const target = fileFor(id);
  const metadataBase = path.join(staging, "source");
  const metadata = `${metadataBase}.info.json`;
  const url = `https://www.youtube.com/watch?v=${id}`;
  const deadline = performance.now() + TRAILER_TIMEOUT_MS;
  const remainingTime = () => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error("délai de préparation de la bande-annonce dépassé");
    return remaining;
  };
  let source = ["--", url];
  let output;
  try {
    // Les installations avec des options personnalisées ou des cookies utilisent la commande existante.
    if (TRAILER_CONNECTIONS > 1 && !EXTRA_ARGS.length && !fs.existsSync(COOKIES_FILE)) {
      const raw = await ytdlp([...TRAILER_OPTIONS, "-f", TRAILER_FORMAT, "--skip-download", "--dump-single-json",
        "--no-clean-info-json", ...source], remainingTime());
      let info;
      try { info = JSON.parse(raw); } catch { /* Revenir à la commande standard. */ }
      if (info?.id === id) {
        const tracks = separatedTracks(info);
        // Chaque invocation sélectionne ses pistes dans la liste de formats d'origine.
        delete info.requested_formats;
        delete info.requested_downloads;
        fs.writeFileSync(metadata, JSON.stringify(info), { mode: 0o600 });
        source = ["--no-clean-info-json", "--load-info-json", metadata];
        if (tracks) {
          try {
            output = await mergeTrailerTracks(tracks, staging, source, metadata, remainingTime);
          } catch {
            // Réutiliser l’extraction pour la commande complète si une piste ou la fusion a échoué.
          }
        }
      }
    }
    if (!output) {
      const saveMetadata = TRAILER_CONNECTIONS > 1 && !fs.existsSync(metadata)
        ? ["--write-info-json", "-o", `infojson:${metadataBase}`] : [];
      output = await downloadTrailerFormat(TRAILER_FORMAT, path.join(staging, "video.mp4"), source,
        metadata, remainingTime, true, saveMetadata);
    }
    if (!isMp4(output)) throw new Error("fichier téléchargé illisible (format non MP4)");
    if (fs.statSync(output).size > MAX_FILE_MB * 1024 * 1024) throw new Error("fichier téléchargé trop volumineux");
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
  if (!id) return res.status(400).json({ error: "identifiant ou lien YouTube invalide" });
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

app.get("/trailer/:id.mp4", (req, res) => sendTrailer(ID_RE.test(req.params.id) ? req.params.id : null, res));
app.get("/trailer", (req, res) => sendTrailer(videoId(req.query.url || req.query.id), res));

app.post("/trailer/:id/preload", async (req, res) => {
  const { id } = req.params;
  res.set("Cache-Control", "no-store");
  if (!ID_RE.test(id)) return res.sendStatus(400);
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

// ---------- Cookies YouTube (compte Google jetable) ----------
function normalizeCookies(text) {
  const kept = [];
  let hasAuth = false;
  for (const raw of String(text || "").replace(/\r/g, "").split("\n")) {
    const line = raw.replace(/^\s+/, "");
    if (!line || (line.startsWith("#") && !line.startsWith("#HttpOnly_"))) continue;
    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const domain = parts[0].replace(/^#HttpOnly_/, "").toLowerCase();
    if (!/(^|\.)(youtube\.com|google\.com|youtube-nocookie\.com)$/.test(domain)) continue; // rien d'autre n'est conservé
    if (/^(__Secure-)?(1|3)PSID$|^SAPISID$|^LOGIN_INFO$/.test(parts[5])) hasAuth = true;
    kept.push(parts.slice(0, 7).join("\t"));
  }
  return { content: kept.length ? `# Netscape HTTP Cookie File\n${kept.join("\n")}\n` : "", count: kept.length, hasAuth };
}
const cookies = {
  save(text) {
    const parsed = normalizeCookies(text);
    if (!parsed.count) throw new Error("Aucun cookie YouTube/Google valide (format Netscape « cookies.txt » attendu).");
    fs.mkdirSync(path.dirname(COOKIES_FILE), { recursive: true });
    fs.writeFileSync(COOKIES_FILE, parsed.content, { mode: 0o600 });
    failed.clear();
  },
  remove() { try { fs.unlinkSync(COOKIES_FILE); } catch { /* déjà absent */ } failed.clear(); },
  status() {
    try {
      const parsed = normalizeCookies(fs.readFileSync(COOKIES_FILE, "utf8"));
      return { present: true, count: parsed.count, hasAuth: parsed.hasAuth, updatedAt: fs.statSync(COOKIES_FILE).mtime.toISOString() };
    } catch { return { present: false, count: 0, hasAuth: false }; }
  },
};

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
    getFile, videoId, listCache, removeFromCache, clearCache, cookies, ytdlpVersion,
    status: () => ({
      activeDownloads: activeDownloads + activeTrailers, waiting: trailerQueue.length,
      maxHeight: MAX_HEIGHT, cacheTtlHours: FILE_TTL_MS / 3600000,
      cache: cacheStats(), cookies: cookies.status(),
    }),
  });
}

const server = app.listen(process.env.PORT || 3000, () => console.log("yt-dlp API ready"));
for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => server.close(() => process.exit(0)));
