const express = require("express");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");

const app = express();
const TOKEN = process.env.API_TOKEN;

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

app.use((req, res, next) => {
  if (!TOKEN || !safeEqual(req.query.token, TOKEN)) return res.status(401).json({ error: "unauthorized" });
  next();
});

// Valide l'URL (http/https uniquement) pour éviter l'injection d'options yt-dlp
function getUrl(req, res) {
  try {
    const u = new URL(String(req.query.url || ""));
    if (!["http:", "https:"].includes(u.protocol)) throw new Error("bad protocol");
    return u.toString();
  } catch {
    res.status(400).json({ error: "invalid url" });
    return null;
  }
}

function ytdlp(args) {
  return new Promise((resolve, reject) => {
    execFile("yt-dlp", args, { timeout: 30000, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr || err.message)) : resolve(stdout)
    );
  });
}

// /info?url=...&token=...  -> métadonnées JSON
app.get("/info", async (req, res) => {
  const url = getUrl(req, res); if (!url) return;
  try {
    res.json(JSON.parse(await ytdlp(["-J", "--no-playlist", "--", url])));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// /stream?url=...&token=...  -> URL directe du flux
app.get("/stream", async (req, res) => {
  const url = getUrl(req, res); if (!url) return;
  try {
    const out = await ytdlp(["-g", "-f", "bv*+ba/b", "--no-playlist", "--", url]);
    res.json({ urls: out.trim().split("\n") });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// /download?url=...&token=...&quality=1080&filename=ma_vod
// Télécharge la VOD et la renvoie en streaming (pas de stockage sur le serveur).
// Sortie en MPEG-TS (streamable via pipe, lisible par VLC/ffmpeg ; remux en mp4 possible ensuite).
app.get("/download", (req, res) => {
  const url = getUrl(req, res); if (!url) return;

  const q = parseInt(req.query.quality, 10);
  const fmt = q > 0 ? `b[height<=${q}]/b` : "b";
  const name = String(req.query.filename || "vod").replace(/[^\w.-]+/g, "_").slice(0, 100);

  const p = spawn("yt-dlp", [
    "-f", fmt, "--no-playlist", "--hls-use-mpegts",
    "--concurrent-fragments", "4", "-q", "--no-warnings", "-o", "-", "--", url,
  ]);

  let started = false;
  let err = "";
  p.stderr.on("data", (d) => { err += d; });
  p.stdout.once("data", () => {
    started = true;
    res.setHeader("Content-Type", "video/mp2t");
    res.setHeader("Content-Disposition", `attachment; filename="${name}.ts"`);
  });
  p.stdout.pipe(res);
  p.on("error", (e) => {
    if (!res.headersSent) res.status(500).json({ error: `yt-dlp: ${e.message}` });
    else res.end();
  });
  p.on("close", (code) => {
    if (res.writableEnded) return;
    if (!started && !res.headersSent) res.status(500).json({ error: err.slice(-500) || `yt-dlp exit ${code}` });
    else res.end();
  });
  res.on("close", () => p.kill("SIGKILL")); // le client coupe -> on arrête yt-dlp
});

app.listen(process.env.PORT || 3000, () => console.log("yt-dlp API ready"));
