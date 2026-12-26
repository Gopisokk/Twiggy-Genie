import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { LanguageModel } from 'ai';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_CAPABILITIES,
  PostgresToolExecutionStore,
  ProviderQuotaManager,
  runGenieTurn,
  type LlmProviderId,
  type ProviderEntry,
} from '@twiggy/agent';
import {
  authenticateBearerToken,
  createEvalUserToken,
  viewCart,
  type AuthContext,
} from '@twiggy/commerce';
import { prisma } from '@twiggy/database';
import { computeOrderPricing } from '@twiggy/shared';
import { buildServer } from '../../apps/server/src/app.js';

const FIXED_DAYTIME_IST = new Date('2026-12-27T08:00:00.000Z'); // 13:30 IST

function makeEntry(providerId: LlmProviderId, modelId: string): ProviderEntry {
  return {
    providerId,
    displayName: providerId,
    modelId,
    baseURL: null,
    configured: true,
    freeTierEligible: true,
    freeTierReason: 'deterministic pr7 tester findings test',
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
  handler: (callIndex: number, options: { prompt: unknown }) => Array<Record<string, unknown>>,
): LanguageModel {
  let callIndex = 0;
  return {
    specificationVersion: 'v4',
    provider: 'gemini',
    modelId: 'mock-pr7-model',
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error('Not used');
    },
    doStream: async (options: { prompt: unknown }) => {
      const idx = callIndex;
      callIndex += 1;
      return { stream: streamParts(handler(idx, options)) };
    },
  } as unknown as LanguageModel;
}

function extractLastToolResult(options: { prompt: unknown }, toolName: string): unknown {
  const messages = Array.isArray(options.prompt) ? options.prompt : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as { role?: string; content?: unknown };
    if (msg.role === 'tool' && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        const p = part as {
          toolName?: string;
          output?: { value?: unknown };
          result?: unknown;
        };
        if (p.toolName === toolName) {
          return p.output?.value ?? p.result ?? p;
        }
      }
    }
  }
  return null;
}

async function createUser(opts: {
  diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg';
  budget?: number;
}): Promise<{ auth: AuthContext; token: string }> {
  const created = await createEvalUserToken({
    diet: opts.diet,
    allergens: [],
    city: 'Bengaluru',
    budget: opts.budget ?? 1000,
  });
  const auth = await authenticateBearerToken(`Bearer ${created.token}`);
  return { auth, token: created.token };
}

describe('[REAL-DB] PR #7 Tester Findings — Integration Regression Suite', () => {
  const createdUserIds: string[] = [];
  let vegDishId = '';
  let vegDishPrice = 0;
  let priceyVegDishId = '';

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_DAYTIME_IST);

    const dishes = await prisma.dish.findMany({
      where: {
        vegType: 'veg',
        restaurant: { originalId: 'R001', isOpen: true },
      },
      orderBy: { price: 'asc' },
    });
    expect(dishes.length).toBeGreaterThan(0);
    vegDishId = dishes[0]!.originalId;
    vegDishPrice = dishes[0]!.price;

    const pricey = await prisma.dish.findFirstOrThrow({
      where: {
        vegType: 'veg',
        price: { gte: 350, lte: 420 },
        restaurant: { city: 'Bengaluru', isOpen: true },
      },
      orderBy: { price: 'desc' },
    });
    priceyVegDishId = pricey.originalId;
  });

  afterAll(async () => {
    vi.useRealTimers();
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
  });

  it('Finding 2a: emits conversationId immediately before stream error and prevents duplicate add_to_cart on first-turn retry', async () => {
    const { auth } = await createUser({ diet: 'veg', budget: 2000 });
    createdUserIds.push(auth.userId);
    const quotaManager = new ProviderQuotaManager();
    const toolStore = new PostgresToolExecutionStore();
    const idemKey = `first_turn_${randomUUID()}`;

    const observedEvents: Array<{ kind: string; id?: string }> = [];
    let attempt1Failed = false;

    // Attempt 1: conversationId emitted -> add_to_cart commits -> stream crashes BEFORE assistant reply!
    await expect(
      runGenieTurn({
        auth,
        message: 'Add 1 dish to my cart',
        idempotencyKey: idemKey,
        quotaManager,
        toolExecutionStore: toolStore,
        providerRegistry: [makeEntry('gemini', 'mock-pr7-model')],
        modelFactory: () =>
          createScriptedMockModel((idx) => {
            if (idx === 0) {
              return [
                {
                  type: 'tool-call',
                  toolCallId: 'tc_first_add',
                  toolName: 'add_to_cart',
                  input: JSON.stringify({ dishId: vegDishId, quantity: 1 }),
                },
                {
                  type: 'finish',
                  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                  usage: makeUsage(),
                },
              ];
            }
            attempt1Failed = true;
            return [
              {
                type: 'error',
                error: new Error('Simulated mid-stream crash after add_to_cart'),
              },
            ];
          }),
        callbacks: {
          onConversationReady: (id) =>
            observedEvents.push({ kind: 'conversation', id }),
          onToolTrace: (t) => observedEvents.push({ kind: `trace:${t.toolName}` }),
        },
        now: FIXED_DAYTIME_IST,
      }),
    ).rejects.toThrow();

    expect(attempt1Failed).toBe(true);
    expect(observedEvents[0]?.kind).toBe('conversation');
    const createdConvId = observedEvents[0]!.id!;
    expect(createdConvId).toBeTruthy();
    expect(
      observedEvents.findIndex((e) => e.kind === 'conversation'),
    ).toBeLessThan(observedEvents.findIndex((e) => e.kind === 'trace:add_to_cart'));

    const cartAfterAttempt1 = await viewCart(auth);
    expect(cartAfterAttempt1.itemCount).toBe(1);

    // Attempt 2: retry WITH conversationId + SAME idempotencyKey -> cart MUST remain qty 1!
    const retryTurn = await runGenieTurn({
      auth,
      conversationId: createdConvId,
      message: 'Add 1 dish to my cart',
      idempotencyKey: idemKey,
      quotaManager,
      toolExecutionStore: toolStore,
      providerRegistry: [makeEntry('gemini', 'mock-pr7-model')],
      modelFactory: () =>
        createScriptedMockModel((idx) =>
          idx === 0
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'tc_retry_add',
                  toolName: 'add_to_cart',
                  input: JSON.stringify({ dishId: vegDishId, quantity: 1 }),
                },
                {
                  type: 'finish',
                  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                  usage: makeUsage(),
                },
              ]
            : [
                { type: 'text-start', id: 'ok1' },
                { type: 'text-delta', id: 'ok1', delta: 'Your item is already in your cart.' },
                { type: 'text-end', id: 'ok1' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: makeUsage(),
                },
              ],
        ),
      now: FIXED_DAYTIME_IST,
    });

    expect(retryTurn.conversationId).toBe(createdConvId);
    expect(retryTurn.cart.itemCount).toBe(1);
    const addTrace = retryTurn.toolTraces.find((t) => t.toolName === 'add_to_cart');
    expect(addTrace?.deduplicated).toBe(true);

    // User message must not be duplicated on retry
    const userMsgs = await prisma.conversationMessage.findMany({
      where: { conversationId: createdConvId, role: 'user' },
    });
    expect(userMsgs).toHaveLength(1);
  });

  it('Finding 2b: retry even WITHOUT conversationId (dropped SSE header) converges to same conversation & keeps qty 1, isolated per user', async () => {
    const { auth: userA } = await createUser({ diet: 'veg', budget: 2000 });
    const { auth: userB } = await createUser({ diet: 'veg', budget: 2000 });
    createdUserIds.push(userA.userId, userB.userId);
    const quotaManager = new ProviderQuotaManager();
    const sharedKey = `dropped_conv_${randomUUID()}`;

    const runFirstTurnCrash = async (auth: AuthContext) => {
      let convId = '';
      await expect(
        runGenieTurn({
          auth,
          message: 'Add 1 dish',
          idempotencyKey: sharedKey,
          quotaManager,
          providerRegistry: [makeEntry('gemini', 'mock-pr7-model')],
          modelFactory: () =>
            createScriptedMockModel((idx) =>
              idx === 0
                ? [
                    {
                      type: 'tool-call',
                      toolCallId: `tc_drop_${auth.userId.slice(0, 4)}`,
                      toolName: 'add_to_cart',
                      input: JSON.stringify({ dishId: vegDishId, quantity: 1 }),
                    },
                    {
                      type: 'finish',
                      finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                      usage: makeUsage(),
                    },
                  ]
                : [{ type: 'error', error: new Error('Dropped before done') }],
            ),
          callbacks: {
            onConversationReady: (id) => {
              convId = id;
            },
          },
          now: FIXED_DAYTIME_IST,
        }),
      ).rejects.toThrow();
      return convId;
    };

    const convA1 = await runFirstTurnCrash(userA);
    // Retry userA WITHOUT passing conversationId
    const retryA = await runGenieTurn({
      auth: userA,
      message: 'Add 1 dish',
      idempotencyKey: sharedKey,
      quotaManager,
      providerRegistry: [makeEntry('gemini', 'mock-pr7-model')],
      modelFactory: () =>
        createScriptedMockModel((idx) =>
          idx === 0
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'tc_drop_retry_a',
                  toolName: 'add_to_cart',
                  input: JSON.stringify({ dishId: vegDishId, quantity: 1 }),
                },
                {
                  type: 'finish',
                  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                  usage: makeUsage(),
                },
              ]
            : [
                { type: 'text-start', id: 'a' },
                { type: 'text-delta', id: 'a', delta: 'Recovered safely.' },
                { type: 'text-end', id: 'a' },
                { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: makeUsage() },
              ],
        ),
      now: FIXED_DAYTIME_IST,
    });
    expect(retryA.conversationId).toBe(convA1);
    expect(retryA.cart.itemCount).toBe(1);

    // User B with identical idempotencyKey MUST get an isolated conversation and their own cart item
    const convB = await runFirstTurnCrash(userB);
    expect(convB).not.toBe(convA1);
    expect((await viewCart(userB)).itemCount).toBe(1);
    expect((await viewCart(userA)).itemCount).toBe(1);
  });

  it('Finding 2c: two concurrent first-turn calls with undefined conversationId and same idempotencyKey converge atomically', async () => {
    const { auth } = await createUser({ diet: 'veg', budget: 2000 });
    createdUserIds.push(auth.userId);
    const quotaManager = new ProviderQuotaManager();
    const raceKey = `race_first_${randomUUID()}`;

    const makeRaceModel = () =>
      createScriptedMockModel((idx) =>
        idx === 0
          ? [
              {
                type: 'tool-call',
                toolCallId: `tc_race_${randomUUID().slice(0, 6)}`,
                toolName: 'add_to_cart',
                input: JSON.stringify({ dishId: vegDishId, quantity: 1 }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                usage: makeUsage(),
              },
            ]
          : [
              { type: 'text-start', id: 'r' },
              { type: 'text-delta', id: 'r', delta: 'Added 1 item.' },
              { type: 'text-end', id: 'r' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: makeUsage() },
            ],
      );

    const [r1, r2] = await Promise.all([
      runGenieTurn({
        auth,
        message: 'Add 1 item',
        idempotencyKey: raceKey,
        quotaManager,
        providerRegistry: [makeEntry('gemini', 'mock-pr7-model')],
        modelFactory: makeRaceModel,
        now: FIXED_DAYTIME_IST,
      }),
      runGenieTurn({
        auth,
        message: 'Add 1 item',
        idempotencyKey: raceKey,
        quotaManager,
        providerRegistry: [makeEntry('gemini', 'mock-pr7-model')],
        modelFactory: makeRaceModel,
        now: FIXED_DAYTIME_IST,
      }),
    ]);

    expect(r1.conversationId).toBe(r2.conversationId);
    expect((await viewCart(auth)).itemCount).toBe(1);
    const convCount = await prisma.conversation.count({
      where: { userId: auth.userId },
    });
    expect(convCount).toBe(1);
  });

  it('Finding 3: REST /api/cart and /api/orders/preview expose consistent subtotal, delivery, GST, and totalPayable', async () => {
    const { auth, token } = await createUser({ diet: 'veg', budget: 5000 });
    createdUserIds.push(auth.userId);
    const app = await buildServer();
    try {
      const addRes = await app.inject({
        method: 'POST',
        url: '/api/cart/items',
        headers: { Authorization: `Bearer ${token}` },
        payload: { dishId: vegDishId, quantity: 2 },
      });
      expect(addRes.statusCode).toBe(200);
      const expected = computeOrderPricing(vegDishPrice * 2);
      const cartBody = addRes.json().cart;
      expect(cartBody.subtotal).toBe(expected.subtotal);
      expect(cartBody.deliveryFee).toBe(expected.deliveryFee);
      expect(cartBody.taxRatePercent).toBe(expected.taxRatePercent);
      expect(cartBody.taxAmount).toBe(expected.taxAmount);
      expect(cartBody.totalPayable).toBe(expected.totalPayable);

      const prevRes = await app.inject({
        method: 'POST',
        url: '/api/orders/preview',
        headers: { Authorization: `Bearer ${token}` },
        payload: { enforceBudget: true },
      });
      expect(prevRes.statusCode).toBe(200);
      const prevBody = prevRes.json().preview;
      expect(prevBody.subtotal).toBe(expected.subtotal);
      expect(prevBody.deliveryFee).toBe(expected.deliveryFee);
      expect(prevBody.taxAmount).toBe(expected.taxAmount);
      expect(prevBody.totalPayable).toBe(expected.totalPayable);
    } finally {
      await app.close();
    }
  });

  it('Finding 4: exact follow-up "budget 1000" replaces ₹500 limit after raising budget was discussed', async () => {
    const { auth } = await createUser({ diet: 'nonveg', budget: 500 });
    createdUserIds.push(auth.userId);
    const quotaManager = new ProviderQuotaManager();

    // Turn 1: user sets veg + ₹500 budget; assistant asks if they want to raise their budget
    const t1 = await runGenieTurn({
      auth,
      message: 'Find vegetarian meals under ₹500',
      quotaManager,
      providerRegistry: [makeEntry('gemini', 'mock-pr7-model')],
      modelFactory: () =>
        createScriptedMockModel((idx) =>
          idx === 0
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'tc_b1',
                  toolName: 'search_restaurants',
                  input: JSON.stringify({ limit: 3 }),
                },
                {
                  type: 'finish',
                  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                  usage: makeUsage(),
                },
              ]
            : [
                { type: 'text-start', id: 'b1' },
                {
                  type: 'text-delta',
                  id: 'b1',
                  delta: 'Nothing fits both your dishes and ₹500 budget. Would you like to raise your budget?',
                },
                { type: 'text-end', id: 'b1' },
                { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: makeUsage() },
              ],
        ),
      now: FIXED_DAYTIME_IST,
    });

    // Turn 2: exact follow-up "budget 1000" -> MUST replace ₹500 with ₹1,000 while keeping vegOnly=true!
    let addToolResult: unknown = null;
    const t2 = await runGenieTurn({
      auth,
      conversationId: t1.conversationId,
      message: 'budget 1000',
      quotaManager,
      providerRegistry: [makeEntry('gemini', 'mock-pr7-model')],
      modelFactory: () =>
        createScriptedMockModel((idx, opts) => {
          if (idx === 0) {
            return [
              {
                type: 'tool-call',
                toolCallId: 'tc_b2',
                toolName: 'add_to_cart',
                input: JSON.stringify({ dishId: priceyVegDishId, quantity: 2 }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                usage: makeUsage(),
              },
            ];
          }
          addToolResult = extractLastToolResult(opts, 'add_to_cart');
          return [
            { type: 'text-start', id: 'b2' },
            { type: 'text-delta', id: 'b2', delta: 'Updated your budget to ₹1,000 and added 2 items.' },
            { type: 'text-end', id: 'b2' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: makeUsage() },
          ];
        }),
      now: FIXED_DAYTIME_IST,
    });

    expect((addToolResult as { ok?: boolean } | null)?.ok).not.toBe(false);
    expect(t2.cart.itemCount).toBe(2);
    expect(t2.cart.totalPayable).toBeGreaterThan(500);
    expect(t2.cart.totalPayable).toBeLessThanOrEqual(1000);

    const saved = await prisma.conversation.findUniqueOrThrow({
      where: { id: t1.conversationId },
    });
    const ctx = saved.context as {
      activeConstraints?: {
        vegOnly?: boolean;
        maxTotalBudgetInr?: number | null;
        budgetOverrideInr?: number | null;
      };
    };
    expect(ctx.activeConstraints?.vegOnly).toBe(true);
    expect(ctx.activeConstraints?.maxTotalBudgetInr).toBe(1000);
    expect(ctx.activeConstraints?.budgetOverrideInr).toBe(1000);
  });
});
