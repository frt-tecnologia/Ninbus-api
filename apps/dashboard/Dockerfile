# ═══════════════════════════════════════════════════════════════════════
# Ninbus Admin Dashboard — Next.js standalone Docker image
#
# Strategy: Next.js `output: 'standalone'` produces a self-contained server
# bundle. Multi-stage build → final image ~120MB (no node_modules at runtime).
#
# The dashboard container talks to the API via the compose service name
# (http://api:8081) through the Route Handler proxy. It never exposes a port
# to the host — only nginx (reverse-proxy) reaches it on :3001 internally.
# ═══════════════════════════════════════════════════════════════════════

# ── Stage 1: deps ───────────────────────────────────────────────────
FROM node:22.23.4-alpine3.24 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# npm ci installs exactly the versioned lock (reproducible, already audited).
# --legacy-peer-deps: better-auth declares peerOptional svelte but the
# dashboard has no svelte; npm still throws ERESOLVE on absent peerOptional
# deps, legacy mode skips peer resolution entirely.
# --no-audit/--no-fund: auditing belongs to CI, not to every image build.
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
RUN npm ci --legacy-peer-deps --no-audit --no-fund

# ── Stage 2: build ──────────────────────────────────────────────────
FROM node:22.23.4-alpine3.24 AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
RUN npm run build

# ── Stage 3: runner ─────────────────────────────────────────────────
FROM node:22.23.4-alpine3.24 AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3001
ENV HOSTNAME=0.0.0.0

# Non-root user for security.
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# Copy the standalone server bundle + static assets.
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
# public/ is optional in Next.js — create it empty so the COPY never fails
# even if the folder is absent from the repo (empty dirs aren't tracked by git).
RUN mkdir -p ./public
COPY --from=builder --chown=nextjs:nodejs /app/public/ ./public/

USER nextjs
EXPOSE 3001
CMD ["node", "server.js"]
