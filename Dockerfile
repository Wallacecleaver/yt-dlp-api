FROM node:24-bookworm-slim

# yt-dlp (script autonome + Python) et ffmpeg pour assembler image + son en MP4.
# yt-dlp est installé en "latest" : reconstruis l'image régulièrement, YouTube casse souvent les anciennes versions.
RUN apt-get update && apt-get install -y --no-install-recommends python3 ffmpeg aria2 curl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSL -o /usr/local/bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
  && chmod 755 /usr/local/bin/yt-dlp && chown node:node /usr/local/bin/yt-dlp
RUN install -d -o node -g node -m 0700 /data

WORKDIR /app
COPY --chmod=0644 package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --no-update-notifier
COPY --chown=node:node server.js dashboard.js ./
COPY --chown=node:node views ./views
COPY --chown=node:node public ./public

ENV NODE_ENV=production PORT=3000 DATA_DIR=/data
VOLUME ["/data"]

USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "server.js"]
