# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
WORKDIR /app
ARG PUBLIC_WS_URL=ws://localhost:3001/ws
ARG PUBLIC_GATEWAY_HTTP=http://localhost:3001
ENV PUBLIC_WS_URL=$PUBLIC_WS_URL
ENV PUBLIC_GATEWAY_HTTP=$PUBLIC_GATEWAY_HTTP
RUN corepack enable && corepack prepare pnpm@10.33.3 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps/web ./apps/web
COPY apps/gateway/package.json ./apps/gateway/package.json
COPY apps/parser-core/package.json ./apps/parser-core/package.json
COPY apps/balance-worker/package.json ./apps/balance-worker/package.json
COPY apps/gas-worker/package.json ./apps/gas-worker/package.json
RUN pnpm install --frozen-lockfile --filter @cad/shared --filter @cad/web...
RUN rm -rf packages/shared/dist packages/shared/*.tsbuildinfo \
  && pnpm --filter @cad/shared build \
  && test -f packages/shared/dist/index.d.ts \
  && pnpm --filter @cad/web build

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4321
RUN corepack enable && corepack prepare pnpm@10.33.3 --activate
COPY --from=build /app /app
WORKDIR /app/apps/web
EXPOSE 4321
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:4321/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "serve-static.mjs"]
