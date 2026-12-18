# 两个阶段共用官方 Node 24 的多架构镜像摘要，切换镜像站不改变镜像内容。
ARG NODE_REGISTRY=docker.m.daocloud.io
ARG NODE_IMAGE=${NODE_REGISTRY}/library/node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
FROM ${NODE_IMAGE} AS build
WORKDIR /build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
COPY apps/server/package.json apps/server/
COPY packages/engine/package.json packages/engine/
COPY packages/protocol/package.json packages/protocol/
ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN npm install --registry="${NPM_REGISTRY}" --global "$(node -p 'require("./package.json").packageManager')" esbuild@0.28.2 \
    && pnpm install --registry="${NPM_REGISTRY}" --frozen-lockfile

COPY apps/ apps/
COPY packages/ packages/
RUN pnpm --filter @poker/web build \
    && esbuild apps/server/src/index.ts --bundle --platform=node --target=node24 --format=esm \
       --external:ws --outfile=apps/server/dist/index.mjs \
    && cp -RL apps/server/node_modules/ws /build/ws

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production PORT=8787 POKER_HOST=0.0.0.0 DB_PATH=/data/poker.db
RUN mkdir -p /data && chown node:node /data
COPY --from=build /build/apps/server/dist/ apps/server/dist/
COPY --from=build /build/apps/web/dist/ apps/web/dist/
COPY --from=build /build/ws/ node_modules/ws/
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=8s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/api/health').then(async r => { if (!r.ok || !(await r.json()).ok) process.exit(1) }).catch(() => process.exit(1))"]
CMD ["node", "apps/server/dist/index.mjs"]
