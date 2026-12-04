# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.33.3 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps/wallet-worker ./apps/wallet-worker
COPY apps/gateway/package.json ./apps/gateway/package.json
COPY apps/parser-core/package.json ./apps/parser-core/package.json
COPY apps/balance-worker/package.json ./apps/balance-worker/package.json
COPY apps/gas-worker/package.json ./apps/gas-worker/package.json
COPY apps/outcome-worker/package.json ./apps/outcome-worker/package.json
COPY apps/web/package.json ./apps/web/package.json
RUN pnpm install --frozen-lockfile --filter @cad/shared --filter @cad/wallet-worker...
RUN rm -rf packages/shared/dist packages/shared/*.tsbuildinfo \
  && pnpm --filter @cad/shared build \
  && test -f packages/shared/dist/index.d.ts \
  && pnpm --filter @cad/wallet-worker build

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
WORKDIR /app/apps/wallet-worker
EXPOSE 3013
HEALTHCHECK --interval=15s --timeout=3s --start-period=25s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3013/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
