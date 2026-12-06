# syntax=docker/dockerfile:1

# One image for every role; the command picks it (the working directory is apps/api):
#   docker run issue-triage                          # API + review UI (the default)
#   docker run issue-triage node dist/worker.js      # triage worker only
#   docker run issue-triage node dist/db/migrate.js  # apply migrations, then exit
# See "Run in a container" in the README.

# The Node release line .nvmrc names; CI checks that the two agree.
ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-slim AS build
WORKDIR /src
# The manifests first, so the install is cached until a dependency changes.
COPY package.json package-lock.json .npmrc ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/api apps/api
COPY apps/web apps/web
RUN npm run build -w @issue-triage/shared -w @issue-triage/api -w @issue-triage/web

# The API's production dependencies only: no dev tools, and none of the web app's (it is bundled).
# No dependency has an install script that the app needs.
FROM node:${NODE_VERSION}-slim AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund -w @issue-triage/api

FROM node:${NODE_VERSION}-slim

ARG VERSION=dev
ARG REVISION=
LABEL org.opencontainers.image.title="issue-triage" \
      org.opencontainers.image.description="AI-assisted GitHub issue triage with human review" \
      org.opencontainers.image.source="https://github.com/nicogranuja/issue-triage" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

WORKDIR /app
COPY --from=deps /app/package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /src/packages/shared/package.json packages/shared/
COPY --from=build /src/packages/shared/dist packages/shared/dist
COPY --from=build /src/apps/api/package.json apps/api/
COPY --from=build /src/apps/api/dist apps/api/dist
COPY --from=build /src/apps/api/drizzle apps/api/drizzle
COPY --from=build /src/apps/web/dist apps/web/dist

# Production settings: GitHub sign-in is required, and the fake model and demo data are refused.
# Listen on every interface inside the container; publish the port on the host as needed.
# No secrets here: they come from the environment at run time.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    WEB_DIST_DIR=/app/apps/web/dist

# The node image's unprivileged user, by number, so Kubernetes' runAsNonRoot can check it.
# It owns nothing in /app, so the code can't be changed at run time.
USER 1000:1000
WORKDIR /app/apps/api
EXPOSE 3000

# node runs as PID 1 and handles SIGTERM itself: the worker puts its jobs back, then the server
# closes. Not through npm, which doesn't pass signals on.
STOPSIGNAL SIGTERM
CMD ["node", "dist/index.js"]
