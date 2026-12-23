FROM rust:1.94-slim-bookworm AS audio
WORKDIR /app
RUN rustup target add wasm32-unknown-unknown
COPY src-tauri/src/intro.rs ./src-tauri/src/
COPY server/audio.rs ./server/
RUN rustc --edition=2021 --crate-type=cdylib --target wasm32-unknown-unknown -C opt-level=3 -C strip=symbols -C panic=abort server/audio.rs -o audio.wasm

FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/*
COPY scripts/bundle-trailers.mjs ./scripts/
RUN node scripts/bundle-trailers.mjs --server
COPY package.json package-lock.json ./
RUN npm ci
COPY src ./src
COPY public ./public
COPY index.html remote.html postcss.config.js tailwind.config.js tsconfig.json vite.config.ts ./
RUN npm run build
# Bundle the shared host and library code so the standalone archive
# also works on Node 22.13 without experimental TypeScript support.
COPY server/*.mjs ./server/
RUN node_modules/.bin/rolldown server/server.mjs --platform node --format esm --no-codeSplitting -o standalone/server.mjs

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core ca-certificates && rm -rf /var/lib/apt/lists/* && mkdir /data && chown node:node /data
WORKDIR /app
COPY --from=build /app/src-tauri/bin/trailer-runtime /opt/trailers
COPY --from=build /app/src-tauri/bin/licenses /opt/trailers/licenses
ENV PATH="/opt/trailers:${PATH}"
COPY --from=build /app/dist ./dist
COPY --from=build /app/standalone/server.mjs /app/server/audio-worker.mjs ./server/
COPY --from=audio /app/audio.wasm ./server/
ENV TF_HOST=0.0.0.0
USER node
VOLUME /data
EXPOSE 8732/tcp 8733/udp
CMD ["node","server/server.mjs"]
