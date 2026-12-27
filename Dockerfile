FROM node:22-alpine AS base
RUN corepack enable && corepack prepare pnpm@10.0.0 --activate
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/database/package.json packages/database/
COPY packages/security/package.json packages/security/
COPY packages/commerce/package.json packages/commerce/
COPY packages/agent/package.json packages/agent/
COPY packages/evaluation/package.json packages/evaluation/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/

# Deterministic install — never fall back silently to an unlocked install
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm db:generate && pnpm --filter @twiggy/shared --filter @twiggy/database --filter @twiggy/security --filter @twiggy/commerce --filter @twiggy/agent --filter @twiggy/evaluation --filter @twiggy/server build

ENV NODE_ENV=production
EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/live').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["sh", "-c", "pnpm db:migrate:deploy && pnpm db:seed && node apps/server/dist/index.js"]
