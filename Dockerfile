FROM node:22-alpine AS base
RUN corepack enable && corepack prepare pnpm@10.0.0 --activate
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml* tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/database/package.json packages/database/
COPY packages/security/package.json packages/security/
COPY packages/commerce/package.json packages/commerce/
COPY packages/agent/package.json packages/agent/
COPY packages/evaluation/package.json packages/evaluation/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/

RUN pnpm install --frozen-lockfile || pnpm install

COPY . .
RUN pnpm db:generate && pnpm --filter @twiggy/shared --filter @twiggy/database --filter @twiggy/security --filter @twiggy/commerce --filter @twiggy/agent --filter @twiggy/evaluation --filter @twiggy/server build

ENV NODE_ENV=production
EXPOSE 4000
CMD ["sh", "-c", "pnpm db:migrate:deploy && node apps/server/dist/index.js"]
