import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';

export interface LlmConfig {
  provider: 'gemini' | 'openai' | 'groq' | 'openrouter';
  modelName: string;
  inputCostPer1M: number | null;
  outputCostPer1M: number | null;
}

export function resolveLlmConfig(): LlmConfig {
  const rawProvider = (process.env.LLM_PROVIDER ?? 'gemini').trim().toLowerCase();
  const provider: LlmConfig['provider'] =
    rawProvider === 'openai' || rawProvider === 'groq' || rawProvider === 'openrouter'
      ? rawProvider
      : 'gemini';

  const defaultModels: Record<LlmConfig['provider'], string> = {
    gemini: 'gemini-3.5-flash-lite',
    openai: 'gpt-4o-mini',
    groq: 'llama-3.3-70b-versatile',
    openrouter: 'google/gemini-3.5-flash-lite',
  };

  const envModel =
    provider === 'gemini'
      ? process.env.GEMINI_MODEL
      : provider === 'openai'
        ? process.env.OPENAI_MODEL
        : provider === 'groq'
          ? process.env.GROQ_MODEL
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

export function formatRetryDuration(seconds: number | null): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return 'shortly';
  if (seconds >= 3600) {
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
  }
  if (seconds >= 60) {
    const mins = Math.ceil(seconds / 60);
    return `${mins} min`;
  }
  return `${Math.ceil(seconds)}s`;
}

export function parseRetryAfterSeconds(err: unknown): number | null {
  const errObj = err as {
    responseHeaders?: Record<string, string | undefined>;
    lastError?: {
      responseHeaders?: Record<string, string | undefined>;
      responseBody?: string;
      message?: string;
    };
    responseBody?: string;
    message?: string;
  };
  const headerVal =
    errObj?.responseHeaders?.['retry-after'] ??
    errObj?.lastError?.responseHeaders?.['retry-after'];
  if (headerVal && Number.isFinite(Number(headerVal))) {
    return Math.max(1, Math.ceil(Number(headerVal)));
  }

  const text = [
    errObj?.message,
    errObj?.responseBody,
    errObj?.lastError?.message,
    errObj?.lastError?.responseBody,
    err instanceof Error ? err.message : String(err),
  ]
    .filter(Boolean)
    .join('\n');

  const retryDelayJson = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i.exec(text);
  if (retryDelayJson?.[1]) {
    return Math.max(1, Math.ceil(Number(retryDelayJson[1])));
  }

  const hmsMatch = /retry in\s+(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s/i.exec(text);
  if (hmsMatch) {
    const hrs = Number(hmsMatch[1] ?? 0);
    const mins = Number(hmsMatch[2] ?? 0);
    const secs = Number(hmsMatch[3] ?? 0);
    const total = hrs * 3600 + mins * 60 + secs;
    if (total > 0) return Math.ceil(total);
  }

  return null;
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

  const errObj = err as {
    statusCode?: number;
    responseBody?: string;
    lastError?: { statusCode?: number; responseBody?: string; message?: string };
  };
  const text = [
    err instanceof Error ? err.message : String(err),
    errObj?.responseBody,
    errObj?.lastError?.message,
    errObj?.lastError?.responseBody,
  ]
    .filter(Boolean)
    .join('\n');

  const statusCode = errObj?.statusCode ?? errObj?.lastError?.statusCode ?? 0;
  const retryAfterSeconds = parseRetryAfterSeconds(err);
  const modelLabel = config ? `${config.provider}/${config.modelName}` : 'the configured AI model';

  const isDailyQuota =
    /PerDay|per day|daily limit|GenerateRequestsPerDay/i.test(text) ||
    ((statusCode === 429 || /RESOURCE_EXHAUSTED|quota/i.test(text)) &&
      retryAfterSeconds !== null &&
      retryAfterSeconds > 300);

  if (isDailyQuota) {
    const waitLabel = formatRetryDuration(retryAfterSeconds);
    return {
      code: 'LLM_QUOTA_EXCEEDED',
      statusCode: 429,
      isDailyQuota: true,
      retryable: false,
      retryAfterSeconds,
      userMessage: `Daily Free Tier quota reached for ${modelLabel}. Please retry in ${waitLabel}, or configure an alternative free model/provider in .env (for example GEMINI_MODEL, LLM_FALLBACK_PROVIDER=groq with GROQ_API_KEY, or LLM_FALLBACK_MODEL). Your conversation and cart have been preserved.`,
    };
  }

  if (statusCode === 429 || /RESOURCE_EXHAUSTED|rate[- ]?limit|quota/i.test(text)) {
    const waitLabel = formatRetryDuration(retryAfterSeconds);
    return {
      code: 'LLM_RATE_LIMITED',
      statusCode: 429,
      isDailyQuota: false,
      retryable: true,
      retryAfterSeconds,
      userMessage: `Rate limit reached for ${modelLabel}. Please wait ${waitLabel} and retry. Your conversation and cart have been preserved.`,
    };
  }

  if (statusCode === 503 || statusCode === 502 || statusCode === 504 || /UNAVAILABLE|high demand/i.test(text)) {
    return {
      code: 'LLM_UNAVAILABLE',
      statusCode: 503,
      isDailyQuota: false,
      retryable: true,
      retryAfterSeconds: retryAfterSeconds ?? 15,
      userMessage: `${modelLabel} is temporarily busy. Please try again in a few moments. Your conversation and cart have been preserved.`,
    };
  }

  return {
    code: 'LLM_ERROR',
    statusCode: 500,
    isDailyQuota: false,
    retryable: false,
    retryAfterSeconds: null,
    userMessage: 'Genie could not reach the AI provider right now. Your conversation and cart have been preserved.',
  };
}

function defaultModelForProvider(provider: LlmConfig['provider']): string {
  const defaultModels: Record<LlmConfig['provider'], string> = {
    gemini: 'gemini-3.5-flash-lite',
    openai: 'gpt-4o-mini',
    groq: 'llama-3.3-70b-versatile',
    openrouter: 'google/gemini-3.5-flash-lite',
  };
  return defaultModels[provider];
}

function hasApiKeyForProvider(provider: LlmConfig['provider']): boolean {
  if (provider === 'gemini') {
    return Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY);
  }
  if (provider === 'groq') return Boolean(process.env.GROQ_API_KEY);
  if (provider === 'openrouter') return Boolean(process.env.OPENROUTER_API_KEY);
  return Boolean(process.env.OPENAI_API_KEY);
}

/**
 * Resolves an explicitly configured opt-in fallback model/provider ONLY when the
 * operator sets LLM_FALLBACK_PROVIDER or LLM_FALLBACK_MODEL (or GEMINI_FALLBACK_MODEL)
 * AND the corresponding API key exists in environment. Never silently selects a paid model.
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
    const apiKey =
      process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY || '';
    if (!apiKey) {
      throw new Error(
        'GEMINI_API_KEY is not configured. Set GEMINI_API_KEY in .env to run the Genie AI agent.',
      );
    }
    const google = createGoogleGenerativeAI({ apiKey });
    return { model: google(config.modelName), config };
  }

  if (config.provider === 'groq') {
    const apiKey = process.env.GROQ_API_KEY || '';
    if (!apiKey) throw new Error('GROQ_API_KEY is not configured.');
    const groq = createOpenAI({
      apiKey,
      baseURL: 'https://api.groq.com/openai/v1',
    });
    return { model: groq(config.modelName), config };
  }

  if (config.provider === 'openrouter') {
    const apiKey = process.env.OPENROUTER_API_KEY || '';
    if (!apiKey) throw new Error('OPENROUTER_API_KEY is not configured.');
    const openrouter = createOpenAI({
      apiKey,
      baseURL: 'https://openrouter.ai/api/v1',
    });
    return { model: openrouter(config.modelName), config };
  }

  const openaiKey = process.env.OPENAI_API_KEY || '';
  if (!openaiKey) throw new Error('OPENAI_API_KEY is not configured.');
  const openai = createOpenAI({ apiKey: openaiKey });
  return { model: openai(config.modelName), config };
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
