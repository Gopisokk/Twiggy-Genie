import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../apps/server/src/app.js';
import { resolveQuotaStoreConfig } from '../../packages/agent/src/index.js';
import { prisma } from '../../packages/database/src/index.js';

describe('Zero-cost deployment readiness: /live, /health, Neon-only persistence', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  it('serves /live without touching PostgreSQL while keeping /health as DB readiness check', async () => {
    const healthRes = await app.inject({ method: 'GET', url: '/health' });
    expect(healthRes.statusCode).toBe(200);
    const healthBody = healthRes.json<{
      status: string;
      database: string;
      catalog: { restaurants: number; dishes: number };
    }>();
    expect(healthBody.status).toBe('ok');
    expect(healthBody.database).toBe('connected');
    // Use >= so parallel integration suites adding temporary boundary dishes never flake /health checks
    expect(healthBody.catalog.restaurants).toBeGreaterThanOrEqual(120);
    expect(healthBody.catalog.dishes).toBeGreaterThanOrEqual(3000);

    const origQueryRaw = prisma.$queryRaw.bind(prisma);
    const origRestCount = prisma.restaurant.count.bind(prisma.restaurant);
    const origDishCount = prisma.dish.count.bind(prisma.dish);
    let dbCalls = 0;
    (prisma as unknown as { $queryRaw: typeof prisma.$queryRaw }).$queryRaw = ((...args: Parameters<typeof prisma.$queryRaw>) => {
      dbCalls += 1;
      return origQueryRaw(...args);
    }) as typeof prisma.$queryRaw;
    prisma.restaurant.count = ((...args: Parameters<typeof prisma.restaurant.count>) => {
      dbCalls += 1;
      return origRestCount(...args);
    }) as typeof prisma.restaurant.count;
    prisma.dish.count = ((...args: Parameters<typeof prisma.dish.count>) => {
      dbCalls += 1;
      return origDishCount(...args);
    }) as typeof prisma.dish.count;

    try {
      const liveRes = await app.inject({ method: 'GET', url: '/live' });
      expect(liveRes.statusCode).toBe(200);
      expect(liveRes.json()).toMatchObject({
        status: 'ok',
        service: 'twiggy-genie-server',
      });
      expect(liveRes.json()).not.toHaveProperty('database');
      expect(dbCalls).toBe(0);
    } finally {
      (prisma as unknown as { $queryRaw: typeof prisma.$queryRaw }).$queryRaw = origQueryRaw;
      prisma.restaurant.count = origRestCount;
      prisma.dish.count = origDishCount;
    }
  });

  it('refuses ephemeral file quota store in production (Neon PostgreSQL required)', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevStore = process.env.LLM_QUOTA_STORE;
    const prevAllow = process.env.LLM_ALLOW_EPHEMERAL_QUOTA_STORE;
    try {
      process.env.NODE_ENV = 'production';
      process.env.LLM_QUOTA_STORE = 'file';
      process.env.LLM_ALLOW_EPHEMERAL_QUOTA_STORE = 'false';
      expect(() => resolveQuotaStoreConfig()).toThrow(/forbidden in production/i);

      process.env.LLM_QUOTA_STORE = 'postgres';
      expect(resolveQuotaStoreConfig()).toMatchObject({
        mode: 'postgres',
        durable: true,
      });
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevStore === undefined) delete process.env.LLM_QUOTA_STORE;
      else process.env.LLM_QUOTA_STORE = prevStore;
      if (prevAllow === undefined) delete process.env.LLM_ALLOW_EPHEMERAL_QUOTA_STORE;
      else process.env.LLM_ALLOW_EPHEMERAL_QUOTA_STORE = prevAllow;
    }
  });
});
