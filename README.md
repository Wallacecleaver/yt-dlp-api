# yt-dlp-api

Mini API HTTP autour de yt-dlp, à déployer avec WDook (Dockerfile, port 3000).

## Dashboard

Interface web simple sur `/dashboard` (`/` y redirige) : préparer un trailer et le lire, voir et vider le cache, état de yt-dlp, dépôt des cookies YouTube.

- Activé uniquement si `DASHBOARD_PASSWORD` est défini (8 caractères minimum), dans les variables d'environnement WDook ou dans un fichier `.env` (voir `.env.example`).
- Connexion par mot de passe, session de 12 h (cookie `HttpOnly`, `SameSite=Strict`), blocage 15 min après 5 échecs.
- Derrière un reverse proxy HTTPS, ajoute `TRUST_PROXY=1` pour que le cookie soit `Secure` et que l'IP réelle soit vue.
- Le dashboard n'utilise pas `API_TOKEN` : l'API garde son token, le dashboard son mot de passe.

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
| `POST /trailer/<id>/preload` | Prépare un fichier en arrière-plan pour un autre service. `204` si le fichier est prêt et `202` si une préparation est déjà en cours. `429` si aucun créneau n’est disponible pour le préchargement. |
| `GET /cache` · `DELETE /cache` | taille du cache · vidage |

Exemple pour l'autre projet : `curl -H "Authorization: Bearer $TOKEN" https://ton-domaine/trailer/dQw4w9WgXcQ.mp4 -o trailer.mp4`

L’en-tête `Server-Timing` des réponses MP4 indique le temps de préparation du fichier côté API en millisecondes, hors transfert vers le client.

## Variables d'environnement

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `API_TOKEN` | — | obligatoire |
| `DASHBOARD_PASSWORD` | vide | mot de passe du dashboard (8 car. min). Vide = dashboard désactivé |
| `TRUST_PROXY` | vide | `1` derrière un unique reverse proxy de confiance |
| `ALLOWED_HOSTS` | vide | domaines autorisés, séparés par des virgules (ex. `youtube.com,youtu.be,twitch.tv`). Vide = tout domaine public. Les adresses locales/privées sont toujours refusées |
| `DATA_DIR` | `/data` | cache et cookies : monte un volume dessus pour garder le cache entre deux déploiements |
| `COOKIES_FILE` | `$DATA_DIR/cookies.txt` | cookies Netscape d'un compte Google **jetable** si YouTube bloque l'IP du VPS |
| `YTDLP_JS_RUNTIME` | `node` | runtime JS pour YouTube (`off` pour désactiver) |
| `YTDLP_EXTRA_ARGS` | vide | arguments yt-dlp supplémentaires |
| `TRAILER_MAX_HEIGHT` | `1080` | hauteur max des trailers |
| `TRAILER_CONCURRENCY` | `2` | nombre de bandes-annonces distinctes préparées en parallèle (1 à 4) |
| `TRAILER_CONNECTIONS` | `8` | connexions par téléchargement HTTPS avec aria2 (1 à 8). Le téléchargement DASH/HLS se limite à 4 fragments en parallèle. Les pistes MP4 H.264 et AAC compatibles peuvent être téléchargées simultanément et assemblées sans réencodage. Avec `1`, l’API utilise le téléchargement natif de yt-dlp. |
| `CACHE_TTL_HOURS` · `CACHE_MAX_MB` · `MAX_FILE_MB` | `168` · `2000` · `300` | durée de conservation après la dernière lecture, seuil de nettoyage du cache, taille max d'un fichier |
| `MAX_CONCURRENT_DOWNLOADS` · `MAX_QUEUE` | `2` · `5` | `/download` en parallèle · trailers en attente |
| `DOWNLOAD_TIMEOUT_SEC` · `TRAILER_TIMEOUT_SEC` | `7200` · `180` | délais maximum |

## Déploiement VPN avec Gluetun

Sur un hôte Linux avec Docker Engine 25 ou plus récent et Docker Compose 2.30 ou plus récent, `docker-compose.vpn.yml` fait passer les connexions sortantes de l’API, y compris celles de yt-dlp, par Gluetun. Le conteneur Gluetun utilise `NET_ADMIN` et `/dev/net/tun`. Le reverse proxy de l’hôte peut joindre l’API à `127.0.0.1:4006`. Règle `HOST_PORT` dans `.env` pour reprendre un autre port.

1. Prépare `.env` à partir de `.env.example` et renseigne `API_TOKEN`. Si tu migres une instance en service, reprends ses identifiants et réglages.
2. Crée `.env.vpn/` avec `umask 077`, puis place ton profil OpenVPN dans `.env.vpn/tunnel.ovpn`. La ligne `remote` doit utiliser une adresse IP. [Profils OpenVPN avec Gluetun](https://github.com/qdm12/gluetun-wiki/blob/main/setup/openvpn-configuration-file.md)
3. Dans `.env.vpn/credentials.env`, indique `OPENVPN_USER` et `OPENVPN_PASSWORD` sous la forme `NOM=valeur`, sans guillemets. Pour une sortie française avec VPNBook, récupère les identifiants affichés sur la page du profil. Le fournisseur renouvelle régulièrement son mot de passe. [VPNBook](https://www.vpnbook.com/freevpn/openvpn)

Pour une installation existante, veille à rattacher son volume `/data` avant la bascule. Il contient le cache et les éventuels cookies. Avec un gestionnaire de déploiement par Dockerfile, arrête les redéploiements de cette instance avant de libérer son port pour la pile Compose.

```sh
docker compose -f docker-compose.vpn.yml config --quiet &&
docker compose -f docker-compose.vpn.yml up -d --build --wait --wait-timeout 180

curl -fsS http://127.0.0.1:4006/health
docker compose -f docker-compose.vpn.yml exec -T api \
  curl -fsS --max-time 15 https://ipinfo.io/country
```

Pour actualiser l’API après un push, récupère la révision voulue et relance `docker compose -f docker-compose.vpn.yml up -d --build --wait`. Après un changement des identifiants ou du profil VPN, applique-le en recréant les deux conteneurs.

```sh
docker compose -f docker-compose.vpn.yml up -d --force-recreate --wait gluetun api
```

## Maintenance

yt-dlp est installé en « latest » au build : reconstruis l'image régulièrement, YouTube casse souvent les anciennes versions.
