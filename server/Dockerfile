FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY src ./src
COPY public ./public
COPY index.html remote.html postcss.config.js tailwind.config.js tsconfig.json vite.config.ts ./
RUN npm run build

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/* && mkdir /data && chown node:node /data
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY server/server.mjs ./server/
COPY src/lib/library.ts ./src/lib/
ENV TF_HOST=0.0.0.0
USER node
VOLUME /data
EXPOSE 8732
CMD ["node","server/server.mjs"]
