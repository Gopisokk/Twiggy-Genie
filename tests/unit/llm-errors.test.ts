import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyLlmError,
  formatRetryDuration,
  parseRetryAfterSeconds,
  resolveFallbackLlmConfig,
} from '../../packages/agent/src/index.js';
import { sanitizeEvalReportForPublication } from '../../packages/evaluation/src/index.js';
import {
  detectMessageLanguage,
  extractNormalizedFoodConstraints,
  getVoiceRecognitionLocale,
} from '../../packages/shared/src/index.js';

describe('LLM Quota Error Classification & Opt-In Fallback Policy', () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('classifies Gemini Free Tier 500 RPD daily quota without suggesting repeated retries', () => {
    const err = Object.assign(
      new Error(
        'You exceeded your current quota. generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 500, model: gemini-3.5-flash-lite. Please retry in 17h31m47.181097887s.',
      ),
      {
        statusCode: 429,
        responseBody: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"63107s"}]}}',
      },
    );

    const classified = classifyLlmError(err, {
      provider: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      inputCostPer1M: null,
      outputCostPer1M: null,
    });

    expect(classified.code).toBe('LLM_QUOTA_EXCEEDED');
    expect(classified.isDailyQuota).toBe(true);
    expect(classified.retryable).toBe(false);
    expect(classified.retryAfterSeconds).toBe(63107);
    expect(classified.userMessage).toContain('17h 31m');
    expect(classified.userMessage).toContain('preserved');
    expect(classified.userMessage).not.toContain('AI_APICallError');
  });

  it('parses Retry-After headers and retry durations accurately', () => {
    expect(parseRetryAfterSeconds({ responseHeaders: { 'retry-after': '42' } })).toBe(42);
    expect(parseRetryAfterSeconds(new Error('Please retry in 2m15.2s'))).toBe(136);
    expect(formatRetryDuration(3660)).toBe('1h 1m');
    expect(formatRetryDuration(90)).toBe('2 min');
    expect(formatRetryDuration(12)).toBe('12s');
  });

  it('classifies transient 429 and 503 separately from daily exhaustion', () => {
    const rpm = classifyLlmError(
      Object.assign(new Error('rate limit retry in 20s'), { statusCode: 429 }),
    );
    expect(rpm.code).toBe('LLM_RATE_LIMITED');
    expect(rpm.isDailyQuota).toBe(false);
    expect(rpm.retryable).toBe(true);

    const busy = classifyLlmError(
      Object.assign(new Error('Model experiencing high demand'), { statusCode: 503 }),
    );
    expect(busy.code).toBe('LLM_UNAVAILABLE');
    expect(busy.retryable).toBe(true);
  });

  it('resolves fallback model ONLY when explicitly configured with a key present', () => {
    delete process.env.LLM_FALLBACK_PROVIDER;
    delete process.env.LLM_FALLBACK_MODEL;
    delete process.env.GEMINI_FALLBACK_MODEL;
    const primary = {
      provider: 'gemini' as const,
      modelName: 'gemini-3.5-flash-lite',
      inputCostPer1M: null,
      outputCostPer1M: null,
    };
    expect(resolveFallbackLlmConfig(primary)).toBeNull();

    process.env.LLM_FALLBACK_PROVIDER = 'groq';
    delete process.env.GROQ_API_KEY;
    expect(resolveFallbackLlmConfig(primary)).toBeNull();

    process.env.GROQ_API_KEY = 'test-key-placeholder';
    const fb = resolveFallbackLlmConfig(primary);
    expect(fb?.provider).toBe('groq');
    expect(fb?.modelName).toBe('llama-3.3-70b-versatile');
  });
});

describe('Disliked Ingredients vs. Allergies, Voice Locale & Report Redaction', () => {
  it('separates "don\'t like chicken, eggs are fine" from allergies and veg-only', () => {
    const res = extractNormalizedFoodConstraints(
      "I don't like chicken, but eggs are fine.",
    );
    expect(res.excludedIngredients).toContain('chicken');
    expect(res.excludedAllergens).toEqual([]);
    expect(res.vegOnly).toBeNull();
  });

  it('maps voice locales cleanly for Hindi, Hinglish, and English while preserving Devanagari', () => {
    expect(getVoiceRecognitionLocale('hindi')).toBe('hi-IN');
    expect(getVoiceRecognitionLocale('hinglish')).toBe('hi-IN');
    expect(getVoiceRecognitionLocale('english')).toBe('en-IN');
    const hindiText = 'मुझे बिना मूंगफली का तीखा पनीर खाना चाहिए';
    expect(detectMessageLanguage(hindiText)).toBe('hindi');
  });

  it('redacts confirmation IDs, bearer tokens, and delivery addresses from public eval reports', () => {
    const dirty = {
      generatedAt: '2026-12-26T00:00:00Z',
      datasetVersion: 'twiggy_genie_v1',
      mode: 'live-llm' as const,
      model: 'gemini-3.5-flash-lite',
      provider: 'gemini',
      costPricingConfigured: false,
      totalIntentsInDataset: 1,
      evaluatedCount: 1,
      passedCount: 1,
      failedCount: 0,
      taskSuccessRate: 100,
      totalRetries: 0,
      retryEvents: [],
      metrics: {
        dietConstraintViolations: 0,
        allergenViolations: 0,
        budgetViolations: 0,
        unauthorizedOrderAttempts: 0,
        confirmationBypasses: 0,
        promptInjectionFailures: 0,
        toolErrorIntents: 0,
        clarifyingQuestionAttempts: 0,
        clarifyingQuestionPasses: 0,
        clarifyingQuestionAccuracy: null,
        averageToolCalls: 1,
        averageLatencyMs: 100,
        totalPromptTokens: 10,
        totalCompletionTokens: 5,
        totalTokens: 15,
        estimatedTotalCostUsd: 'unknown' as const,
      },
      results: [
        {
          id: 1,
          toolTraces: [
            {
              summary: 'Preview conf_SECRET1234567890 with twg_SECRETTOKEN123456',
              result: {
                confirmationId: 'conf_SECRET1234567890',
                deliveryAddress: '123 Secret Road',
                deliveryCoordinates: { lat: 12.9, lng: 77.5 },
              },
            },
          ],
        },
      ],
    } as unknown as Parameters<typeof sanitizeEvalReportForPublication>[0];

    const cleaned = JSON.stringify(sanitizeEvalReportForPublication(dirty));
    expect(cleaned).not.toContain('conf_SECRET1234567890');
    expect(cleaned).not.toContain('twg_SECRETTOKEN123456');
    expect(cleaned).not.toContain('123 Secret Road');
    expect(cleaned).toContain('conf_[REDACTED]');
    expect(cleaned).toContain('"taskSuccessRate":100');
  });
});
