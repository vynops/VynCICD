# syntax=docker/dockerfile:1
# VynCICD application image: Next.js production server (`next start`) on port 3050.
# Build:  docker build -t vyncicd:<version> .
# Data (JSON stores, audit log, encrypted vault) lives in /app/data — mount a volume there.

ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM ${NODE_IMAGE} AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM ${NODE_IMAGE} AS runtime
ARG KUBECTL_VERSION=v1.31.4
ARG TARGETARCH=amd64
# kubectl is needed for cluster connection checks; tar for ops/backup.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl tar \
 && curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl" \
 && echo "$(curl -fsSL "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl.sha256")  /usr/local/bin/kubectl" | sha256sum -c - \
 && chmod 0755 /usr/local/bin/kubectl \
 && apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3050 \
    HOSTNAME=0.0.0.0
COPY --from=build --chown=root:root /app/package.json /app/package-lock.json /app/next.config.ts ./
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/public ./public
COPY --from=build --chown=root:root /app/ops ./ops
COPY --from=build --chown=root:root /app/src ./src
COPY --from=build --chown=node:node /app/.next ./.next
# Writable state only: data volume and the Next.js cache. Application code stays root-owned (read-only for the app).
RUN mkdir -p /app/data /app/.next/cache && chown -R node:node /app/data /app/.next/cache

USER node
VOLUME ["/app/data"]
EXPOSE 3050
CMD ["node_modules/.bin/next", "start", "-p", "3050"]
