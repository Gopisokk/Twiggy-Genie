import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../apps/server/src/app.js';
import { resolveQuotaStoreConfig } from '../../packages/agent/src/index.js';
import {
  addToCart,
  authenticateBearerToken,
  cancelOrder,
  createEvalUserToken,
  placeOrder,
  previewOrder,
  startOrderLifecycleSimulator,
} from '../../packages/commerce/src/index.js';
import { prisma } from '../../packages/database/src/index.js';

const DAYTIME_IST = new Date('2026-12-27T08:00:00.000Z'); // 13:30 IST

describe('Zero-cost deployment readiness: /live, /health, event-driven simulator, Neon-only persistence', () => {
  let app: FastifyInstance;
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await app.close();
    await prisma.$disconnect();
  });

  it('serves /live and /api/live without touching PostgreSQL while keeping /health as DB readiness check', async () => {
    // Verify /health first against real PostgreSQL
    const healthRes = await app.inject({ method: 'GET', url: '/health' });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json()).toMatchObject({
      status: 'ok',
      database: 'connected',
      catalog: { restaurants: 120, dishes: 3000 },
    });

    // Replace Prisma query methods briefly to prove /live and /api/live never query Postgres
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
      const apiLiveRes = await app.inject({ method: 'GET', url: '/api/live' });
      expect(liveRes.statusCode).toBe(200);
      expect(apiLiveRes.statusCode).toBe(200);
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

  it('schedules zero timers when idle, wakes on placeOrder, disarms on cancel, and recovers overdue orders on restart', async () => {
    // Ensure no pre-existing active orders interfere in this isolated check
    await prisma.order.updateMany({
      where: {
        status: { in: ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY'] },
      },
      data: { status: 'CANCELLED', nextTransitionAt: null },
    });

    const stopSim = startOrderLifecycleSimulator();
    try {
      await stopSim.triggerCheck();
      expect(stopSim.hasScheduledTimer()).toBe(false);

      // Placing a real order wakes the event-driven simulator automatically via orderEvents
      const { token } = await createEvalUserToken({
        diet: 'veg',
        allergens: [],
        city: 'Bengaluru',
        budget: 1000,
      });
      const auth = await authenticateBearerToken(`Bearer ${token}`);
      createdUserIds.push(auth.userId);

      await addToCart(auth, { dishId: 'D0001', quantity: 1 }, DAYTIME_IST);
      const preview = await previewOrder(auth, { enforceBudget: true }, DAYTIME_IST);
      const placed = await placeOrder(
        auth,
        { confirmationId: preview.confirmationId },
        DAYTIME_IST,
      );

      // Let microtask/event handler finish arming the one-shot timer
      await new Promise((r) => setTimeout(r, 100));
      expect(stopSim.hasScheduledTimer()).toBe(true);

      // Cancelling the sole active order disarms the timer (zero idle polling)
      await cancelOrder(auth, { orderId: placed.orderId }, DAYTIME_IST);
      await stopSim.triggerCheck();
      expect(stopSim.hasScheduledTimer()).toBe(false);

      // Simulate restart recovery with an overdue PLACED order
      const prevEnv = process.env.ORDER_SIM_STEP_MS;
      process.env.ORDER_SIM_STEP_MS = '60000';
      await prisma.order.update({
        where: { id: placed.orderId },
        data: {
          status: 'PLACED',
          nextTransitionAt: new Date(Date.now() - 5000),
        },
      });
      stopSim();

      const stopRecovered = startOrderLifecycleSimulator();
      try {
        await stopRecovered.triggerCheck();
        const afterRecovery = await prisma.order.findUniqueOrThrow({
          where: { id: placed.orderId },
        });
        expect(afterRecovery.status).toBe('ACCEPTED');
        expect(afterRecovery.nextTransitionAt).not.toBeNull();
        expect(stopRecovered.hasScheduledTimer()).toBe(true);
      } finally {
        stopRecovered();
        if (prevEnv === undefined) delete process.env.ORDER_SIM_STEP_MS;
        else process.env.ORDER_SIM_STEP_MS = prevEnv;
      }
    } finally {
      stopSim();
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
