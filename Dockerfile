# slicer-dispatch — the slicer dispatcher in front of the OrcaSlicer workers (see README.md).
#
# Run by tsx straight from src/ like fakefleet: no build step, no dist/. Built from its own context
# (./slicer-dispatch). Dependencies are made in their own stage from the lockfile alone, so a
# source-only commit reuses (and does not re-push) the node_modules layer; CI builds that stage
# first under its own cache tag (house:container-images).
#
# Node is pinned to 22.17: the job store uses node:sqlite, unflagged since 22.13 (22.5-22.12 need
# --experimental-sqlite), and 22.17 is the version the test suite runs on.
FROM node:22.17-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22.17-slim
WORKDIR /app
ENV NODE_ENV=production
# node:sqlite still prints an ExperimentalWarning on 22.x; it says nothing about our data.
ENV NODE_OPTIONS=--disable-warning=ExperimentalWarning
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
# Internal only (webgateway): callers use http://orca-slicer:3000, never Traefik.
EXPOSE 3000
CMD ["node_modules/.bin/tsx", "src/index.ts"]
