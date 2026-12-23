# syntax=docker/dockerfile:1

# Two images from one file. `runtime`, the last stage and so the default target, is the server
# with the dashboard. `runtime-headless` is the same server without it: `/graphql`, `/mcp`, the
# webhooks and the discovery documents, and a 404 for every other path, because `server/index.ts`
# mounts the client only when `dist/` exists. Build it with `docker build --target runtime-headless .`.

# Debian slim rather than alpine: the build runs vite and tsc, and musl has a
# habit of surprising one dependency in ten. The image is bigger; the build is
# boring, which is worth more.
FROM node:26-slim AS deps

WORKDIR /app

# Manifests first so a source-only change reuses the install layer.
COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# Both images are typechecked; only the full one is bundled. `typecheck` runs codegen first,
# which writes the typed documents vite needs too, so the bundle below builds on this stage
# rather than repeating it. Together the two are `npm run build`.
FROM deps AS typecheck
RUN npm run typecheck

# dist/, which the server hands to anything that isn't /graphql, /mcp or a webhook.
FROM typecheck AS builder
RUN npx vite build

FROM node:26-slim AS runtime-headless
LABEL org.opencontainers.image.source=https://github.com/cubicecho/task_server

WORKDIR /app

ENV NODE_ENV=production

# Production dependencies only. tsx stays a devDependency and is not here:
# Node runs the server's TypeScript directly by stripping the types (26 does
# this without a flag), and nothing under server/ uses syntax that survives
# erasure. If that ever changes — an enum, a parameter property — the fix is to
# move tsx into dependencies and make the CMD `npx tsx server/index.ts`.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server server
# The rules both halves of the app agree on — step kinds, context modes, nesting
# limits. server/ imports them at runtime, so they ship with it rather than being
# baked into the bundle alone.
COPY shared shared
# The generated migrations, which the server applies on boot. Without them a fresh
# container comes up against an empty database and every query fails.
COPY drizzle drizzle
# The SDL, for a client that would rather read the schema than introspect it. BuildKit runs
# only the stages a target reaches, so this `--from=typecheck` is what makes a headless build
# typecheck.
COPY --from=typecheck /app/schema.graphql schema.graphql

# The embedded postgres, and anything else the server writes, lives on the
# volume rather than in the image's writable layer, which a `docker run` throws
# away. With DATABASE_URL set there is nothing here worth keeping.
ENV TASK_SERVER_DATA_DIR=/data
RUN mkdir -p /data
VOLUME /data

EXPOSE 8787

# A GraphQL query, not a TCP probe: it round-trips to the database, so a
# postgres the process can no longer reach counts as unhealthy. Uses node,
# already here, rather than adding curl to a slim base.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/graphql',{method:'POST',headers:{'content-type':'application/json'},body:'{\"query\":\"{tasks{id}}\"}'}).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

CMD ["node", "server/index.ts"]

# The server with the dashboard: the headless image plus the bundle. Last, so a plain
# `docker build .` still builds this one.
FROM runtime-headless AS runtime
COPY --from=builder /app/dist dist
