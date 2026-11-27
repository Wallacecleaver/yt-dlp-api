# yt-dlp-api

Mini API HTTP autour de yt-dlp, à déployer avec WDook (Dockerfile, port 3000).

## Authentification

Variable requise : `API_TOKEN`. Envoie-le dans l'en-tête `Authorization: Bearer <token>` (ou `x-api-token`).
`?token=...` reste accepté pour compatibilité, mais finit dans les logs du reverse proxy : à éviter.
`GET /health` ne demande pas de token (healthcheck Docker).

## Endpoints

| Route | Rôle |
| --- | --- |
| `GET /info?url=` | métadonnées JSON |
| `GET /stream?url=` | URL directe du flux. Liée à l'IP du serveur : **illisible depuis une autre machine** |
| `GET /download?url=&quality=1080&filename=nom` | VOD en streaming MPEG-TS, sans stockage (`quality` et `filename` optionnels) |
| `GET /trailer/<id>.mp4` ou `GET /trailer?url=` | MP4 H.264 téléchargé **une seule fois**, gardé en cache sur le disque et servi avec support de `Range` (pour retransmettre à un autre projet) |
| `GET /cache` · `DELETE /cache` | taille du cache · vidage |

Exemple pour l'autre projet : `curl -H "Authorization: Bearer $TOKEN" https://ton-domaine/trailer/dQw4w9WgXcQ.mp4 -o trailer.mp4`

## Variables d'environnement

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `API_TOKEN` | — | obligatoire |
| `ALLOWED_HOSTS` | vide | domaines autorisés, séparés par des virgules (ex. `youtube.com,youtu.be,twitch.tv`). Vide = tout domaine public. Les adresses locales/privées sont toujours refusées |
| `DATA_DIR` | `/data` | cache et cookies : monte un volume dessus pour garder le cache entre deux déploiements |
| `COOKIES_FILE` | `$DATA_DIR/cookies.txt` | cookies Netscape d'un compte Google **jetable** si YouTube bloque l'IP du VPS |
| `YTDLP_JS_RUNTIME` | `node` | runtime JS pour YouTube (`off` pour désactiver) |
| `YTDLP_EXTRA_ARGS` | vide | arguments yt-dlp supplémentaires |
| `TRAILER_MAX_HEIGHT` | `1080` | hauteur max des trailers |
| `CACHE_TTL_HOURS` · `CACHE_MAX_MB` · `MAX_FILE_MB` | `24` · `2000` · `300` | durée de vie, taille max du cache, taille max d'un fichier |
| `MAX_CONCURRENT_DOWNLOADS` · `MAX_QUEUE` | `2` · `5` | `/download` en parallèle · trailers en attente |
| `DOWNLOAD_TIMEOUT_SEC` · `TRAILER_TIMEOUT_SEC` | `7200` · `180` | délais maximum |

## Maintenance

yt-dlp est installé en « latest » au build : reconstruis l'image régulièrement, YouTube casse souvent les anciennes versions.
