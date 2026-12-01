# syntax=docker/dockerfile:1
# ONE Dockerfile for every service (docker-compose.yml passes SERVICE_NAME).
# Only the LAST stage may use SERVICE_NAME: an ARG is part of the cache key of every RUN after it,
# so using it earlier repeats the install and build once per service, all in parallel.
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV HUSKY=0
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate

# ── 1. Dependencies: reused until a package.json or the lockfile changes ──
FROM base AS deps
WORKDIR /app

# Native compilation dependencies for argon2, sharp, and prisma
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    openssl \
    git \
    && rm -rf /var/lib/apt/lists/*

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY --parents packages/*/package.json packages/tooling/*/package.json services/*/package.json ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile

# ── 2. Build every service once, two at a time ──
FROM deps AS build
COPY turbo.json tsconfig.json ./
COPY packages/ ./packages/
COPY services/ ./services/
RUN pnpm db:generate
RUN pnpm --filter "./services/*" --filter "!@farmx/service-template" \
    --workspace-concurrency=2 run build

# ── 3. Runtime layers, identical for every image (stored on disk once) ──
FROM base AS runtime
ENV NODE_ENV=production
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    openssl \
    && rm -rf /var/lib/apt/lists/*

# packages/ and the full node_modules stay: db-migrate runs the Prisma CLI from this image
COPY --from=build /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages

# ── 4. One image per service ──
FROM runtime AS runner
ARG SERVICE_NAME=api-gateway
ENV SERVICE_NAME=${SERVICE_NAME}
COPY --from=build /app/services/${SERVICE_NAME} ./services/${SERVICE_NAME}

WORKDIR /app/services/${SERVICE_NAME}

EXPOSE 3000

CMD ["node", "dist/server.js"]
