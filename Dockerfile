FROM node:24-bookworm-slim AS base
WORKDIR /app

FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts/build.mjs ./scripts/build.mjs
RUN npm run build

FROM build AS migration
ENV NODE_ENV=production XDG_CACHE_HOME=/tmp/centerify-cache XDG_DATA_HOME=/tmp/centerify
COPY prisma.config.ts ./
COPY migrations ./migrations
USER node
CMD ["node", "node_modules/prisma/dist/prisma.js", "db", "migrate"]

FROM base AS production-dependencies
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

FROM base AS app
ENV NODE_ENV=production LOG_FORMAT=json XDG_DATA_HOME=/tmp/centerify
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node centerify.config.json centerify.config.schema.json ./
COPY --chown=node:node scripts/healthcheck.mjs ./scripts/healthcheck.mjs
USER node
STOPSIGNAL SIGTERM
CMD ["node", "--enable-source-maps", "dist/src/index.js"]

FROM app AS runtime
