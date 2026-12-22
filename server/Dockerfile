FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY src ./src
COPY public ./public
COPY index.html remote.html postcss.config.js tailwind.config.js tsconfig.json vite.config.ts ./
RUN npm run build
# Ship the shared collection rules as JavaScript so the standalone archive
# also works on Node 22.13 without experimental TypeScript support.
COPY server/server.mjs ./server/
RUN node_modules/.bin/rolldown server/server.mjs --platform node --format esm --no-codeSplitting -o standalone/server.mjs

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/* && mkdir /data && chown node:node /data
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY --from=build /app/standalone/server.mjs ./server/
ENV TF_HOST=0.0.0.0
USER node
VOLUME /data
EXPOSE 8732
CMD ["node","server/server.mjs"]
