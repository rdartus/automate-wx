ARG RUNTIME_IMAGE=ghcr.io/rdartus/patchright-gpu-runtime:1.4

# ---------- Build ----------
FROM --platform=$BUILDPLATFORM node:22-bookworm AS builder
WORKDIR /app
COPY .npmrc package*.json ./
RUN --mount=type=secret,id=npm_token,required=false \
    if [ -s /run/secrets/npm_token ]; then \
      printf "@rdartus:registry=https://npm.pkg.github.com\n//npm.pkg.github.com/:_authToken=%s\n" "$(cat /run/secrets/npm_token)" > /root/.npmrc; \
    fi && \
    if [ -f package-lock.json ]; then npm ci; else npm install --no-audit --no-fund; fi && \
    npm cache clean --force && \
    rm -f /root/.npmrc
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---------- Runtime ----------
FROM ${RUNTIME_IMAGE}
WORKDIR /app

ENV APP_ENTRY=dist/main.js
ENV PROFILE_DIR=/app/user_data
ENV ARTIFACTS_DIR=/app/artifacts
ENV EBOOK_DIR=/app/ebooks
ENV SESSION_COOKIES_FILE=/app/secrets/cookies.json

COPY .npmrc package*.json ./
RUN --mount=type=secret,id=npm_token,required=false \
    if [ -s /run/secrets/npm_token ]; then \
      printf "@rdartus:registry=https://npm.pkg.github.com\n//npm.pkg.github.com/:_authToken=%s\n" "$(cat /run/secrets/npm_token)" > /root/.npmrc; \
    fi && \
    if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev --no-audit --no-fund; fi && \
    npm cache clean --force && \
    rm -f /root/.npmrc

# App-specific dependency: pandoc is optional (native EPUB3 fallback is built-in)
ARG INSTALL_PANDOC=true
RUN if [ "$INSTALL_PANDOC" = "true" ]; then \
      apt-get update && \
      apt-get install -y --no-install-recommends pandoc && \
      rm -rf /var/lib/apt/lists/*; \
    fi

COPY --from=builder /app/dist ./dist
RUN mkdir -p /app/user_data /app/artifacts /app/ebooks /app/secrets
