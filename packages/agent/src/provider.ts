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

export function createLanguageModel(): {
  model: LanguageModel;
  config: LlmConfig;
} {
  const config = resolveLlmConfig();

  if (config.provider === 'gemini') {
    const apiKey =
      process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY || '';
    if (!apiKey) {
      throw new Error(
        'GEMINI_API_KEY is not configured. Set GEMINI_API_KEY in .env to run the Genie AI agent.',
      );
    }
    const google = createGoogleGenerativeAI({ apiKey });
    return {
      model: google(config.modelName),
      config,
    };
  }

  if (config.provider === 'groq') {
    const apiKey = process.env.GROQ_API_KEY || '';
    if (!apiKey) {
      throw new Error('GROQ_API_KEY is not configured.');
    }
    const groq = createOpenAI({
      apiKey,
      baseURL: 'https://api.groq.com/openai/v1',
    });
    return { model: groq(config.modelName), config };
  }

  if (config.provider === 'openrouter') {
    const apiKey = process.env.OPENROUTER_API_KEY || '';
    if (!apiKey) {
      throw new Error('OPENROUTER_API_KEY is not configured.');
    }
    const openrouter = createOpenAI({
      apiKey,
      baseURL: 'https://openrouter.ai/api/v1',
    });
    return { model: openrouter(config.modelName), config };
  }

  const openaiKey = process.env.OPENAI_API_KEY || '';
  if (!openaiKey) {
    throw new Error('OPENAI_API_KEY is not configured.');
  }
  const openai = createOpenAI({ apiKey: openaiKey });
  return { model: openai(config.modelName), config };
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
