# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.33.3 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps/parser-core ./apps/parser-core
COPY apps/gateway/package.json ./apps/gateway/package.json
COPY apps/balance-worker/package.json ./apps/balance-worker/package.json
COPY apps/gas-worker/package.json ./apps/gas-worker/package.json
COPY apps/web/package.json ./apps/web/package.json
RUN pnpm install --frozen-lockfile --filter @cad/shared --filter @cad/parser-core...
RUN rm -rf packages/shared/dist packages/shared/*.tsbuildinfo \
  && pnpm --filter @cad/shared build \
  && test -f packages/shared/dist/index.d.ts \
  && pnpm --filter @cad/parser-core build

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
WORKDIR /app/apps/parser-core
EXPOSE 3010
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3010/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
