import {
  ALL_PROVIDER_IDS,
  DEFAULT_PROVIDER_MODELS,
  PROVIDER_CAPABILITIES,
  PROVIDER_DISPLAY_NAMES,
  verifyFreeModelEligibility,
  type LlmProviderId,
  type ProviderCapabilities,
} from './capabilities.js';
import type { ProviderQuotaManager } from './quota-manager.js';

export interface ProviderEntry {
  providerId: LlmProviderId;
  displayName: string;
  modelId: string;
  baseURL: string | null;
  configured: boolean;
  freeTierEligible: boolean;
  freeTierReason: string;
  capabilities: ProviderCapabilities;
  inputCostPer1M: number | null;
  outputCostPer1M: number | null;
}

export interface ProviderDiagnosticItem {
  providerId: LlmProviderId;
  displayName: string;
  modelId: string;
  configured: boolean;
  freeTierEligible: boolean;
  freeTierReason: string;
  available: boolean;
  unavailableReason: string | null;
  healthState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  quotaExhausted: boolean;
  cooldownUntil: string | null;
  lastResetSource: string | null;
  requestsMade: number;
  dailyRequestsCount: number;
  rateLimitResponses: number;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
  remainingQuota: 'unknown';
  quotaUnit: ProviderCapabilities['quotaUnit'];
  freeTierNote: string;
  disabledConfigReason: 'AUTH_ERROR' | 'INVALID_MODEL' | 'PAYMENT_REQUIRED' | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailureCode: string | null;
}

export function resolveProviderApiKey(providerId: LlmProviderId): string {
  switch (providerId) {
    case 'gemini':
      return (
        process.env.GEMINI_API_KEY?.trim() ||
        process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() ||
        ''
      );
    case 'groq':
      return process.env.GROQ_API_KEY?.trim() || '';
    case 'cloudflare':
      return process.env.CLOUDFLARE_API_TOKEN?.trim() || '';
    case 'sambanova':
      return process.env.SAMBANOVA_API_KEY?.trim() || '';
    case 'openrouter':
      return process.env.OPENROUTER_API_KEY?.trim() || '';
  }
}

export function resolveProviderBaseUrl(providerId: LlmProviderId): string | null {
  switch (providerId) {
    case 'gemini':
      return null; // Official @ai-sdk/google handles Gemini endpoint
    case 'groq':
      return process.env.GROQ_BASE_URL?.trim() || 'https://api.groq.com/openai/v1';
    case 'cloudflare': {
      const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || '';
      if (!accountId) return null;
      return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1`;
    }
    case 'sambanova':
      return process.env.SAMBANOVA_BASE_URL?.trim() || 'https://api.sambanova.ai/v1';
    case 'openrouter':
      return process.env.OPENROUTER_BASE_URL?.trim() || 'https://openrouter.ai/api/v1';
  }
}

export function resolveProviderModel(providerId: LlmProviderId): string {
  const fromEnv =
    providerId === 'gemini'
      ? process.env.GEMINI_MODEL
      : providerId === 'groq'
        ? process.env.GROQ_MODEL
        : providerId === 'cloudflare'
          ? process.env.CLOUDFLARE_MODEL
          : providerId === 'sambanova'
            ? process.env.SAMBANOVA_MODEL
            : process.env.OPENROUTER_MODEL;
  return (fromEnv?.trim() || DEFAULT_PROVIDER_MODELS[providerId]).trim();
}

export function isProviderConfigured(providerId: LlmProviderId): boolean {
  const key = resolveProviderApiKey(providerId);
  if (!key || /^your_/i.test(key)) return false;
  if (providerId === 'cloudflare') {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || '';
    return Boolean(accountId && !/^your_/i.test(accountId));
  }
  return true;
}

export function resolveProviderOrder(): LlmProviderId[] {
  const rawOrder = process.env.LLM_PROVIDER_ORDER?.trim();
  const parsed: LlmProviderId[] = [];
  if (rawOrder) {
    for (const part of rawOrder.split(',')) {
      const clean = part.trim().toLowerCase() as LlmProviderId;
      if (ALL_PROVIDER_IDS.includes(clean) && !parsed.includes(clean)) {
        parsed.push(clean);
      }
    }
  }

  // Ensure LLM_PROVIDER is respected first if explicitly set and LLM_PROVIDER_ORDER omitted
  const primaryRaw = process.env.LLM_PROVIDER?.trim().toLowerCase() as LlmProviderId;
  if (parsed.length === 0) {
    if (ALL_PROVIDER_IDS.includes(primaryRaw)) {
      parsed.push(primaryRaw);
    }
    for (const id of ALL_PROVIDER_IDS) {
      if (!parsed.includes(id)) parsed.push(id);
    }
  } else {
    for (const id of ALL_PROVIDER_IDS) {
      if (!parsed.includes(id)) parsed.push(id);
    }
  }

  return parsed;
}

export function buildProviderRegistry(overrides?: {
  providerOverride?: LlmProviderId;
  modelOverride?: string;
}): ProviderEntry[] {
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

  const order = overrides?.providerOverride
    ? [overrides.providerOverride]
    : resolveProviderOrder();

  return order.map((providerId) => {
    const modelId =
      overrides?.providerOverride === providerId && overrides.modelOverride
        ? overrides.modelOverride.trim()
        : resolveProviderModel(providerId);
    const freeCheck = verifyFreeModelEligibility(providerId, modelId);

    return {
      providerId,
      displayName: PROVIDER_DISPLAY_NAMES[providerId],
      modelId,
      baseURL: resolveProviderBaseUrl(providerId),
      configured: isProviderConfigured(providerId),
      freeTierEligible: freeCheck.eligible,
      freeTierReason: freeCheck.reason,
      capabilities: PROVIDER_CAPABILITIES[providerId],
      inputCostPer1M: providerId === 'gemini' ? inputCostPer1M : null,
      outputCostPer1M: providerId === 'gemini' ? outputCostPer1M : null,
    };
  });
}

export function getSafeProviderDiagnostics(
  quotaManager: ProviderQuotaManager,
  now = new Date(),
): {
  providerOrder: LlmProviderId[];
  activeProvider: LlmProviderId | null;
  activeModel: string | null;
  paidFallbackAllowed: false;
  quotaStore: { kind: 'postgres' | 'file' | 'memory'; durable: boolean };
  providers: ProviderDiagnosticItem[];
  lastFailoverEvent: ReturnType<ProviderQuotaManager['getLastFailoverEvent']>;
} {
  const registry = buildProviderRegistry();
  const providers: ProviderDiagnosticItem[] = registry.map((entry) => {
    const st = quotaManager.getState(entry.providerId, entry.modelId, now);
    const elig = quotaManager.isEligible(entry.providerId, entry.modelId, now);

    let unavailableReason: string | null = null;
    if (!entry.configured) {
      unavailableReason = 'Credentials not configured';
    } else if (!entry.freeTierEligible) {
      unavailableReason = entry.freeTierReason;
    } else if (!elig.eligible) {
      unavailableReason = elig.reason;
    }

    return {
      providerId: entry.providerId,
      displayName: entry.displayName,
      modelId: entry.modelId,
      configured: entry.configured,
      freeTierEligible: entry.freeTierEligible,
      freeTierReason: entry.freeTierReason,
      available: entry.configured && entry.freeTierEligible && elig.eligible,
      unavailableReason,
      healthState: st.healthState,
      quotaExhausted: st.dailyQuotaExhausted,
      cooldownUntil: st.cooldownUntil,
      lastResetSource: st.lastResetSource,
      requestsMade: st.requestsMade,
      dailyRequestsCount: st.dailyRequestsCount,
      rateLimitResponses: st.rateLimitResponses,
      estimatedPromptTokens: st.estimatedPromptTokens,
      estimatedCompletionTokens: st.estimatedCompletionTokens,
      remainingQuota: 'unknown',
      quotaUnit: entry.capabilities.quotaUnit,
      freeTierNote: entry.capabilities.freeTierNote,
      disabledConfigReason: st.disabledConfigReason,
      lastSuccessAt: st.lastSuccessAt,
      lastFailureAt: st.lastFailureAt,
      lastFailureCode: st.lastFailureCode,
    };
  });

  const firstAvailable = providers.find((p) => p.available) ?? null;
  return {
    providerOrder: registry.map((r) => r.providerId),
    activeProvider: firstAvailable?.providerId ?? null,
    activeModel: firstAvailable?.modelId ?? null,
    paidFallbackAllowed: false,
    quotaStore: quotaManager.getStoreInfo(),
    providers,
    lastFailoverEvent: quotaManager.getLastFailoverEvent(),
  };
}

export async function getSafeProviderDiagnosticsAsync(
  quotaManager: ProviderQuotaManager,
  now = new Date(),
) {
  await quotaManager.syncFromStore();
  return getSafeProviderDiagnostics(quotaManager, now);
}
