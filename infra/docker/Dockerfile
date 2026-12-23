# syntax=docker/dockerfile:1
# NOT tested: the build machine has no Docker. Owner: ATLAS.
# One build for all three services; compose picks the command. Internal packages are consumed
# as TypeScript source (Node type stripping), so the runtime keeps the whole workspace.
FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g pnpm@12.25.1
COPY . .
# strict-dep-builds off: platform packages of dev-only tools (embedded-postgres) are not on the
# allow list for Linux and are not used in the container.
RUN pnpm install --frozen-lockfile --config.strict-dep-builds=false
RUN pnpm db:generate
ARG NEXT_PUBLIC_API_URL=http://localhost:4000
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
# Where the API says its download and media links are, when that differs: the web app's
# Content-Security-Policy is fixed at build time and must allow it.
ARG API_PUBLIC_URL
ENV NODE_ENV=production
RUN pnpm --filter @muxai/api run build && pnpm --filter @muxai/web run build

FROM build AS runtime
RUN mkdir -p /app/storage /app/.local && chown -R node:node /app/storage /app/.local /app/apps/web/.next
USER node
