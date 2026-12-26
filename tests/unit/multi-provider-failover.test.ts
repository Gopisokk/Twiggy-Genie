import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LanguageModel } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AllProvidersExhaustedError,
  PROVIDER_CAPABILITIES,
  ProviderHealthManager,
  ProviderQuotaManager,
  buildProviderRegistry,
  classifyProviderError,
  executeWithProviderFailover,
  redactUpstreamSecrets,
  verifyFreeModelEligibility,
  type ExecutedToolCheckpoint,
  type LlmProviderId,
  type ProviderEntry,
} from '../../packages/agent/src/index.js';
import { createGenieTools } from '../../packages/agent/src/tools.js';

function fakeEntry(
  providerId: LlmProviderId,
  modelId: string,
  overrides?: Partial<ProviderEntry>,
): ProviderEntry {
  return {
    providerId,
    displayName: providerId,
    modelId,
    baseURL: providerId === 'gemini' ? null : `https://mock.${providerId}.example/v1`,
    configured: true,
    freeTierEligible: true,
    freeTierReason: 'test',
    capabilities: PROVIDER_CAPABILITIES[providerId],
    inputCostPer1M: null,
    outputCostPer1M: null,
    ...overrides,
  };
}

const dummyModel = {} as unknown as LanguageModel;
const dummyFactory = () => dummyModel;

const fullFiveRegistry = () => [
  fakeEntry('gemini', 'gemini-3.5-flash-lite'),
  fakeEntry('groq', 'openai/gpt-oss-120b'),
  fakeEntry('cloudflare', '@cf/google/gemma-4-26b-a4b-it'),
  fakeEntry('sambanova', 'gpt-oss-120b'),
  fakeEntry('openrouter', 'openrouter/free'),
];

const tempDirs: string[] = [];
function makeQuotaManager(persist = false): { qm: ProviderQuotaManager; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'twiggy-llm-qm-'));
  tempDirs.push(dir);
  const path = join(dir, 'quota-state.json');
  return { qm: new ProviderQuotaManager({ statePath: path, persist }), path };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Multi-Provider Free LLM Failover Engine (18 Scenarios)', () => {
  it('1. Gemini succeeds on primary without switching', async () => {
    const { qm } = makeQuotaManager();
    const res = await executeWithProviderFailover({
      baseMessages: [{ role: 'user', content: 'hi' }],
      executedTools: [],
      quotaManager: qm,
      registry: fullFiveRegistry(),
      modelFactory: dummyFactory,
      executeAttempt: async () => ({
        replyText: 'Hello from Gemini!',
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
      }),
    });
    expect(res.providerId).toBe('gemini');
    expect(res.switchCount).toBe(0);
    expect(res.replyText).toBe('Hello from Gemini!');
  });

  it('2. Gemini daily quota immediately triggers Groq with zero redundant retries', async () => {
    const { qm } = makeQuotaManager();
    const calls: string[] = [];
    const switches: string[] = [];
    const res = await executeWithProviderFailover({
      baseMessages: [{ role: 'user', content: 'veg lunch' }],
      executedTools: [],
      quotaManager: qm,
      registry: fullFiveRegistry(),
      modelFactory: dummyFactory,
      onProviderSwitch: (ev) => switches.push(`${ev.fromProvider}->${ev.toProvider}`),
      executeAttempt: async ({ entry }) => {
        calls.push(entry.providerId);
        if (entry.providerId === 'gemini') {
          const err = new Error('GenerateRequestsPerDay exceeded. Please retry in 17h31m0s.');
          (err as { statusCode?: number }).statusCode = 429;
          throw err;
        }
        return { replyText: 'Groq reply', promptTokens: 20, completionTokens: 10, totalTokens: 30 };
      },
    });
    expect(calls).toEqual(['gemini', 'groq']); // No blind retry of exhausted daily quota!
    expect(switches).toEqual(['gemini->groq']);
    expect(res.providerId).toBe('groq');
    expect(res.switchCount).toBe(1);
    expect(qm.getState('gemini', 'gemini-3.5-flash-lite').dailyQuotaExhausted).toBe(true);
  });

  it('3. Groq rate limit triggers Cloudflare Workers AI', async () => {
    const { qm } = makeQuotaManager();
    const res = await executeWithProviderFailover({
      baseMessages: [{ role: 'user', content: 'spicy' }],
      executedTools: [],
      quotaManager: qm,
      registry: fullFiveRegistry().slice(1),
      modelFactory: dummyFactory,
      executeAttempt: async ({ entry }) => {
        if (entry.providerId === 'groq') {
          const err = new Error('rate limit reached');
          (err as { statusCode?: number; responseHeaders?: Record<string, string> }).statusCode = 429;
          (err as { responseHeaders?: Record<string, string> }).responseHeaders = { 'retry-after': '45' };
          throw err;
        }
        return { replyText: 'Cloudflare Gemma reply', promptTokens: 10, completionTokens: 5, totalTokens: 15 };
      },
    });
    expect(res.providerId).toBe('cloudflare');
    expect(res.switchCount).toBe(1);
  });

  it('4. Cloudflare unavailable (503) triggers SambaNova after bounded retry', async () => {
    const { qm } = makeQuotaManager();
    const calls: string[] = [];
    const res = await executeWithProviderFailover({
      baseMessages: [{ role: 'user', content: 'dosa' }],
      executedTools: [],
      quotaManager: qm,
      registry: fullFiveRegistry().slice(2),
      modelFactory: dummyFactory,
      executeAttempt: async ({ entry }) => {
        calls.push(entry.providerId);
        if (entry.providerId === 'cloudflare') {
          const err = new Error('503 service unavailable');
          (err as { statusCode?: number }).statusCode = 503;
          throw err;
        }
        return { replyText: 'SambaNova reply', promptTokens: 10, completionTokens: 5, totalTokens: 15 };
      },
    });
    expect(calls).toEqual(['cloudflare', 'cloudflare', 'sambanova']); // 1 bounded transient retry
    expect(res.providerId).toBe('sambanova');
  });

  it('5. SambaNova failure triggers OpenRouter free route', async () => {
    const { qm } = makeQuotaManager();
    const res = await executeWithProviderFailover({
      baseMessages: [{ role: 'user', content: 'idli' }],
      executedTools: [],
      quotaManager: qm,
      registry: fullFiveRegistry().slice(3),
      modelFactory: dummyFactory,
      executeAttempt: async ({ entry }) => {
        if (entry.providerId === 'sambanova') {
          const err = new Error('502 bad gateway');
          (err as { statusCode?: number }).statusCode = 502;
          throw err;
        }
        return { replyText: 'OpenRouter free reply', promptTokens: 12, completionTokens: 6, totalTokens: 18 };
      },
    });
    expect(res.providerId).toBe('openrouter');
  });

  it('6. OpenRouter blocks paid models and returns graceful error if free route fails', async () => {
    expect(verifyFreeModelEligibility('openrouter', 'openai/gpt-4o').eligible).toBe(false);
    expect(verifyFreeModelEligibility('openrouter', 'anthropic/claude-sonnet-4').eligible).toBe(false);
    expect(verifyFreeModelEligibility('openrouter', 'openrouter/free').eligible).toBe(true);
    expect(verifyFreeModelEligibility('openrouter', 'meta-llama/llama-3.2-3b-instruct:free').eligible).toBe(true);

    const { qm } = makeQuotaManager();
    await expect(
      executeWithProviderFailover({
        baseMessages: [{ role: 'user', content: 'test' }],
        executedTools: [],
        quotaManager: qm,
        registry: [fakeEntry('openrouter', 'openrouter/free')],
        modelFactory: dummyFactory,
        executeAttempt: async () => {
          const err = new Error('503 no free capacity');
          (err as { statusCode?: number }).statusCode = 503;
          throw err;
        },
      }),
    ).rejects.toBeInstanceOf(AllProvidersExhaustedError);
  });

  it('7. All providers unavailable throws friendly AllProvidersExhaustedError', async () => {
    const { qm } = makeQuotaManager();
    await expect(
      executeWithProviderFailover({
        baseMessages: [{ role: 'user', content: 'biryani' }],
        executedTools: [],
        quotaManager: qm,
        registry: fullFiveRegistry(),
        modelFactory: dummyFactory,
        executeAttempt: async () => {
          const err = new Error('daily quota exceeded');
          (err as { statusCode?: number }).statusCode = 429;
          throw err;
        },
      }),
    ).rejects.toThrow(/All configured free AI providers are currently unavailable/);
  });

  it('8. Authentication failure (401) disables config without retrying key', async () => {
    const { qm } = makeQuotaManager();
    const calls: string[] = [];
    const res = await executeWithProviderFailover({
      baseMessages: [{ role: 'user', content: 'hi' }],
      executedTools: [],
      quotaManager: qm,
      registry: fullFiveRegistry(),
      modelFactory: dummyFactory,
      executeAttempt: async ({ entry }) => {
        calls.push(entry.providerId);
        if (entry.providerId === 'gemini') {
          const err = new Error('401 API_KEY_INVALID AIzaSySuperSecretKey1234567890');
          (err as { statusCode?: number }).statusCode = 401;
          throw err;
        }
        return { replyText: 'Fallback OK', promptTokens: 5, completionTokens: 5, totalTokens: 10 };
      },
    });
    expect(calls).toEqual(['gemini', 'groq']);
    expect(res.providerId).toBe('groq');
    expect(qm.getState('gemini', 'gemini-3.5-flash-lite').disabledConfigReason).toBe('AUTH_ERROR');
  });

  it('9. Invalid model (404) disables model config and switches provider', async () => {
    const { qm } = makeQuotaManager();
    await executeWithProviderFailover({
      baseMessages: [{ role: 'user', content: 'hi' }],
      executedTools: [],
      quotaManager: qm,
      registry: fullFiveRegistry().slice(0, 2),
      modelFactory: dummyFactory,
      executeAttempt: async ({ entry }) => {
        if (entry.providerId === 'gemini') {
          const err = new Error('model not found');
          (err as { statusCode?: number }).statusCode = 404;
          throw err;
        }
        return { replyText: 'OK', promptTokens: 1, completionTokens: 1, totalTokens: 2 };
      },
    });
    expect(qm.getState('gemini', 'gemini-3.5-flash-lite').disabledConfigReason).toBe('INVALID_MODEL');
  });

  it('10. Tool-call compatibility failure fails over to next provider', async () => {
    const { qm } = makeQuotaManager();
    const res = await executeWithProviderFailover({
      baseMessages: [{ role: 'user', content: 'search' }],
      executedTools: [],
      quotaManager: qm,
      registry: fullFiveRegistry().slice(0, 2),
      modelFactory: dummyFactory,
      executeAttempt: async ({ entry }) => {
        if (entry.providerId === 'gemini') {
          throw new Error('This model does not support tools');
        }
        return { replyText: 'Groq tool OK', promptTokens: 5, completionTokens: 5, totalTokens: 10 };
      },
    });
    expect(res.providerId).toBe('groq');
  });

  it('11 & 12. Interrupted stream & already-executed tool checkpoint handoff to fallback', async () => {
    const { qm } = makeQuotaManager();
    const checkpoints: ExecutedToolCheckpoint[] = [
      {
        toolCallId: 'call_1',
        toolName: 'add_to_cart',
        args: { dishId: 'D0001', quantity: 2 },
        status: 'success',
        summary: 'Cart v2: 2 item(s), subtotal ₹360',
        result: { version: 2, subtotal: 360 },
      },
    ];
    let seenFallbackPrompt = '';
    const res = await executeWithProviderFailover({
      baseMessages: [{ role: 'user', content: 'add two dosas' }],
      executedTools: checkpoints,
      quotaManager: qm,
      registry: fullFiveRegistry().slice(0, 2),
      modelFactory: dummyFactory,
      executeAttempt: async ({ entry, messages }) => {
        if (entry.providerId === 'gemini') {
          const err = new Error('stream closed unexpectedly');
          (err as { partialText?: string }).partialText = 'I added your dos';
          throw err;
        }
        seenFallbackPrompt = JSON.stringify(messages);
        return { replyText: 'Added 2 dosas (₹360). Want a preview?', promptTokens: 30, completionTokens: 10, totalTokens: 40 };
      },
    });
    expect(res.providerId).toBe('groq');
    expect(seenFallbackPrompt).toContain('FAILOVER CHECKPOINT');
    expect(seenFallbackPrompt).toContain('add_to_cart');
    expect(seenFallbackPrompt).toContain('360');
    expect(seenFallbackPrompt).toContain('I added your dos');
  });

  it('13 & 14. Idempotency ledger prevents duplicate add_to_cart and duplicate place_order', async () => {
    const ledger = new Map<string, { summary: string; result: unknown; toolCallId: string }>();
    const traces: Array<{ toolName: string; deduplicated?: boolean }> = [];
    // Populate ledger as if Provider A already executed add_to_cart and place_order before crashing
    const tools = createGenieTools({
      auth: {
        userId: 'u1',
        email: 'a@b.com',
        isEvalUser: true,
        sessionId: 's1',
        profile: {
          userId: 'u1',
          name: 'Test',
          address: null,
          city: 'Bengaluru',
          latitude: 12.9716,
          longitude: 77.5946,
          coordinateSource: 'CITY_CENTRE_FALLBACK',
          diet: 'veg',
          allergens: [],
          defaultBudget: 500,
          preferredLanguage: 'auto',
          memoryOptOut: false,
          enableContextualRecommendations: true,
          enableWeatherRecommendations: true,
        },
      },
      canPlaceOrderThisTurn: true,
      executedLedger: ledger,
      onToolTrace: (t) => traces.push({ toolName: t.toolName, deduplicated: t.deduplicated }),
    });

    const addKey = (await import('../../packages/agent/src/tools.js')).buildToolInvocationKey(
      'add_to_cart',
      { dishId: 'D0001', quantity: 2 },
    );
    const placeKey = (await import('../../packages/agent/src/tools.js')).buildToolInvocationKey(
      'place_order',
      { confirmationId: 'conf_existing_123' },
    );
    ledger.set(addKey, {
      toolCallId: 'orig_add',
      summary: 'Cart v2: 2 item(s), subtotal ₹360',
      result: { version: 2, subtotal: 360, itemCount: 2 },
    });
    ledger.set(placeKey, {
      toolCallId: 'orig_place',
      summary: 'Order ORD-123 placed (₹360)',
      result: { orderId: 'ORD-123', status: 'PLACED', subtotal: 360 },
    });

    const addTool = tools.add_to_cart as unknown as {
      execute: (args: unknown, opts: { toolCallId: string }) => Promise<{ subtotal: number }>;
    };
    const placeTool = tools.place_order as unknown as {
      execute: (args: unknown, opts: { toolCallId: string }) => Promise<{ orderId: string }>;
    };

    const addRes = await addTool.execute({ quantity: 2, dishId: 'D0001' }, { toolCallId: 'retry_add' });
    const placeRes = await placeTool.execute({ confirmationId: 'conf_existing_123' }, { toolCallId: 'retry_place' });
    expect(addRes.subtotal).toBe(360);
    expect(placeRes.orderId).toBe('ORD-123');
    expect(traces.every((t) => t.deduplicated === true)).toBe(true);
  });

  it('15 & 16. Invalid request (400) does not spray across all providers & secrets are redacted', () => {
    const err400 = new Error('malformed JSON schema Bearer sk-or-v1-secret1234567890 AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz gsk_SecretGroqToken123456');
    (err400 as { statusCode?: number }).statusCode = 400;
    const classified = classifyProviderError(err400, { providerId: 'gemini', modelId: 'gemini-3.5-flash-lite' });
    expect(classified.kind).toBe('INVALID_REQUEST');
    expect(classified.shouldFailover).toBe(false);

    const safe = redactUpstreamSecrets(err400.message);
    expect(safe).not.toContain('sk-or-v1-secret1234567890');
    expect(safe).not.toContain('AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz');
    expect(safe).not.toContain('gsk_SecretGroqToken123456');
  });

  it('17 & 18. Health recovers after cooldown expiry and persists active cooldown across restarts', () => {
    const { qm: qm1, path } = makeQuotaManager(true);
    const hm1 = new ProviderHealthManager(qm1);
    const t0 = new Date('2026-12-26T12:00:00Z');
    hm1.onFailure('gemini', 'gemini-3.5-flash-lite', {
      kind: 'DAILY_QUOTA_EXCEEDED',
      retryAfterSeconds: 3600,
      disableUntilReset: true,
    }, t0);
    expect(hm1.check('gemini', 'gemini-3.5-flash-lite', t0).available).toBe(false);

    // Simulate backend restart by constructing a brand-new manager from the same persisted file
    const qmRestarted = new ProviderQuotaManager({ statePath: path, persist: true });
    const hmRestarted = new ProviderHealthManager(qmRestarted);
    expect(
      hmRestarted.check('gemini', 'gemini-3.5-flash-lite', new Date('2026-12-26T12:15:00Z')).available,
    ).toBe(false);

    // After cooldown expires -> HALF_OPEN -> CLOSED on next success
    const tAfter = new Date('2026-12-26T13:05:00Z');
    const recoveredCheck = hmRestarted.check('gemini', 'gemini-3.5-flash-lite', tAfter);
    expect(recoveredCheck.available).toBe(true);
    expect(recoveredCheck.state).toBe('HALF_OPEN');

    hmRestarted.onSuccess('gemini', 'gemini-3.5-flash-lite', { promptTokens: 5, completionTokens: 5 }, tAfter);
    expect(hmRestarted.check('gemini', 'gemini-3.5-flash-lite', tAfter).state).toBe('CLOSED');

    // Registry respects LLM_PROVIDER_ORDER
    vi.stubEnv('LLM_PROVIDER_ORDER', 'groq,cloudflare,sambanova,openrouter,gemini');
    const reg = buildProviderRegistry();
    expect(reg.map((r) => r.providerId)).toEqual(['groq', 'cloudflare', 'sambanova', 'openrouter', 'gemini']);
    vi.unstubAllEnvs();
  });

  it('19. HTTP 402 PAYMENT_METHOD_REQUIRED disables provider immediately with zero retries and persists across restarts', async () => {
    const { qm, path } = makeQuotaManager(true);
    const calls: string[] = [];
    const sambaError = new Error(
      '{"error":{"balance_units":0,"billing_portal_url":"https://cloud.sambanova.ai/plans/billing","code":"PAYMENT_METHOD_REQUIRED","message":"A payment method is required."}}',
    );
    (sambaError as { statusCode?: number }).statusCode = 402;

    const classified = classifyProviderError(sambaError, {
      providerId: 'sambanova',
      modelId: 'gpt-oss-120b',
    });
    expect(classified.kind).toBe('PAYMENT_REQUIRED');
    expect(classified.disableConfig).toBe(true);
    expect(classified.retryableSameProvider).toBe(false);
    expect(classified.shouldFailover).toBe(true);
    expect(classified.userMessage).not.toContain('billing_portal_url');
    expect(classified.userMessage).not.toContain('cloud.sambanova.ai');

    const res = await executeWithProviderFailover({
      baseMessages: [{ role: 'user', content: 'paneer tikka' }],
      executedTools: [],
      quotaManager: qm,
      registry: fullFiveRegistry().slice(3), // sambanova -> openrouter
      modelFactory: dummyFactory,
      executeAttempt: async ({ entry }) => {
        calls.push(entry.providerId);
        if (entry.providerId === 'sambanova') {
          throw sambaError;
        }
        return {
          replyText: 'OpenRouter free fallback OK',
          promptTokens: 15,
          completionTokens: 8,
          totalTokens: 23,
        };
      },
    });

    expect(calls).toEqual(['sambanova', 'openrouter']);
    expect(res.providerId).toBe('openrouter');
    expect(res.switchCount).toBe(1);
    expect(qm.getState('sambanova', 'gpt-oss-120b').disabledConfigReason).toBe('PAYMENT_REQUIRED');

    // Simulate backend restart: disabled PAYMENT_REQUIRED config must stay disabled
    const qmRestarted = new ProviderQuotaManager({ statePath: path, persist: true });
    const elig = qmRestarted.isEligible('sambanova', 'gpt-oss-120b');
    expect(elig.eligible).toBe(false);
    expect(elig.reason).toBe('Disabled (PAYMENT_REQUIRED)');

    // Also verify message-only 402 detection when statusCode is missing
    const bodyOnlyErr = new Error('balance_units: 0 — PAYMENT_METHOD_REQUIRED');
    expect(classifyProviderError(bodyOnlyErr, { providerId: 'sambanova', modelId: 'gpt-oss-120b' }).kind).toBe(
      'PAYMENT_REQUIRED',
    );
  });
});
