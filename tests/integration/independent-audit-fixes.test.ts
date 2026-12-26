import 'dotenv/config';
import type { LanguageModel } from 'ai';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_CAPABILITIES,
  ProviderQuotaManager,
  createGenieTools,
  runGenieTurn,
  type LlmProviderId,
  type ProviderEntry,
} from '@twiggy/agent';
import {
  authenticateBearerToken,
  createEvalUserToken,
  searchRestaurants,
  type AuthContext,
} from '@twiggy/commerce';
import { prisma } from '@twiggy/database';

// Pin daytime 13:30 IST (08:00 UTC) so open-hours restaurants (e.g. R001) are open deterministically
const FIXED_DAYTIME_IST = new Date('2026-12-27T08:00:00.000Z');
// Pin early morning 03:45 IST (22:15 UTC prev day) for closed-hours test
const FIXED_CLOSED_IST = new Date('2026-12-26T22:15:00.000Z');

function makeEntry(providerId: LlmProviderId, modelId: string): ProviderEntry {
  return {
    providerId,
    displayName: providerId,
    modelId,
    baseURL: null,
    configured: true,
    freeTierEligible: true,
    freeTierReason: 'deterministic audit regression test',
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
    modelId: 'mock-audit-model',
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

async function createUser(opts: {
  diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg';
  allergens?: string[];
  city?: string;
  budget?: number;
}): Promise<AuthContext> {
  const created = await createEvalUserToken({
    diet: opts.diet,
    allergens: opts.allergens ?? [],
    city: opts.city ?? 'Bengaluru',
    budget: opts.budget ?? 500,
  });
  return authenticateBearerToken(`Bearer ${created.token}`);
}

function extractLastToolResult(options: { prompt: unknown }, toolName: string): unknown {
  const messages = Array.isArray(options.prompt) ? options.prompt : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as { role?: string; content?: unknown };
    if (msg.role === 'tool' && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        const p = part as {
          type?: string;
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

describe('[REAL-DB / MOCKED-LLM] Independent Audit Findings — Integration Regression Suite', () => {
  const createdUserIds: string[] = [];

  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_DAYTIME_IST);
  });

  afterAll(async () => {
    vi.useRealTimers();
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
  });

  it('Finding 1: enforces explicit vegetarian request inside backend search even on NONVEG profile when LLM omits vegOnly', async () => {
    const auth = await createUser({ diet: 'nonveg', budget: 1500 });
    createdUserIds.push(auth.userId);

    const quotaManager = new ProviderQuotaManager();
    let capturedSearchResult: {
      restaurants?: Array<{
        matchingDishes?: Array<{ vegType: string; name: string }>;
      }>;
    } | null = null;

    const mockModel = createScriptedMockModel((idx, options) => {
      if (idx === 0) {
        // LLM intentionally omits vegOnly: true despite user saying "vegetarian"
        return [
          {
            type: 'tool-call',
            toolCallId: 'tc_nonveg_to_veg',
            toolName: 'search_restaurants',
            input: JSON.stringify({ limit: 10 }),
          },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
            usage: makeUsage(),
          },
        ];
      }
      capturedSearchResult = extractLastToolResult(options, 'search_restaurants') as typeof capturedSearchResult;
      return [
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'Here are vegetarian dishes matching your request.' },
        { type: 'text-end', id: 't1' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: makeUsage(),
        },
      ];
    });

    const turn = await runGenieTurn({
      auth,
      message: 'Show me vegetarian dishes for lunch',
      quotaManager,
      providerRegistry: [makeEntry('gemini', 'mock-audit-model')],
      modelFactory: () => mockModel,
      now: FIXED_DAYTIME_IST,
    });

    expect(turn.toolTraces.length).toBeGreaterThanOrEqual(1);
    const allDishes = (capturedSearchResult?.restaurants ?? []).flatMap(
      (r) => r.matchingDishes ?? [],
    );
    expect(allDishes.length).toBeGreaterThan(0);
    expect(allDishes.every((d) => d.vegType === 'veg')).toBe(true);
  });

  it('Finding 2: two-person total budget filters dishes including delivery fee + GST and preview exposes full breakdown', async () => {
    const auth = await createUser({ diet: 'veg', budget: 5000 });
    createdUserIds.push(auth.userId);

    const searchRes = await searchRestaurants(
      auth,
      { limit: 15 },
      FIXED_DAYTIME_IST,
      {
        constraints: {
          excludedAllergens: [],
          excludedIngredients: [],
          maxTotalBudgetInr: 500,
          requestedQuantity: 2,
        },
      },
    );

    const allDishes = searchRes.restaurants.flatMap((r) => r.matchingDishes);
    expect(allDishes.length).toBeGreaterThan(0);
    for (const d of allDishes) {
      const subtotal = d.price * 2;
      const totalWithFees = subtotal + 30 + Math.round(subtotal * 0.05);
      expect(totalWithFees).toBeLessThanOrEqual(500);
    }

    // Verify full breakdown appears in cart + preview via tools
    const sampleDish = allDishes[0]!;
    const tools = createGenieTools({
      auth,
      canPlaceOrderThisTurn: false,
      turnConstraints: {
        excludedAllergens: [],
        excludedIngredients: [],
        maxTotalBudgetInr: 500,
        requestedQuantity: 2,
      },
      getNow: () => FIXED_DAYTIME_IST,
    });

    const addTool = tools.add_to_cart as unknown as {
      execute: (args: { dishId: string; quantity: number }, opts: { toolCallId: string }) => Promise<{
        subtotal: number;
        deliveryFee?: number;
        taxAmount?: number;
        totalPayable?: number;
      }>;
    };
    const previewTool = tools.preview_order as unknown as {
      execute: (args: { enforceBudget: boolean }, opts: { toolCallId: string }) => Promise<{
        subtotal: number;
        deliveryFee?: number;
        taxAmount?: number;
        totalPayable?: number;
      }>;
    };

    const cartOut = await addTool.execute(
      { dishId: sampleDish.id, quantity: 2 },
      { toolCallId: 'tc_add_2' },
    );
    expect(cartOut.subtotal).toBe(sampleDish.price * 2);
    expect(cartOut.deliveryFee).toBe(30);
    expect(cartOut.taxAmount).toBe(Math.round(cartOut.subtotal * 0.05));
    expect(cartOut.totalPayable).toBeLessThanOrEqual(500);

    const previewOut = await previewTool.execute(
      { enforceBudget: true },
      { toolCallId: 'tc_prev_2' },
    );
    expect(previewOut.totalPayable).toBe(cartOut.totalPayable);
    expect(previewOut.deliveryFee).toBe(30);
    expect(previewOut.taxAmount).toBe(cartOut.taxAmount);
  });

  it('Finding 3: persists constraints with empty cart and replaces ₹500 budget cap with explicit ₹1,000 increase', async () => {
    const auth = await createUser({ diet: 'nonveg', budget: 500 });
    createdUserIds.push(auth.userId);
    const quotaManager = new ProviderQuotaManager();

    // Find a veg dish where qty 2 exceeds ₹500 total (incl. delivery + GST) but fits comfortably under ₹1,000
    // (top Bengaluru veg dishes are ~₹409, so qty 2 = ₹818 + ₹30 + ₹41 = ₹889)
    const priceyDish = await prisma.dish.findFirst({
      where: {
        vegType: 'veg',
        price: { gte: 350, lte: 420 },
        restaurant: { city: 'Bengaluru', isOpen: true },
      },
      orderBy: { price: 'desc' },
      include: { restaurant: true },
    });
    expect(priceyDish).not.toBeNull();

    let turn2SearchResult: { restaurants?: Array<{ matchingDishes?: Array<{ price: number; vegType: string }> }> } | null = null;
    let turn3AddResult: unknown = null;

    const runMock = (handler: (idx: number, opts: { prompt: unknown }) => Array<Record<string, unknown>>) =>
      createScriptedMockModel(handler);

    // Turn 1: Set vegOnly + ₹500 budget (no cart items!)
    const t1 = await runGenieTurn({
      auth,
      message: 'Show me vegetarian food under ₹500',
      quotaManager,
      providerRegistry: [makeEntry('gemini', 'mock-audit-model')],
      modelFactory: () =>
        runMock((idx) =>
          idx === 0
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'tc_t1',
                  toolName: 'search_restaurants',
                  input: JSON.stringify({ limit: 5 }),
                },
                {
                  type: 'finish',
                  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                  usage: makeUsage(),
                },
              ]
            : [
                { type: 'text-start', id: 'a1' },
                { type: 'text-delta', id: 'a1', delta: 'Found veg options under ₹500.' },
                { type: 'text-end', id: 'a1' },
                { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: makeUsage() },
              ],
        ),
      now: FIXED_DAYTIME_IST,
    });
    expect(t1.cart.items.length).toBe(0);

    const savedConv1 = await prisma.conversation.findUniqueOrThrow({
      where: { id: t1.conversationId },
    });
    const ctx1 = savedConv1.context as {
      activeConstraints?: { vegOnly?: boolean; maxTotalBudgetInr?: number | null };
    };
    expect(ctx1.activeConstraints?.vegOnly).toBe(true);
    expect(ctx1.activeConstraints?.maxTotalBudgetInr).toBe(500);

    // Turn 2: Cart still empty; omit veg & budget in message AND tool args — constraints MUST persist!
    await runGenieTurn({
      auth,
      conversationId: t1.conversationId,
      message: 'Show me more options',
      quotaManager,
      providerRegistry: [makeEntry('gemini', 'mock-audit-model')],
      modelFactory: () =>
        runMock((idx, opts) => {
          if (idx === 0) {
            return [
              {
                type: 'tool-call',
                toolCallId: 'tc_t2',
                toolName: 'search_restaurants',
                input: JSON.stringify({ limit: 10 }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                usage: makeUsage(),
              },
            ];
          }
          turn2SearchResult = extractLastToolResult(opts, 'search_restaurants') as typeof turn2SearchResult;
          return [
            { type: 'text-start', id: 'a2' },
            { type: 'text-delta', id: 'a2', delta: 'More veg options within ₹500 total.' },
            { type: 'text-end', id: 'a2' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: makeUsage() },
          ];
        }),
      now: FIXED_DAYTIME_IST,
    });

    const t2Dishes = (turn2SearchResult?.restaurants ?? []).flatMap(
      (r) => r.matchingDishes ?? [],
    );
    expect(t2Dishes.length).toBeGreaterThan(0);
    expect(t2Dishes.every((d) => d.vegType === 'veg' && d.price <= 448)).toBe(true);

    // Turn 3: Increase budget explicitly to ₹1,000 — MUST replace ₹500 cap and allow qty 2 of pricey veg dish!
    const t3 = await runGenieTurn({
      auth,
      conversationId: t1.conversationId,
      message: 'Increase my budget to ₹1,000',
      quotaManager,
      providerRegistry: [makeEntry('gemini', 'mock-audit-model')],
      modelFactory: () =>
        runMock((idx, opts) => {
          if (idx === 0) {
            return [
              {
                type: 'tool-call',
                toolCallId: 'tc_t3_add',
                toolName: 'add_to_cart',
                input: JSON.stringify({ dishId: priceyDish!.originalId, quantity: 2 }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                usage: makeUsage(),
              },
            ];
          }
          turn3AddResult = extractLastToolResult(opts, 'add_to_cart');
          return [
            { type: 'text-start', id: 'a3' },
            { type: 'text-delta', id: 'a3', delta: 'Added your item under the new ₹1,000 budget.' },
            { type: 'text-end', id: 'a3' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: makeUsage() },
          ];
        }),
      now: FIXED_DAYTIME_IST,
    });

    expect((turn3AddResult as { ok?: boolean } | null)?.ok).not.toBe(false);
    expect(t3.cart.items).toHaveLength(1);
    expect(t3.cart.items[0]?.dishId).toBe(priceyDish!.originalId);
    expect(t3.cart.items[0]?.quantity).toBe(2);
    expect(t3.cart.totalPayable).toBeGreaterThan(500);
    expect(t3.cart.totalPayable).toBeLessThanOrEqual(1000);
    const savedConv3 = await prisma.conversation.findUniqueOrThrow({
      where: { id: t1.conversationId },
    });
    const ctx3 = savedConv3.context as {
      activeConstraints?: { vegOnly?: boolean; maxTotalBudgetInr?: number | null; budgetOverrideInr?: number | null };
    };
    expect(ctx3.activeConstraints?.vegOnly).toBe(true);
    expect(ctx3.activeConstraints?.maxTotalBudgetInr).toBe(1000);
    expect(ctx3.activeConstraints?.budgetOverrideInr).toBe(1000);
  });

  it('Finding 4: deduplicates identical search_restaurants calls and stops clarification loops on repeated yes/yeah replies', async () => {
    const auth = await createUser({ diet: 'veg', budget: 1000 });
    createdUserIds.push(auth.userId);
    const quotaManager = new ProviderQuotaManager();

    let modelCalls = 0;
    const turn1 = await runGenieTurn({
      auth,
      message: 'Show me two options to choose from',
      quotaManager,
      providerRegistry: [makeEntry('gemini', 'mock-audit-model')],
      modelFactory: () =>
        createScriptedMockModel((idx) => {
          modelCalls += 1;
          if (idx === 0) {
            return [
              {
                type: 'tool-call',
                toolCallId: 'tc_dup_1',
                toolName: 'search_restaurants',
                input: JSON.stringify({ query: 'dosa', limit: 2 }),
              },
              {
                type: 'tool-call',
                toolCallId: 'tc_dup_2',
                toolName: 'search_restaurants',
                input: JSON.stringify({ query: 'dosa', limit: 2 }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                usage: makeUsage(),
              },
            ];
          }
          return [
            { type: 'text-start', id: 'c1' },
            { type: 'text-delta', id: 'c1', delta: 'Which dosa option would you like to order?' },
            { type: 'text-end', id: 'c1' },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: makeUsage() },
          ];
        }),
      now: FIXED_DAYTIME_IST,
    });

    const searchTraces = turn1.toolTraces.filter((t) => t.toolName === 'search_restaurants');
    expect(searchTraces).toHaveLength(2);
    expect(searchTraces[1]?.deduplicated).toBe(true);
    const callsAfterTurn1 = modelCalls;

    // Turn 2: bare "yes" -> handled deterministically WITHOUT invoking LLM or repeating Turn 1 question verbatim
    const turn2 = await runGenieTurn({
      auth,
      conversationId: turn1.conversationId,
      message: 'yes',
      quotaManager,
      providerRegistry: [makeEntry('gemini', 'mock-audit-model')],
      modelFactory: () => {
        throw new Error('LLM should not be called for bare ambiguous yes reply');
      },
      now: FIXED_DAYTIME_IST,
    });
    expect(modelCalls).toBe(callsAfterTurn1);
    expect(turn2.reply).not.toBe(turn1.reply);
    expect(turn2.reply).toContain('1.');
    expect(turn2.usage.model).toBe('deterministic-clarification-guard');

    // Turn 3: repeated bare "yeah" -> varies wording and increments askedCount
    const turn3 = await runGenieTurn({
      auth,
      conversationId: turn1.conversationId,
      message: 'yeah',
      quotaManager,
      providerRegistry: [makeEntry('gemini', 'mock-audit-model')],
      modelFactory: () => {
        throw new Error('LLM should not be called for repeated bare yeah reply');
      },
      now: FIXED_DAYTIME_IST,
    });
    expect(turn3.reply).not.toBe(turn2.reply);
    expect(turn3.reply).toContain('1.');

    // Turn 4: bare "no" -> clears pendingClarification cleanly
    const turn4 = await runGenieTurn({
      auth,
      conversationId: turn1.conversationId,
      message: 'no',
      quotaManager,
      providerRegistry: [makeEntry('gemini', 'mock-audit-model')],
      modelFactory: () => {
        throw new Error('LLM should not be called for bare no reply');
      },
      now: FIXED_DAYTIME_IST,
    });
    expect(turn4.reply.toLowerCase()).toContain('skip');
    const savedConv4 = await prisma.conversation.findUniqueOrThrow({
      where: { id: turn1.conversationId },
    });
    expect(
      (savedConv4.context as { pendingClarification?: unknown }).pendingClarification,
    ).toBeNull();
  });

  it('Findings 5 & 6: distinguishes closed restaurants (with nextOpenTimeIst), unavailable dishes, and budget mismatches', async () => {
    const auth = await createUser({ diet: 'veg', budget: 5000 });
    createdUserIds.push(auth.userId);

    // Unavailable dish query during daytime
    const missingDishRes = await searchRestaurants(
      auth,
      { query: 'xyznonexistentdish999', limit: 5 },
      FIXED_DAYTIME_IST,
    );
    expect(missingDishRes.totalMatches).toBe(0);
    expect(missingDishRes.emptyReasonBreakdown?.unavailableDishQuery).toBe(true);
    expect(missingDishRes.searchHint).toContain('Unavailable dish');

    // Tight budget mismatch during daytime
    const tightBudgetRes = await searchRestaurants(
      auth,
      { maxDishPrice: 5, limit: 5 },
      FIXED_DAYTIME_IST,
    );
    expect(tightBudgetRes.totalMatches).toBe(0);
    expect(tightBudgetRes.emptyReasonBreakdown?.budgetMismatchCount).toBeGreaterThan(0);
    expect(tightBudgetRes.emptyReasonBreakdown?.lowestBudgetExceededPrice).toBeGreaterThan(5);
    expect(tightBudgetRes.searchHint).toContain('Budget mismatch');

    // Closed hours at 03:45 IST -> reports nextOpenTimeIst and no pre-order support
    const closedRes = await searchRestaurants(
      auth,
      { query: 'Chaat Hub 1', limit: 5 },
      FIXED_CLOSED_IST,
    );
    expect(closedRes.totalMatches).toBe(0);
    expect(closedRes.emptyReasonBreakdown?.closedRestaurants.length).toBeGreaterThan(0);
    expect(closedRes.emptyReasonBreakdown?.closedRestaurants[0]?.nextOpenTimeIst).toBeTruthy();
    expect(closedRes.searchHint).toContain('no pre-orders/scheduling');
  });
});
