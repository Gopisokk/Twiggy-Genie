import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';
import {
  resolveProviderApiKey,
  resolveProviderBaseUrl,
  type ProviderEntry,
} from './registry.js';

/**
 * Instantiates an AI SDK v4 LanguageModel for any of the 5 free-tier providers.
 * CRITICAL: For all OpenAI-compatible providers (Groq, Cloudflare Workers AI,
 * SambaNova, OpenRouter), we explicitly call `.chat(modelId)` so requests target
 * `/chat/completions` instead of OpenAI's `/responses` API.
 */
export function createModelForProviderEntry(entry: ProviderEntry): LanguageModel {
  if (!entry.freeTierEligible) {
    throw new Error(
      `Free-tier policy blocked ${entry.providerId}/${entry.modelId}: ${entry.freeTierReason}`,
    );
  }

  const apiKey = resolveProviderApiKey(entry.providerId);
  if (!apiKey) {
    throw new Error(`API credentials missing for provider "${entry.providerId}".`);
  }

  if (entry.providerId === 'gemini') {
    const google = createGoogleGenerativeAI({ apiKey });
    return google(entry.modelId);
  }

  const baseURL = entry.baseURL ?? resolveProviderBaseUrl(entry.providerId);
  if (!baseURL) {
    throw new Error(`Base URL could not be resolved for provider "${entry.providerId}".`);
  }

  const headers: Record<string, string> = {};
  if (entry.providerId === 'openrouter') {
    headers['HTTP-Referer'] =
      process.env.PUBLIC_SERVER_URL?.trim() || 'https://github.com/Gopisokk/Twiggy-Genie';
    headers['X-Title'] = 'Twiggy Genie';
  }

  const client = createOpenAI({
    apiKey,
    baseURL,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  });

  // Always use Chat Completions API for Groq, Cloudflare, SambaNova, OpenRouter
  return client.chat(entry.modelId);
}
