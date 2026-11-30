# SignuDoc for AWS ECS (Fargate). Build for x86:
#   docker build --platform linux/amd64 -t signudoc .
# Runtime needs DATABASE_URL, APP_URL and BETTER_AUTH_SECRET. The container
# applies new migrations, then serves on $PORT (3000 by default).

FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npx next build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    STORAGE_LOCAL_DIR=/app/.data/storage
COPY --from=build --chown=node:node /app /app
RUN mkdir -p /app/.data/storage && chown -R node:node /app/.data
USER node
EXPOSE 3000
CMD ["sh", "-c", "node db/migrate.mjs && exec npx next start -H 0.0.0.0 -p ${PORT}"]
