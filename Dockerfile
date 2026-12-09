# slicer-balancer — the load balancer in front of the OrcaSlicer workers (see README.md).
#
# src/ is bundled by esbuild into dist/index.js, which node runs. Dependencies are made in stages of
# their own from the lockfile alone, so a source-only commit reuses (and does not re-push) the
# node_modules layer; CI builds those stages first under cache tags (house:container-images).
#
# Node is pinned to 22.17: the job store uses node:sqlite, unflagged since 22.13 (22.5-22.12 need
# --experimental-sqlite), and 22.17 is the version the test suite runs on.
FROM node:22.17-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:22.17-slim AS build-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm cache clean --force

FROM build-deps AS build
COPY src ./src
RUN npm run build

FROM node:22.17-slim
# The health check's probe: a static BusyBox wget, so a check doesn't start a Node runtime.
COPY --from=busybox:1.37.0-musl@sha256:f6a95d611e0a8780fabdb2aec43e31275b2720dfefa3e41b16835bfc42454478 /bin/busybox /usr/local/bin/busybox
WORKDIR /app
ENV NODE_ENV=production
ENV DATA_DIR=/data
# node:sqlite still prints an ExperimentalWarning on 22.x; it says nothing about our data.
ENV NODE_OPTIONS=--disable-warning=ExperimentalWarning
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./
COPY page ./page
COPY --from=build /app/dist ./dist
# Callers and the status page; keep it on a private network (README, "The status page").
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/usr/local/bin/busybox", "wget", "-q", "-T", "4", "-O", "/dev/null", "http://127.0.0.1:3000/health"]
LABEL org.opencontainers.image.source="https://github.com/antialias/slicer-balancer" \
      org.opencontainers.image.description="A load balancer for OrcaSlicer slicing servers" \
      org.opencontainers.image.licenses="MIT"
CMD ["node", "dist/index.js"]
