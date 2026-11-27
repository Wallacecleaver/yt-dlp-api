const express = require("express");
const { execFile } = require("child_process");

const app = express();
const TOKEN = process.env.API_TOKEN;

app.use((req, res, next) => {
  if (!TOKEN || req.query.token !== TOKEN) return res.status(401).json({ error: "unauthorized" });
  next();
});

function ytdlp(args) {
  return new Promise((resolve, reject) => {
    execFile("yt-dlp", args, { timeout: 30000, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr || err.message)) : resolve(stdout)
    );
  });
}

// /info?url=...&token=...  -> métadonnées JSON
app.get("/info", async (req, res) => {
  try {
    res.json(JSON.parse(await ytdlp(["-J", "--no-playlist", req.query.url])));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// /stream?url=...&token=...  -> URL directe du flux
app.get("/stream", async (req, res) => {
  try {
    const out = await ytdlp(["-g", "-f", "bv*+ba/b", "--no-playlist", req.query.url]);
    res.json({ urls: out.trim().split("\n") });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(process.env.PORT || 3000, () => console.log("yt-dlp API ready"));
