# Build the web app, then run the server (which also serves the web app). Build from this folder:
#   docker build -t clipvault .
FROM node:22-slim AS web
WORKDIR /web
COPY web/package.json ./
RUN npm install
COPY web/ ./
RUN npm run build

FROM node:22-slim
ENV NODE_ENV=production PORT=8787 DB_PATH=/data/clipvault.db STATIC_DIR=/app/web-dist TRUST_PROXY=true
WORKDIR /app
COPY server/package.json ./
RUN npm install --omit=dev
COPY server/src ./src
COPY server/scripts ./scripts
COPY server/tsconfig.json ./
COPY --from=web /web/dist ./web-dist
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 8787
USER node
CMD ["npx", "tsx", "src/server.ts"]
