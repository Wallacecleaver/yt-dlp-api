# yt-dlp-api

Mini API HTTP autour de yt-dlp, à déployer avec WDook.

- Variable requise : `API_TOKEN`
- Port : 3000
- `GET /info?url=...&token=...` : métadonnées JSON
- `GET /stream?url=...&token=...` : URL directe du flux
- `GET /download?url=...&token=...&quality=1080&filename=nom` : télécharge la VOD (stream MPEG-TS, `quality` et `filename` optionnels)
