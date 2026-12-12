# The audiobook maker for Google Cloud Run (cloud/hub.ts): Node 24 (runs the TypeScript as is) and ffmpeg.
# Built from the repo root by cloud/deploy.ps1. Nothing secret is in it: keys come from Secret Manager.
FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY cloud/package.json cloud/package-lock.json cloud/
RUN cd cloud && npm ci --omit=dev
COPY cloud/hub.ts cloud/
COPY desktop/speakers.ts desktop/
COPY src/direction.ts src/
ENV NODE_ENV=production DATA=/data SCRATCH=/tmp/book-work
ENTRYPOINT ["node"]
CMD ["cloud/hub.ts", "serve"]
