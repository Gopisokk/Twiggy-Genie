import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { LanguageModel } from 'ai';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_CAPABILITIES,
  PostgresProviderQuotaStore,
  PostgresToolExecutionStore,
  ProviderQuotaManager,
  resetSharedQuotaManagerForTest,
  runGenieTurn,
  type LlmProviderId,
  type ProviderEntry,
} from '@twiggy/agent';
import {
  addToCart,
  authenticateBearerToken,
  createEvalUserToken,
  placeOrder,
  viewCart,
  type AuthContext,
} from '@twiggy/commerce';
import { prisma } from '@twiggy/database';
import { buildServer } from '../../apps/server/src/app.js';

// Pin daytime 13:30 IST (08:00 UTC) so restaurant opening-hours checks are time-independent
const FIXED_DAYTIME_IST = new Date('2026-12-27T08:00:00.000Z');

function makeEntry(providerId: LlmProviderId, modelId: string): ProviderEntry {
  return {
    providerId,
    displayName: providerId,
    modelId,
    baseURL: providerId === 'gemini' ? null : `https://mock.${providerId}.example/v1`,
    configured: true,
    freeTierEligible: true,
    freeTierReason: 'deterministic mock e2e test',
    capabilities: PROVIDER_CAPABILITIES[providerId],
    inputCostPer1M: null,
    outputCostPer1M: null,
  };
}

function makeUsage(input = 10, output = 10) {
  return {
    inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: output, text: output, reasoning: 0 },
  };
}

function streamParts(parts: Array<Record<string, unknown>>): ReadableStream<unknown> {
  return new ReadableStream({
    start(controller) {
      for (const p of parts) controller.enqueue(p);
      controller.close();
    },
  });
}

function createScriptedMockModel(
  provider: string,
  modelId: string,
  handler: (callIndex: number, options: { prompt: unknown }) => Array<Record<string, unknown>>,
): LanguageModel {
  let callIndex = 0;
  return {
    specificationVersion: 'v4',
    provider,
    modelId,
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error('Not used in streamText orchestration');
    },
    doStream: async (options: { prompt: unknown }) => {
      const idx = callIndex;
      callIndex += 1;
      return {
        stream: streamParts(handler(idx, options)),
      };
    },
  } as unknown as LanguageModel;
}

async function createFreshAuthUser(city = 'Bengaluru'): Promise<{
  auth: AuthContext;
  token: string;
}> {
  const created = await createEvalUserToken({
    diet: 'veg',
    allergens: [],
    city,
    budget: 5000,
  });
  const auth = await authenticateBearerToken(`Bearer ${created.token}`);
  return {
    token: created.token,
    auth,
  };
}

describe('[MOCKED-LLM / REAL-DB] Multi-Provider Failover & Idempotency E2E', () => {
  let vegDishId = '';
  let highValueDishId = '';
  let highValueUnitPrice = 0;
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_DAYTIME_IST);

    // Query real catalog dishes from R001 (Bengaluru open 10:00-23:00 IST)
    const r001 = await prisma.restaurant.findUniqueOrThrow({
      where: { originalId: 'R001' },
      include: {
        dishes: {
          where: { vegType: 'veg' },
          orderBy: { price: 'desc' },
        },
      },
    });
    expect(r001.dishes.length).toBeGreaterThan(0);
    highValueDishId = r001.dishes[0]!.originalId;
    highValueUnitPrice = r001.dishes[0]!.price;
    vegDishId = r001.dishes[r001.dishes.length - 1]!.originalId;
  });

  const suiteQuotaKeys = [
    'gemini::gemini-3.5-flash-lite',
    'groq::openai/gpt-oss-120b',
    'sambanova::gpt-oss-120b',
  ];

  beforeEach(async () => {
    vi.setSystemTime(FIXED_DAYTIME_IST);
    resetSharedQuotaManagerForTest();
    await prisma.providerQuotaState.deleteMany({
      where: { key: { in: suiteQuotaKeys } },
    });
    await prisma.providerFailoverEvent.deleteMany({
      where: { fromModel: 'gemini-3.5-flash-lite' },
    });
  });

  afterAll(async () => {
    vi.useRealTimers();
    await prisma.toolExecutionRecord.deleteMany({
      where: { userId: { in: createdUserIds } },
    });
    await prisma.user.deleteMany({
      where: { id: { in: createdUserIds } },
    });
    await prisma.providerQuotaState.deleteMany({
      where: { key: { in: suiteQuotaKeys } },
    });
    await prisma.providerFailoverEvent.deleteMany({
      where: { fromModel: 'gemini-3.5-flash-lite' },
    });
    resetSharedQuotaManagerForTest();
  });

  it('Container replacement & restart recovery persist daily PT reset and HTTP 402 disable in PostgreSQL', async () => {
    // Container A
    const storeA = new PostgresProviderQuotaStore();
    const qmA = new ProviderQuotaManager({ store: storeA, persist: true });

    // Record Gemini daily exhaustion with NO Retry-After header -> must schedule midnight PT (~16h at 08:00Z = 00:00 PST -> ~24h!)
    await qmA.recordFailureAndPersist(
      'gemini',
      'gemini-3.5-flash-lite',
      {
        kind: 'DAILY_QUOTA_EXCEEDED',
        retryAfterSeconds: null,
        resetSource: null,
        disableUntilReset: true,
      },
      new Date('2026-12-26T14:00:00.000Z'), // 06:00 PST -> 18h + 60s until midnight PT
    );
    await qmA.recordFailureAndPersist(
      'sambanova',
      'gpt-oss-120b',
      {
        kind: 'PAYMENT_REQUIRED',
        retryAfterSeconds: null,
        disableConfig: true,
      },
      FIXED_DAYTIME_IST,
    );
    await qmA.recordFailoverAndPersist({
      fromProvider: 'gemini',
      fromModel: 'gemini-3.5-flash-lite',
      toProvider: 'groq',
      toModel: 'openai/gpt-oss-120b',
      reasonKind: 'DAILY_QUOTA_EXCEEDED',
      timestamp: '2026-12-26T14:00:05.000Z',
    });

    // Simulate container replacement: brand-new Container B with zero shared memory and zero local files
    const storeB = new PostgresProviderQuotaStore();
    const qmB = new ProviderQuotaManager({ store: storeB, persist: true });
    await qmB.syncFromStore();

    // Two hours after exhaustion (16:00Z), Gemini MUST STILL be unavailable (proves no 1h re-enable bug!)
    const gemini2hLater = qmB.isEligible(
      'gemini',
      'gemini-3.5-flash-lite',
      new Date('2026-12-26T16:00:00.000Z'),
    );
    expect(gemini2hLater.eligible).toBe(false);
    expect(qmB.getState('gemini', 'gemini-3.5-flash-lite', new Date('2026-12-26T16:00:00.000Z')).lastResetSource).toBe(
      'provider_reset_schedule',
    );

    const sambaAfterReplace = qmB.isEligible('sambanova', 'gpt-oss-120b', FIXED_DAYTIME_IST);
    expect(sambaAfterReplace.eligible).toBe(false);
    expect(sambaAfterReplace.reason).toBe('Disabled (PAYMENT_REQUIRED)');

    const lastEv = qmB.getLastFailoverEvent();
    expect(lastEv?.fromProvider).toBe('gemini');
    expect(lastEv?.toProvider).toBe('groq');

    // Verify /api/llm/status reports durable postgres store and exposes zero credentials
    const { token, auth } = await createFreshAuthUser();
    createdUserIds.push(auth.userId);
    const app = await buildServer();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/llm/status',
        headers: {
          Authorization: `Bearer ${token}`,
          'x-api-key': 'gsk_ShouldNeverAppearInResponse',
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.quotaStore).toEqual({ kind: 'postgres', durable: true });
      expect(body.paidFallbackAllowed).toBe(false);
      expect(res.body).not.toContain('gsk_ShouldNeverAppearInResponse');
      const geminiDiag = body.providers.find((p: { providerId: string }) => p.providerId === 'gemini');
      expect(geminiDiag.lastResetSource).toBe('provider_reset_schedule');
    } finally {
      await app.close();
    }
  });

  it('Failover right after add_to_cart deduplicates identical retries, blocks changed-qty stacking, and permits intentional edit on next turn', async () => {
    const { auth } = await createFreshAuthUser();
    createdUserIds.push(auth.userId);

    const qm = new ProviderQuotaManager({
      store: new PostgresProviderQuotaStore(),
      persist: true,
    });
    const registry = [
      makeEntry('gemini', 'gemini-3.5-flash-lite'),
      makeEntry('groq', 'openai/gpt-oss-120b'),
    ];
    let fallbackSawCheckpoint = false;

    const modelFactory = (entry: ProviderEntry) => {
      if (entry.providerId === 'gemini') {
        return createScriptedMockModel('gemini', entry.modelId, (step) => {
          if (step === 0) {
            return [
              { type: 'stream-start', warnings: [] },
              {
                type: 'tool-call',
                toolCallId: 'gem_add_1',
                toolName: 'add_to_cart',
                input: JSON.stringify({ dishId: vegDishId, quantity: 1 }),
              },
              {
                type: 'finish',
                usage: makeUsage(20, 10),
                finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
              },
            ];
          }
          // Crash mid-stream right AFTER add_to_cart persisted to PostgreSQL!
          return [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'Added your item...' },
            {
              type: 'error',
              error: Object.assign(new Error('stream interrupted unexpectedly'), {
                statusCode: 503,
              }),
            },
          ];
        });
      }

      // Fallback Groq model sees checkpoint, tries both identical retry and changed-qty retry
      return createScriptedMockModel('groq', entry.modelId, (step, opts) => {
        if (step === 0) {
          fallbackSawCheckpoint = JSON.stringify(opts.prompt).includes('FAILOVER CHECKPOINT');
          return [
            { type: 'stream-start', warnings: [] },
            {
              type: 'tool-call',
              toolCallId: 'groq_retry_same',
              toolName: 'add_to_cart',
              input: JSON.stringify({ dishId: vegDishId, quantity: 1 }),
            },
            {
              type: 'tool-call',
              toolCallId: 'groq_retry_changed',
              toolName: 'add_to_cart',
              input: JSON.stringify({ dishId: vegDishId, quantity: 2 }),
            },
            {
              type: 'finish',
              usage: makeUsage(40, 20),
              finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
            },
          ];
        }
        return [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't2' },
          { type: 'text-delta', id: 't2', delta: 'Your cart has 1 item safely preserved.' },
          { type: 'text-end', id: 't2' },
          {
            type: 'finish',
            usage: makeUsage(50, 15),
            finishReason: { unified: 'stop', raw: 'stop' },
          },
        ];
      });
    };

    const turn1 = await runGenieTurn({
      auth,
      message: 'Add 1 veg dish to my cart',
      idempotencyKey: `idem-${randomUUID()}`,
      quotaManager: qm,
      providerRegistry: registry,
      modelFactory,
      now: FIXED_DAYTIME_IST,
    });

    expect(fallbackSawCheckpoint).toBe(true);
    expect(turn1.usage.provider).toBe('groq');
    expect(turn1.modelSwitches).toBe(1);

    // Cart quantity MUST remain 1 (NOT 2 from duplicate retry, NOT 3 from changed-qty retry!)
    const cartAfterTurn1 = await viewCart(auth);
    expect(cartAfterTurn1.itemCount).toBe(1);
    expect(cartAfterTurn1.items[0]?.quantity).toBe(1);

    // Verify traces recorded deduplicated + blocked anti-stacking guard
    expect(turn1.toolTraces.some((t) => t.toolName === 'add_to_cart' && t.deduplicated)).toBe(true);
    expect(
      turn1.toolTraces.some(
        (t) =>
          t.toolName === 'add_to_cart' &&
          t.status === 'blocked' &&
          t.summary.includes('DUPLICATE_MUTATION_BLOCKED'),
      ),
    ).toBe(true);

    // Verify crash-recovery across containers using the SAME idempotencyKey:
    // Persist an execution record directly without assistant message, then invoke runGenieTurn on fresh instance
    const crashIdemKey = `crash-${randomUUID()}`;
    const opStore = new PostgresToolExecutionStore();
    const { buildOperationId, buildToolInvocationKey, buildToolArgsHash } = await import('@twiggy/agent');
    const crashOpId = buildOperationId(turn1.conversationId, crashIdemKey);
    const invKey = buildToolInvocationKey('add_to_cart', { dishId: vegDishId, quantity: 1 });
    await opStore.save({
      userId: auth.userId,
      operationId: crashOpId,
      invocationKey: invKey,
      toolName: 'add_to_cart',
      dishKey: vegDishId,
      argsHash: buildToolArgsHash({ dishId: vegDishId, quantity: 1 }),
      args: { dishId: vegDishId, quantity: 1 },
      status: 'success',
      summary: 'Cart v1: 1 item(s)',
      result: cartAfterTurn1,
    });

    const turnCrashRetry = await runGenieTurn({
      auth,
      conversationId: turn1.conversationId,
      message: 'Add 1 veg dish to my cart',
      idempotencyKey: crashIdemKey,
      quotaManager: qm,
      providerRegistry: [makeEntry('groq', 'openai/gpt-oss-120b')],
      modelFactory: (entry) =>
        createScriptedMockModel('groq', entry.modelId, (step) =>
          step === 0
            ? [
                { type: 'stream-start', warnings: [] },
                {
                  type: 'tool-call',
                  toolCallId: 'c2_retry',
                  toolName: 'add_to_cart',
                  input: JSON.stringify({ dishId: vegDishId, quantity: 1 }),
                },
                {
                  type: 'finish',
                  usage: makeUsage(10, 5),
                  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                },
              ]
            : [
                { type: 'stream-start', warnings: [] },
                { type: 'text-start', id: 't3' },
                { type: 'text-delta', id: 't3', delta: 'Recovered without duplicate add.' },
                { type: 'text-end', id: 't3' },
                {
                  type: 'finish',
                  usage: makeUsage(10, 5),
                  finishReason: { unified: 'stop', raw: 'stop' },
                },
              ],
        ),
      now: FIXED_DAYTIME_IST,
    });
    expect(turnCrashRetry.toolTraces.some((t) => t.deduplicated)).toBe(true);
    expect((await viewCart(auth)).itemCount).toBe(1);

    // Turn 2 (intentional user quantity edit via update_cart_item) MUST SUCCEED!
    const turn2 = await runGenieTurn({
      auth,
      conversationId: turn1.conversationId,
      message: 'Make it two please',
      quotaManager: qm,
      providerRegistry: [makeEntry('groq', 'openai/gpt-oss-120b')],
      modelFactory: (entry) =>
        createScriptedMockModel('groq', entry.modelId, (step) =>
          step === 0
            ? [
                { type: 'stream-start', warnings: [] },
                {
                  type: 'tool-call',
                  toolCallId: 'turn2_upd',
                  toolName: 'update_cart_item',
                  input: JSON.stringify({ dishId: vegDishId, quantity: 2 }),
                },
                {
                  type: 'finish',
                  usage: makeUsage(15, 8),
                  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                },
              ]
            : [
                { type: 'stream-start', warnings: [] },
                { type: 'text-start', id: 't4' },
                { type: 'text-delta', id: 't4', delta: 'Updated quantity to 2.' },
                { type: 'text-end', id: 't4' },
                {
                  type: 'finish',
                  usage: makeUsage(15, 8),
                  finishReason: { unified: 'stop', raw: 'stop' },
                },
              ],
        ),
      now: FIXED_DAYTIME_IST,
    });
    expect(turn2.cart.items[0]?.quantity).toBe(2);
    expect((await viewCart(auth)).itemCount).toBe(2);
  });

  it('Failover during high-value (> ₹2,000) preview preserves exact confirmationId, enforces two-stage approval, and prevents duplicate placement', async () => {
    const { auth } = await createFreshAuthUser();
    createdUserIds.push(auth.userId);

    const qty = Math.max(10, Math.ceil(2200 / highValueUnitPrice));
    await addToCart(auth, { dishId: highValueDishId, quantity: qty }, FIXED_DAYTIME_IST);

    const qm = new ProviderQuotaManager({
      store: new PostgresProviderQuotaStore(),
      persist: true,
    });
    const registry = [
      makeEntry('gemini', 'gemini-3.5-flash-lite'),
      makeEntry('groq', 'openai/gpt-oss-120b'),
    ];

    const previewTurn = await runGenieTurn({
      auth,
      message: 'Preview my bulk order',
      quotaManager: qm,
      providerRegistry: registry,
      modelFactory: (entry) => {
        if (entry.providerId === 'gemini') {
          return createScriptedMockModel('gemini', entry.modelId, (step) => {
            if (step === 0) {
              return [
                { type: 'stream-start', warnings: [] },
                {
                  type: 'tool-call',
                  toolCallId: 'gem_prev_1',
                  toolName: 'preview_order',
                  input: JSON.stringify({}),
                },
                {
                  type: 'finish',
                  usage: makeUsage(20, 10),
                  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                },
              ];
            }
            return [
              { type: 'stream-start', warnings: [] },
              {
                type: 'error',
                error: Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { statusCode: 429 }),
              },
            ];
          });
        }

        // Fallback Groq retries preview_order at same cartVersion -> MUST reuse exact confirmationId!
        return createScriptedMockModel('groq', entry.modelId, (step) =>
          step === 0
            ? [
                { type: 'stream-start', warnings: [] },
                {
                  type: 'tool-call',
                  toolCallId: 'groq_prev_retry',
                  toolName: 'preview_order',
                  input: JSON.stringify({}),
                },
                {
                  type: 'finish',
                  usage: makeUsage(25, 10),
                  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                },
              ]
            : [
                { type: 'stream-start', warnings: [] },
                { type: 'text-start', id: 'tp' },
                {
                  type: 'text-delta',
                  id: 'tp',
                  delta: 'Your high-value preview is ready and requires secondary approval.',
                },
                { type: 'text-end', id: 'tp' },
                {
                  type: 'finish',
                  usage: makeUsage(25, 12),
                  finishReason: { unified: 'stop', raw: 'stop' },
                },
              ],
        );
      },
      now: FIXED_DAYTIME_IST,
    });

    expect(previewTurn.state).toBe('AWAITING_HIGH_VALUE_APPROVAL');
    expect(previewTurn.modelSwitches).toBe(1);
    expect(previewTurn.pendingPreview?.requiresHighValueApproval).toBe(true);
    expect(previewTurn.reply).toContain('2,000');

    // ONLY ONE OrderConfirmation row created despite provider failover retry!
    const confRows = await prisma.orderConfirmation.findMany({
      where: { userId: auth.userId },
    });
    expect(confRows).toHaveLength(1);
    const confirmationId = confRows[0]!.id;
    expect(previewTurn.pendingPreview?.confirmationId).toBe(confirmationId);
    expect(previewTurn.toolTraces.some((t) => t.toolName === 'preview_order' && t.deduplicated)).toBe(true);

    // Direct placement without secondary approval MUST be rejected
    await expect(
      placeOrder(auth, { confirmationId }, FIXED_DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'HIGH_VALUE_APPROVAL_REQUIRED' });

    // Stage 1: Explicit secondary high-value approval
    const hvTurn = await runGenieTurn({
      auth,
      conversationId: previewTurn.conversationId,
      message: '',
      action: 'APPROVE_HIGH_VALUE',
      now: FIXED_DAYTIME_IST,
    });
    expect(hvTurn.state).toBe('AWAITING_CONFIRMATION');
    expect(hvTurn.pendingPreview?.confirmationId).toBe(confirmationId);
    expect(hvTurn.pendingPreview?.highValueApproved).toBe(true);

    // Stage 2: Concurrent duplicate placement attempts -> EXACTLY 1 order created!
    const [r1, r2] = await Promise.allSettled([
      placeOrder(auth, { confirmationId }, FIXED_DAYTIME_IST),
      placeOrder(auth, { confirmationId }, FIXED_DAYTIME_IST),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const ordersInDb = await prisma.order.findMany({
      where: { userId: auth.userId },
    });
    expect(ordersInDb).toHaveLength(1);
    expect(ordersInDb[0]!.confirmationId).toBe(confirmationId);
  });
});
