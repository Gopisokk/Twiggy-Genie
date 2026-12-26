import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';
import {
  DEFAULT_PROVIDER_MODELS,
  type LlmProviderId,
} from './providers/capabilities.js';
import {
  classifyProviderError,
  formatRetryDuration,
  parseRetryAfterSeconds,
} from './providers/error-classifier.js';
import {
  resolveProviderApiKey,
  resolveProviderBaseUrl,
} from './providers/registry.js';

export { formatRetryDuration, parseRetryAfterSeconds };

export interface LlmConfig {
  provider: LlmProviderId | 'openai';
  modelName: string;
  inputCostPer1M: number | null;
  outputCostPer1M: number | null;
}

export function resolveLlmConfig(): LlmConfig {
  const rawProvider = (process.env.LLM_PROVIDER ?? 'gemini').trim().toLowerCase();
  const provider: LlmConfig['provider'] =
    rawProvider === 'openai' ||
    rawProvider === 'groq' ||
    rawProvider === 'openrouter' ||
    rawProvider === 'cloudflare' ||
    rawProvider === 'sambanova'
      ? rawProvider
      : 'gemini';

  const defaultModels: Record<LlmConfig['provider'], string> = {
    ...DEFAULT_PROVIDER_MODELS,
    openai: 'gpt-4o-mini',
  };

  const envModel =
    provider === 'gemini'
      ? process.env.GEMINI_MODEL
      : provider === 'openai'
        ? process.env.OPENAI_MODEL
        : provider === 'groq'
          ? process.env.GROQ_MODEL
          : provider === 'cloudflare'
            ? process.env.CLOUDFLARE_MODEL
            : provider === 'sambanova'
              ? process.env.SAMBANOVA_MODEL
              : process.env.OPENROUTER_MODEL;

  const modelName = (envModel ?? process.env.LLM_MODEL ?? defaultModels[provider]).trim();

  const inCostRaw = process.env.LLM_INPUT_COST_PER_1M;
  const outCostRaw = process.env.LLM_OUTPUT_COST_PER_1M;
  const inputCostPer1M =
    inCostRaw !== undefined && inCostRaw !== '' && Number.isFinite(Number(inCostRaw))
      ? Number(inCostRaw)
      : null;
  const outputCostPer1M =
    outCostRaw !== undefined && outCostRaw !== '' && Number.isFinite(Number(outCostRaw))
      ? Number(outCostRaw)
      : null;

  return {
    provider,
    modelName,
    inputCostPer1M,
    outputCostPer1M,
  };
}

export interface ClassifiedLlmError {
  code: 'LLM_QUOTA_EXCEEDED' | 'LLM_RATE_LIMITED' | 'LLM_UNAVAILABLE' | 'LLM_ERROR';
  statusCode: number;
  isDailyQuota: boolean;
  retryable: boolean;
  retryAfterSeconds: number | null;
  userMessage: string;
}

export class LlmQuotaError extends Error {
  public readonly code: ClassifiedLlmError['code'];
  public readonly statusCode: number;
  public readonly isDailyQuota: boolean;
  public readonly retryAfterSeconds: number | null;

  constructor(info: ClassifiedLlmError, options?: { cause?: unknown }) {
    super(info.userMessage, options);
    this.name = 'LlmQuotaError';
    this.code = info.code;
    this.statusCode = info.statusCode;
    this.isDailyQuota = info.isDailyQuota;
    this.retryAfterSeconds = info.retryAfterSeconds;
  }
}

export function classifyLlmError(err: unknown, config?: LlmConfig): ClassifiedLlmError {
  if (err instanceof LlmQuotaError) {
    return {
      code: err.code,
      statusCode: err.statusCode,
      isDailyQuota: err.isDailyQuota,
      retryable: !err.isDailyQuota,
      retryAfterSeconds: err.retryAfterSeconds,
      userMessage: err.message,
    };
  }

  const classified = classifyProviderError(err, {
    providerId:
      config && config.provider !== 'openai' ? config.provider : undefined,
    modelId: config?.modelName,
  });

  // Preserve clear hint mentioning LLM_PROVIDER_ORDER / alternative free providers on daily quota
  let userMessage = classified.userMessage;
  if (classified.isDailyQuota) {
    const modelLabel = config ? `${config.provider}/${config.modelName}` : 'the configured AI model';
    const waitLabel = formatRetryDuration(classified.retryAfterSeconds);
    userMessage = `Daily Free Tier quota reached for ${modelLabel}. Please retry in ${waitLabel}, or configure an alternative free model/provider in .env (for example LLM_PROVIDER_ORDER=gemini,groq,cloudflare,sambanova,openrouter or LLM_FALLBACK_PROVIDER=groq with GROQ_API_KEY). Your conversation and cart have been preserved.`;
  }

  return {
    code: classified.code,
    statusCode: classified.statusCode,
    isDailyQuota: classified.isDailyQuota,
    retryable: !classified.isDailyQuota && classified.shouldFailover,
    retryAfterSeconds: classified.retryAfterSeconds,
    userMessage,
  };
}

function defaultModelForProvider(provider: LlmConfig['provider']): string {
  const defaultModels: Record<LlmConfig['provider'], string> = {
    ...DEFAULT_PROVIDER_MODELS,
    openai: 'gpt-4o-mini',
  };
  return defaultModels[provider];
}

function hasApiKeyForProvider(provider: LlmConfig['provider']): boolean {
  if (provider === 'openai') return Boolean(process.env.OPENAI_API_KEY);
  const key = resolveProviderApiKey(provider);
  if (!key) return false;
  if (provider === 'cloudflare') {
    return Boolean(process.env.CLOUDFLARE_ACCOUNT_ID?.trim());
  }
  return true;
}

/**
 * Legacy helper retained for backward compatibility with existing callers/tests.
 * Multi-provider automatic failover now lives in providers/failover-router.ts.
 */
export function resolveFallbackLlmConfig(primary: LlmConfig): LlmConfig | null {
  const rawFallbackProvider = process.env.LLM_FALLBACK_PROVIDER?.trim().toLowerCase();
  const rawFallbackModel = (
    process.env.LLM_FALLBACK_MODEL ?? process.env.GEMINI_FALLBACK_MODEL
  )?.trim();

  if (!rawFallbackProvider && !rawFallbackModel) {
    return null;
  }

  const provider: LlmConfig['provider'] =
    rawFallbackProvider === 'openai' ||
    rawFallbackProvider === 'groq' ||
    rawFallbackProvider === 'openrouter' ||
    rawFallbackProvider === 'cloudflare' ||
    rawFallbackProvider === 'sambanova' ||
    rawFallbackProvider === 'gemini'
      ? rawFallbackProvider
      : primary.provider;

  if (!hasApiKeyForProvider(provider)) {
    return null;
  }

  const modelName = rawFallbackModel || defaultModelForProvider(provider);
  if (provider === primary.provider && modelName === primary.modelName) {
    return null;
  }

  return {
    provider,
    modelName,
    inputCostPer1M: null,
    outputCostPer1M: null,
  };
}

export function createLanguageModelFromConfig(config: LlmConfig): {
  model: LanguageModel;
  config: LlmConfig;
} {
  if (config.provider === 'gemini') {
    const apiKey = resolveProviderApiKey('gemini');
    if (!apiKey) {
      throw new Error(
        'GEMINI_API_KEY is not configured. Set GEMINI_API_KEY in .env to run the Genie AI agent.',
      );
    }
    const google = createGoogleGenerativeAI({ apiKey });
    return { model: google(config.modelName), config };
  }

  if (config.provider === 'openai') {
    const openaiKey = process.env.OPENAI_API_KEY || '';
    if (!openaiKey) throw new Error('OPENAI_API_KEY is not configured.');
    const openai = createOpenAI({ apiKey: openaiKey });
    return { model: openai.chat(config.modelName), config };
  }

  const apiKey = resolveProviderApiKey(config.provider);
  if (!apiKey) throw new Error(`${config.provider.toUpperCase()} API key is not configured.`);
  const baseURL = resolveProviderBaseUrl(config.provider);
  if (!baseURL) throw new Error(`${config.provider.toUpperCase()} baseURL is not configured.`);

  const client = createOpenAI({ apiKey, baseURL });
  return { model: client.chat(config.modelName), config };
}

export function createLanguageModel(): {
  model: LanguageModel;
  config: LlmConfig;
} {
  const config = resolveLlmConfig();
  return createLanguageModelFromConfig(config);
}

export function estimateCostUsd(
  promptTokens: number,
  completionTokens: number,
  config: LlmConfig,
): number | null {
  if (config.inputCostPer1M === null || config.outputCostPer1M === null) {
    return null;
  }
  const cost =
    (promptTokens / 1_000_000) * config.inputCostPer1M +
    (completionTokens / 1_000_000) * config.outputCostPer1M;
  return Number(cost.toFixed(6));
}
