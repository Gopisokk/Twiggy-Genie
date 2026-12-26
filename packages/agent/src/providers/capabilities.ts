export type LlmProviderId =
  | 'gemini'
  | 'groq'
  | 'cloudflare'
  | 'sambanova'
  | 'openrouter';

export const ALL_PROVIDER_IDS: readonly LlmProviderId[] = [
  'gemini',
  'groq',
  'cloudflare',
  'sambanova',
  'openrouter',
] as const;

export interface ProviderCapabilities {
  supportsTools: boolean;
  supportsStreaming: boolean;
  supportsSystemPrompt: boolean;
  supportsStructuredToolArgs: boolean;
  quotaUnit: 'requests_and_tokens' | 'neurons_per_day' | 'mixed';
  freeTierNote: string;
}

export interface ProviderModelDescriptor {
  providerId: LlmProviderId;
  modelId: string;
  inputCostPer1M: number | null;
  outputCostPer1M: number | null;
  freeTierEligible: boolean;
  freeReason: string;
}

export const PROVIDER_DISPLAY_NAMES: Record<LlmProviderId, string> = {
  gemini: 'Google Gemini',
  groq: 'Groq Cloud',
  cloudflare: 'Cloudflare Workers AI',
  sambanova: 'SambaNova Cloud',
  openrouter: 'OpenRouter (Free Only)',
};

export const DEFAULT_PROVIDER_MODELS: Record<LlmProviderId, string> = {
  gemini: 'gemini-3.5-flash-lite',
  groq: 'openai/gpt-oss-120b',
  cloudflare: '@cf/google/gemma-4-26b-a4b-it',
  sambanova: 'gpt-oss-120b',
  openrouter: 'openrouter/free',
};

export const PROVIDER_CAPABILITIES: Record<LlmProviderId, ProviderCapabilities> = {
  gemini: {
    supportsTools: true,
    supportsStreaming: true,
    supportsSystemPrompt: true,
    supportsStructuredToolArgs: true,
    quotaUnit: 'requests_and_tokens',
    freeTierNote:
      'Google AI Studio Free Tier (for example 500 RPD on gemini-3.5-flash-lite; resets daily). Exact remaining quota is not exposed via API headers.',
  },
  groq: {
    supportsTools: true,
    supportsStreaming: true,
    supportsSystemPrompt: true,
    supportsStructuredToolArgs: true,
    quotaUnit: 'requests_and_tokens',
    freeTierNote:
      'GroqCloud Free Plan (org-level RPM/RPD/TPM/TPD limits vary by model; shared key powers whisper-large-v3-turbo STT).',
  },
  cloudflare: {
    supportsTools: true,
    supportsStreaming: true,
    supportsSystemPrompt: true,
    supportsStructuredToolArgs: true,
    quotaUnit: 'neurons_per_day',
    freeTierNote:
      'Cloudflare Workers AI Free Tier allocates 10,000 Neurons/day (NOT a fixed request count; tool-calling cost depends on model size & token volume).',
  },
  sambanova: {
    supportsTools: true,
    supportsStreaming: true,
    supportsSystemPrompt: true,
    supportsStructuredToolArgs: true,
    quotaUnit: 'requests_and_tokens',
    freeTierNote:
      'SambaNova Cloud (verify Console limits; accounts without balance may return HTTP 402 PAYMENT_METHOD_REQUIRED and are disabled automatically under the Free-Tier Only Policy).',
  },
  openrouter: {
    supportsTools: true,
    supportsStreaming: true,
    supportsSystemPrompt: true,
    supportsStructuredToolArgs: true,
    quotaUnit: 'requests_and_tokens',
    freeTierNote:
      'Strictly restricted to openrouter/free or models ending in :free. Paid model routes are hard-blocked.',
  },
};

/**
 * Explicit free-tier model allowlists.
 * Operators may extend via LLM_EXTRA_FREE_MODELS="provider:model,..." ONLY for verified free tiers.
 * OpenRouter NEVER permits non-:free models even if added to LLM_EXTRA_FREE_MODELS.
 */
export const FREE_MODEL_ALLOWLIST: Record<LlmProviderId, readonly string[]> = {
  gemini: [
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite',
  ],
  groq: [
    'openai/gpt-oss-120b',
    'openai/gpt-oss-20b',
    'qwen/qwen3.8-27b',
    'qwen/qwen3-32b',
    'llama-3.3-70b-versatile',
    'llama-3.1-8b-instant',
  ],
  cloudflare: [
    '@cf/google/gemma-4-26b-a4b-it',
    '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    '@cf/meta/llama-3.1-8b-instruct',
    '@cf/qwen/qwen2.5-coder-32b-instruct',
  ],
  sambanova: [
    'gpt-oss-120b',
    'Meta-Llama-3.3-70B-Instruct',
    'DeepSeek-R1-Distill-Llama-70B',
    'Qwen2.5-72B-Instruct',
  ],
  openrouter: ['openrouter/free'],
};

function parseExtraFreeModels(): Set<string> {
  const raw = process.env.LLM_EXTRA_FREE_MODELS?.trim() ?? '';
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/**
 * Checks whether a (providerId, modelId) pair satisfies the strict Free-Tier Only Policy.
 * Paid models and unverified OpenRouter routes are always rejected.
 */
export function verifyFreeModelEligibility(
  providerId: LlmProviderId,
  modelId: string,
): { eligible: boolean; reason: string } {
  const clean = modelId.trim();
  if (!clean) {
    return { eligible: false, reason: 'Model ID is empty.' };
  }

  // Hard invariant for OpenRouter: ONLY openrouter/free or explicit :free suffix!
  if (providerId === 'openrouter') {
    if (clean === 'openrouter/free' || clean.endsWith(':free')) {
      return {
        eligible: true,
        reason: 'Verified OpenRouter zero-cost route (openrouter/free or :free suffix).',
      };
    }
    return {
      eligible: false,
      reason: `Blocked non-free OpenRouter model "${clean}". Only "openrouter/free" or models ending in ":free" are allowed.`,
    };
  }

  const allowlist = FREE_MODEL_ALLOWLIST[providerId];
  if (allowlist.includes(clean)) {
    return {
      eligible: true,
      reason: `Model "${clean}" is in the built-in free-tier allowlist for ${providerId}.`,
    };
  }

  const extras = parseExtraFreeModels();
  if (extras.has(`${providerId}:${clean}`)) {
    return {
      eligible: true,
      reason: `Model "${clean}" was explicitly opted into LLM_EXTRA_FREE_MODELS for ${providerId}.`,
    };
  }

  return {
    eligible: false,
    reason: `Model "${clean}" is not in the free-tier allowlist for ${providerId}. Disabled to prevent accidental paid billing.`,
  };
}
