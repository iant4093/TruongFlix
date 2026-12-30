# Compile on the runtime distribution so both the container and extracted binary
# use Debian 12's glibc and OpenSSL 3 on x86_64 and aarch64.
FROM rust:1.94-slim-bookworm AS server
WORKDIR /build
RUN apt-get update && apt-get install -y --no-install-recommends libssl-dev pkg-config && rm -rf /var/lib/apt/lists/*
COPY server/Cargo.toml server/Cargo.lock ./
COPY server/src ./src
ARG TF_SERVER_VERSION
RUN cargo build --locked --release --bin truongflix-server

FROM node:22-bookworm-slim AS web
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates unzip && rm -rf /var/lib/apt/lists/*
COPY scripts/bundle-trailers.mjs scripts/download-tool.mjs scripts/media-versions.json ./scripts/
RUN node scripts/bundle-trailers.mjs --server
COPY package.json package-lock.json ./
RUN npm ci
COPY src ./src
COPY public ./public
COPY index.html remote.html postcss.config.js tailwind.config.js tsconfig.json vite.config.ts ./
RUN TF_SERVER_ONLY=1 npm run build

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg fonts-dejavu-core libssl3 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 truongflix \
    && useradd --uid 1000 --gid 1000 --home-dir /data --no-create-home --shell /usr/sbin/nologin truongflix \
    && install -d -m 0750 -o truongflix -g truongflix /data
WORKDIR /app
COPY --from=web /app/src-tauri/bin/trailer-runtime ./trailers
COPY --from=web /app/src-tauri/bin/licenses ./licenses
COPY --from=web /app/dist ./dist
COPY --from=server /build/target/release/truongflix-server ./
ENV PATH="/app/trailers:${PATH}" HOME=/data TF_HOST=0.0.0.0 DENO_NO_UPDATE_CHECK=1
USER truongflix
VOLUME /data
EXPOSE 8732/tcp 8733/udp
CMD ["./truongflix-server"]
