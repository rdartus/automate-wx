ARG RUNTIME_IMAGE=ghcr.io/rdartus/patchright-gpu-runtime:1.2

# ---------- Build ----------
FROM --platform=$BUILDPLATFORM node:22-bookworm AS builder
WORKDIR /app
COPY .npmrc package*.json ./
RUN --mount=type=secret,id=npm_token,required=false \
    if [ -s /run/secrets/npm_token ]; then \
      printf "@rdartus:registry=https://npm.pkg.github.com\n//npm.pkg.github.com/:_authToken=%s\n" "$(cat /run/secrets/npm_token)" > /root/.npmrc; \
    fi && \
    if [ -f package-lock.json ]; then npm ci; else npm install --no-audit --no-fund; fi && \
    rm -f /root/.npmrc
COPY . .
RUN npm run build

# ---------- Runtime ----------
FROM ${RUNTIME_IMAGE}
WORKDIR /app

ENV APP_ENTRY=dist/main.js
ENV PROFILE_DIR=/app/user_data
ENV ARTIFACTS_DIR=/app/artifacts

COPY .npmrc package*.json ./
RUN --mount=type=secret,id=npm_token,required=false \
    if [ -s /run/secrets/npm_token ]; then \
      printf "@rdartus:registry=https://npm.pkg.github.com\n//npm.pkg.github.com/:_authToken=%s\n" "$(cat /run/secrets/npm_token)" > /root/.npmrc; \
    fi && \
    if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev --no-audit --no-fund; fi && \
    rm -f /root/.npmrc

# App-specific dependency: pandoc is only needed for EPUB generation in automate-wx
RUN apt-get update && \
    apt-get install -y --no-install-recommends pandoc && \
    rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/dist ./dist
RUN mkdir -p /app/user_data /app/artifacts
