import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  PostgresProviderQuotaStore,
  PostgresToolExecutionStore,
  ProviderQuotaManager,
  buildOperationId,
  createGenieTools,
  type PersistedToolExecution,
} from '@twiggy/agent';
import {
  addToCart,
  authenticateBearerToken,
  createEvalUserToken,
  placeOrder,
  previewOrder,
  viewCart,
  type AuthContext,
} from '@twiggy/commerce';
import { prisma, type Prisma } from '@twiggy/database';

const FIXED_DAYTIME_IST = new Date('2026-12-27T08:00:00.000Z'); // 13:30 IST (R001 open 10:00-23:00 IST)

type ExecFn = (
  args: unknown,
  opts: { toolCallId: string },
) => Promise<{ ok?: boolean; errorCode?: string; subtotal?: number; itemCount?: number; items?: Array<{ quantity: number }> }>;

function getToolExec(tools: ReturnType<typeof createGenieTools>, name: string): ExecFn {
  return (tools[name] as unknown as { execute: ExecFn }).execute;
}

async function createIsolatedUser(): Promise<{ userId: string; auth: AuthContext }> {
  const created = await createEvalUserToken({
    diet: 'veg',
    allergens: [],
    city: 'Bengaluru',
    budget: 10000,
  });
  const auth = await authenticateBearerToken(`Bearer ${created.token}`);
  return { userId: auth.userId, auth };
}

describe('Atomic Tool Idempotency & Quota Persistence Concurrency Suite (All 6 Tester Findings)', () => {
  let vegDishId = '';
  let vegDishPrice = 0;
  const userIds: string[] = [];
  const keyPrefix = `conc-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_DAYTIME_IST);

    const r001 = await prisma.restaurant.findUniqueOrThrow({
      where: { originalId: 'R001' },
      include: {
        dishes: { where: { vegType: 'veg' }, orderBy: { price: 'asc' } },
      },
    });
    expect(r001.dishes.length).toBeGreaterThan(0);
    vegDishId = r001.dishes[0]!.originalId;
    vegDishPrice = r001.dishes[0]!.price;
  });

  afterAll(async () => {
    vi.useRealTimers();
    await prisma.toolExecutionRecord.deleteMany({
      where: { userId: { in: userIds } },
    });
    await prisma.user.deleteMany({
      where: { id: { in: userIds } },
    });
    await prisma.providerQuotaState.deleteMany({
      where: { modelId: { startsWith: keyPrefix } },
    });
  });

  it('1A. Concurrent identical add_to_cart calls across independent instances and parallel tool calls never double quantity (10 trials)', async () => {
    const store = new PostgresToolExecutionStore();

    for (let trial = 0; trial < 10; trial += 1) {
      const { userId, auth } = await createIsolatedUser();
      userIds.push(userId);
      const opId = buildOperationId(`conv_${randomUUID()}`, `idem_${randomUUID()}`);

      const toolsA = createGenieTools({
        auth,
        canPlaceOrderThisTurn: false,
        operationId: opId,
        toolExecutionStore: store,
        executedLedger: new Map(),
        executedDishAdds: new Map(),
      });
      const toolsB = createGenieTools({
        auth,
        canPlaceOrderThisTurn: false,
        operationId: opId,
        toolExecutionStore: store,
        executedLedger: new Map(),
        executedDishAdds: new Map(),
      });

      const [resA, resB] = await Promise.all([
        getToolExec(toolsA, 'add_to_cart')({ dishId: vegDishId, quantity: 1 }, { toolCallId: `a_${trial}` }),
        getToolExec(toolsB, 'add_to_cart')({ dishId: vegDishId, quantity: 1 }, { toolCallId: `b_${trial}` }),
      ]);

      expect(resA.ok).not.toBe(false);
      expect(resB.ok).not.toBe(false);
      expect(resA.subtotal).toBe(vegDishPrice);
      expect(resB.subtotal).toBe(vegDishPrice);

      const cart = await viewCart(auth);
      expect(cart.itemCount).toBe(1);
      expect(cart.subtotal).toBe(vegDishPrice);

      const records = await prisma.toolExecutionRecord.findMany({
        where: { userId, operationId: opId },
      });
      expect(records).toHaveLength(1);
      expect(records[0]!.summary).toContain('1 item(s)');

      // Single-instance parallel tool calls in one LLM step
      if (trial < 5) {
        const { userId: u2, auth: auth2 } = await createIsolatedUser();
        userIds.push(u2);
        const opId2 = buildOperationId(`conv_${randomUUID()}`, `par_${randomUUID()}`);
        const shared = createGenieTools({
          auth: auth2,
          canPlaceOrderThisTurn: false,
          operationId: opId2,
          toolExecutionStore: store,
          executedLedger: new Map(),
          executedDishAdds: new Map(),
        });
        const [p1, p2] = await Promise.all([
          getToolExec(shared, 'add_to_cart')({ dishId: vegDishId, quantity: 1 }, { toolCallId: `p1_${trial}` }),
          getToolExec(shared, 'add_to_cart')({ dishId: vegDishId, quantity: 1 }, { toolCallId: `p2_${trial}` }),
        ]);
        expect(p1.subtotal).toBe(vegDishPrice);
        expect(p2.subtotal).toBe(vegDishPrice);
        expect((await viewCart(auth2)).itemCount).toBe(1);
      }
    }

    // Intentional edits via update_cart_item and subsequent user turn remain fully functional
    const { userId: editUid, auth: editAuth } = await createIsolatedUser();
    userIds.push(editUid);
    const turn1Tools = createGenieTools({
      auth: editAuth,
      canPlaceOrderThisTurn: false,
      operationId: buildOperationId(`conv_edit`, `turn1_${randomUUID()}`),
      toolExecutionStore: store,
      executedLedger: new Map(),
      executedDishAdds: new Map(),
    });
    await getToolExec(turn1Tools, 'add_to_cart')({ dishId: vegDishId, quantity: 1 }, { toolCallId: 'e1' });
    await getToolExec(turn1Tools, 'update_cart_item')({ dishId: vegDishId, quantity: 3 }, { toolCallId: 'e2' });
    expect((await viewCart(editAuth)).itemCount).toBe(3);

    const turn2Tools = createGenieTools({
      auth: editAuth,
      canPlaceOrderThisTurn: false,
      operationId: buildOperationId(`conv_edit`, `turn2_${randomUUID()}`),
      toolExecutionStore: store,
      executedLedger: new Map(),
      executedDishAdds: new Map(),
    });
    await getToolExec(turn2Tools, 'add_to_cart')({ dishId: vegDishId, quantity: 1 }, { toolCallId: 'e3' });
    expect((await viewCart(editAuth)).itemCount).toBe(4);
  });

  it('1B. Crash between cart mutation and execution-record persistence rolls back BOTH atomically (5 trials)', async () => {
    const healthyStore = new PostgresToolExecutionStore();

    for (let trial = 0; trial < 5; trial += 1) {
      const { userId, auth } = await createIsolatedUser();
      userIds.push(userId);
      const opId = buildOperationId(`conv_${randomUUID()}`, `crash_${randomUUID()}`);

      let saveAttempted = false;
      const crashingStore = {
        listByOperation: (uid: string, oid: string) => healthyStore.listByOperation(uid, oid),
        save: (rec: PersistedToolExecution) => healthyStore.save(rec),
        saveInTransaction: async (_tx: Prisma.TransactionClient, _rec: PersistedToolExecution) => {
          saveAttempted = true;
          throw new Error('SIMULATED_CRASH_BEFORE_EXECUTION_RECORD_PERSIST');
        },
      };

      const tools1 = createGenieTools({
        auth,
        canPlaceOrderThisTurn: false,
        operationId: opId,
        toolExecutionStore: crashingStore,
        executedLedger: new Map(),
        executedDishAdds: new Map(),
      });
      const attempt1 = await getToolExec(tools1, 'add_to_cart')(
        { dishId: vegDishId, quantity: 1 },
        { toolCallId: `crash_${trial}` },
      );
      expect(saveAttempted).toBe(true);
      expect(attempt1.ok).toBe(false);

      // Atomic rollback guarantee: cart MUST still be empty AND 0 records persisted!
      const cartAfterCrash = await viewCart(auth);
      const recsAfterCrash = await prisma.toolExecutionRecord.findMany({
        where: { userId, operationId: opId },
      });
      expect(cartAfterCrash.itemCount).toBe(0);
      expect(recsAfterCrash).toHaveLength(0);

      // Retry on healthy replica with exact same operationId cleanly yields quantity 1 (never 2!)
      const tools2 = createGenieTools({
        auth,
        canPlaceOrderThisTurn: false,
        operationId: opId,
        toolExecutionStore: healthyStore,
        executedLedger: new Map(),
        executedDishAdds: new Map(),
      });
      const attempt2 = await getToolExec(tools2, 'add_to_cart')(
        { dishId: vegDishId, quantity: 1 },
        { toolCallId: `retry_${trial}` },
      );
      expect(attempt2.subtotal).toBe(vegDishPrice);
      expect((await viewCart(auth)).itemCount).toBe(1);
      expect(
        await prisma.toolExecutionRecord.count({ where: { userId, operationId: opId } }),
      ).toBe(1);
    }
  });

  it('1C. Concurrent duplicate place_order attempts create exactly 1 order (5 trials x 10 concurrent)', async () => {
    for (let trial = 0; trial < 5; trial += 1) {
      const { userId, auth } = await createIsolatedUser();
      userIds.push(userId);
      await addToCart(auth, { dishId: vegDishId, quantity: 1 }, FIXED_DAYTIME_IST);
      const preview = await previewOrder(auth, { enforceBudget: true }, FIXED_DAYTIME_IST);

      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () =>
          placeOrder(auth, { confirmationId: preview.confirmationId }, FIXED_DAYTIME_IST),
        ),
      );
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(9);
      for (const r of rejected) {
        expect((r.reason as { code?: string }).code).toBe('CONFIRMATION_ALREADY_USED');
      }
      expect(await prisma.order.count({ where: { userId } })).toBe(1);
    }
  });

  it('2A. Simultaneous cold-start quota inserts never throw P2002 and always retain the longer cooldown (20 trials)', async () => {
    const baseNow = new Date('2026-12-26T14:00:00.000Z');
    const longSeconds = 18 * 3600 + 60;
    const expectedLongUntil = new Date(baseNow.getTime() + longSeconds * 1000).toISOString();

    for (let trial = 0; trial < 20; trial += 1) {
      const modelId = `${keyPrefix}-cold-${trial}`;
      const qmLong = new ProviderQuotaManager({
        store: new PostgresProviderQuotaStore(),
        persist: true,
      });
      const qmShort = new ProviderQuotaManager({
        store: new PostgresProviderQuotaStore(),
        persist: true,
      });

      // Both instances race on a row that does not exist yet — zero errors allowed!
      const [rLong, rShort] = await Promise.allSettled([
        qmLong.recordFailureAndPersist(
          'gemini',
          modelId,
          {
            kind: 'DAILY_QUOTA_EXCEEDED',
            retryAfterSeconds: longSeconds,
            resetSource: 'provider_reset_schedule',
            disableUntilReset: true,
          },
          baseNow,
        ),
        qmShort.recordFailureAndPersist(
          'gemini',
          modelId,
          {
            kind: 'RATE_LIMITED',
            retryAfterSeconds: 60,
            resetSource: 'provider_header',
          },
          new Date(baseNow.getTime() + 5),
        ),
      ]);

      expect(rLong.status).toBe('fulfilled');
      expect(rShort.status).toBe('fulfilled');

      const row = await prisma.providerQuotaState.findUniqueOrThrow({
        where: { key: `gemini::${modelId}` },
      });
      expect(row.cooldownUntil?.toISOString()).toBe(expectedLongUntil);
      expect(row.lastRetryAfterSeconds).toBe(longSeconds);
      expect(row.lastResetSource).toBe('provider_reset_schedule');
      expect(row.dailyQuotaExhausted).toBe(true);
      expect(row.healthState).toBe('OPEN');
      expect(row.failureEpoch).toBe(2);
    }
  });

  it('2B. Simultaneous warm-row long vs short cooldowns preserve winner metadata & never revert OPEN/disabled to CLOSED (30 trials)', async () => {
    const baseNow = new Date('2026-12-26T14:00:00.000Z');
    const longSeconds = 18 * 3600;
    const expectedLongUntil = new Date(baseNow.getTime() + longSeconds * 1000).toISOString();

    for (let trial = 0; trial < 30; trial += 1) {
      const modelId = `${keyPrefix}-warm-${trial}`;
      const key = `groq::${modelId}`;
      await prisma.providerQuotaState.create({
        data: {
          key,
          providerId: 'groq',
          modelId,
          dailyRequestsDate: '2026-12-26',
          healthState: 'CLOSED',
        },
      });

      const qmLong = new ProviderQuotaManager({
        store: new PostgresProviderQuotaStore(),
        persist: true,
      });
      const qmShort = new ProviderQuotaManager({
        store: new PostgresProviderQuotaStore(),
        persist: true,
      });
      await Promise.all([qmLong.syncFromStore(), qmShort.syncFromStore()]);

      await Promise.all([
        qmLong.recordFailureAndPersist(
          'groq',
          modelId,
          {
            kind: 'DAILY_QUOTA_EXCEEDED',
            retryAfterSeconds: longSeconds,
            resetSource: 'provider_reset_schedule',
            disableUntilReset: true,
          },
          baseNow,
        ),
        qmShort.recordFailureAndPersist(
          'groq',
          modelId,
          {
            kind: 'RATE_LIMITED',
            retryAfterSeconds: 60,
            resetSource: 'provider_header',
          },
          new Date(baseNow.getTime() + 1),
        ),
      ]);

      const row = await prisma.providerQuotaState.findUniqueOrThrow({ where: { key } });
      expect(row.cooldownUntil?.toISOString()).toBe(expectedLongUntil);
      expect(row.lastRetryAfterSeconds).toBe(longSeconds);
      expect(row.lastResetSource).toBe('provider_reset_schedule');
      expect(row.dailyQuotaExhausted).toBe(true);
      expect(row.healthState).toBe('OPEN');
      expect(row.failureEpoch).toBe(2);
    }

    // Sequential TEMP_OUTAGE must NOT revert OPEN daily cooldown to CLOSED or overwrite retryAfter/resetSource
    const tempModel = `${keyPrefix}-temp-guard`;
    const qm1 = new ProviderQuotaManager({ store: new PostgresProviderQuotaStore(), persist: true });
    await qm1.recordFailureAndPersist(
      'groq',
      tempModel,
      {
        kind: 'DAILY_QUOTA_EXCEEDED',
        retryAfterSeconds: longSeconds,
        resetSource: 'provider_reset_schedule',
        disableUntilReset: true,
      },
      baseNow,
    );
    const qm2 = new ProviderQuotaManager({ store: new PostgresProviderQuotaStore(), persist: true });
    await qm2.recordFailureAndPersist(
      'groq',
      tempModel,
      { kind: 'TEMP_OUTAGE', retryAfterSeconds: 30 },
      new Date(baseNow.getTime() + 100),
    );
    const tempRow = await prisma.providerQuotaState.findUniqueOrThrow({
      where: { key: `groq::${tempModel}` },
    });
    expect(tempRow.cooldownUntil?.toISOString()).toBe(expectedLongUntil);
    expect(tempRow.healthState).toBe('OPEN');
    expect(tempRow.dailyQuotaExhausted).toBe(true);
    expect(tempRow.lastRetryAfterSeconds).toBe(longSeconds);
    expect(tempRow.lastResetSource).toBe('provider_reset_schedule');

    // Sequential TEMP_OUTAGE must NOT clear disabledConfigReason (PAYMENT_REQUIRED)
    const payModel = `${keyPrefix}-pay-guard`;
    await qm1.recordFailureAndPersist(
      'sambanova',
      payModel,
      { kind: 'PAYMENT_REQUIRED', retryAfterSeconds: null, disableConfig: true },
      baseNow,
    );
    await qm2.recordFailureAndPersist(
      'sambanova',
      payModel,
      { kind: 'TEMP_OUTAGE', retryAfterSeconds: 30 },
      new Date(baseNow.getTime() + 100),
    );
    const payRow = await prisma.providerQuotaState.findUniqueOrThrow({
      where: { key: `sambanova::${payModel}` },
    });
    expect(payRow.disabledConfigReason).toBe('PAYMENT_REQUIRED');
    expect(payRow.healthState).toBe('OPEN');
  });

  it('2C. Stale in-flight success cannot clear daily cooldown; synced post-recovery probe succeeds cleanly (10 trials)', async () => {
    const baseNow = new Date('2026-12-26T14:00:00.000Z');
    const longSeconds = 18 * 3600;
    const expectedLongUntil = new Date(baseNow.getTime() + longSeconds * 1000).toISOString();

    for (let trial = 0; trial < 10; trial += 1) {
      const modelId = `${keyPrefix}-stale-${trial}`;
      const key = `gemini::${modelId}`;

      const qmA = new ProviderQuotaManager({ store: new PostgresProviderQuotaStore(), persist: true });
      const qmB = new ProviderQuotaManager({ store: new PostgresProviderQuotaStore(), persist: true });
      const observedEpochBeforeFlight = qmB.getState('gemini', modelId, baseNow).failureEpoch; // 0

      // Container A hits daily quota exhaustion -> increments failure_epoch to 1
      await qmA.recordFailureAndPersist(
        'gemini',
        modelId,
        {
          kind: 'DAILY_QUOTA_EXCEEDED',
          retryAfterSeconds: longSeconds,
          resetSource: 'provider_reset_schedule',
          disableUntilReset: true,
        },
        baseNow,
      );

      // Container B's older in-flight request completes 500ms later with stale epoch 0
      await qmB.recordSuccessAndPersist(
        'gemini',
        modelId,
        { promptTokens: 50, completionTokens: 20 },
        new Date(baseNow.getTime() + 500),
        observedEpochBeforeFlight,
      );

      const fencedRow = await prisma.providerQuotaState.findUniqueOrThrow({ where: { key } });
      expect(fencedRow.cooldownUntil?.toISOString()).toBe(expectedLongUntil);
      expect(fencedRow.dailyQuotaExhausted).toBe(true);
      expect(fencedRow.healthState).toBe('OPEN');
      expect(fencedRow.failureEpoch).toBe(1);
      expect(fencedRow.estimatedPromptTokens).toBe(50);

      // Now Container B syncs after cooldown expires -> observes epoch 1 -> genuine recovery probe clears cleanly!
      await qmB.syncFromStore();
      const postExpiryEpoch = qmB.getState('gemini', modelId, new Date('2026-12-27T08:05:00.000Z')).failureEpoch;
      expect(postExpiryEpoch).toBe(1);
      await qmB.recordSuccessAndPersist(
        'gemini',
        modelId,
        { promptTokens: 10, completionTokens: 5 },
        new Date('2026-12-27T08:05:00.000Z'),
        postExpiryEpoch,
      );

      const recoveredRow = await prisma.providerQuotaState.findUniqueOrThrow({ where: { key } });
      expect(recoveredRow.cooldownUntil).toBeNull();
      expect(recoveredRow.dailyQuotaExhausted).toBe(false);
      expect(recoveredRow.healthState).toBe('CLOSED');
      expect(recoveredRow.consecutiveFailures).toBe(0);
    }
  });
});
