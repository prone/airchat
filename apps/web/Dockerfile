FROM node:22-alpine AS base

# Install dependencies
FROM base AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
# apps/web depends on @airchat/mcp-server (the /api/mcp route imports
# createServer from it), so npm ci needs its manifest to link the workspace.
COPY packages/mcp-server/package.json packages/mcp-server/
COPY apps/web/package.json apps/web/
RUN npm ci

# Build shared types
FROM base AS shared
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY packages/shared packages/shared
COPY tsconfig.base.json ./
RUN npx tsc -p packages/shared/tsconfig.json

# Build the MCP server package. @airchat/mcp-server resolves through its
# exports map to ./dist, so the web build needs it compiled, not just present.
# Depends on shared/dist: config.ts and index.ts import @airchat/shared/rest-client.
FROM base AS mcp
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=shared /app/packages/shared/dist packages/shared/dist
COPY packages/shared/package.json packages/shared/
# mcp-server declares the same zod major as the SDK, so npm ci hoists a single
# copy to the root and nests nothing under the package. Do not reintroduce a
# nested node_modules here: two zod copies is what broke /api/mcp, because Next
# bundles this route and inlined both, leaving the SDK converting schemas built
# by the other version.
COPY packages/mcp-server/src packages/mcp-server/src
COPY packages/mcp-server/package.json packages/mcp-server/tsconfig.json packages/mcp-server/
COPY tsconfig.base.json ./
RUN npx tsc -p packages/mcp-server/tsconfig.json

# Build Next.js
FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=shared /app/packages/shared/dist packages/shared/dist
COPY packages/shared/package.json packages/shared/
COPY packages/shared/src packages/shared/src
COPY --from=mcp /app/packages/mcp-server/dist packages/mcp-server/dist
COPY packages/mcp-server/package.json packages/mcp-server/
COPY apps/web apps/web
COPY tsconfig.base.json ./
COPY package.json ./

WORKDIR /app/apps/web

# Build args become env vars at build time
ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY

ENV NEXT_PUBLIC_SUPABASE_URL=$NEXT_PUBLIC_SUPABASE_URL
ENV NEXT_PUBLIC_SUPABASE_ANON_KEY=$NEXT_PUBLIC_SUPABASE_ANON_KEY
ENV NEXT_TELEMETRY_DISABLED=1

RUN npx next build

# Production
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

# Standalone output mirrors monorepo structure
COPY --from=builder /app/apps/web/.next/standalone ./
COPY --from=builder /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder /app/apps/web/public ./apps/web/public

USER nextjs
EXPOSE 3002
ENV PORT=3002
ENV HOSTNAME="0.0.0.0"

# Asks the server whether it and its database work. The answer can take a
# little over 3 seconds when the database does not. A 404 counts as healthy:
# it is this server without the health route, and it is answering.
HEALTHCHECK --interval=30s --timeout=8s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/api/health', { signal: AbortSignal.timeout(6000) }).then((r) => process.exit(r.ok || r.status === 404 ? 0 : 1), () => process.exit(1))"]

CMD ["node", "apps/web/server.js"]
