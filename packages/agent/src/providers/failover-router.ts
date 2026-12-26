import type { LanguageModel, ModelMessage } from 'ai';
import type { LlmProviderId } from './capabilities.js';
import { classifyProviderError, redactUpstreamSecrets, type ClassifiedProviderError } from './error-classifier.js';
import { createModelForProviderEntry } from './factory.js';
import { ProviderHealthManager } from './health-manager.js';
import type { ProviderQuotaManager } from './quota-manager.js';
import { buildProviderRegistry, type ProviderEntry } from './registry.js';

export interface ExecutedToolCheckpoint {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: 'success' | 'error' | 'blocked';
  summary: string;
  result?: unknown;
}

export interface FailoverAttemptSummary {
  providerId: LlmProviderId;
  modelId: string;
  outcome: 'success' | 'skipped' | 'failed';
  errorKind?: string;
  latencyMs: number;
}

export interface FailoverSwitchEvent {
  fromProvider: LlmProviderId;
  fromModel: string;
  toProvider: LlmProviderId;
  toModel: string;
  reasonKind: string;
  switchCount: number;
  userMessage: string;
}

export interface FailoverExecutionResult {
  providerId: LlmProviderId;
  modelId: string;
  entry: ProviderEntry;
  replyText: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  ttftMs?: number;
  switchCount: number;
  attempts: FailoverAttemptSummary[];
}

export interface StreamRunOutput {
  replyText: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  ttftMs?: number;
}

export function buildToolCheckpointMessages(
  baseMessages: ModelMessage[],
  executedTools: ExecutedToolCheckpoint[],
  partialReply: string,
): ModelMessage[] {
  if (executedTools.length === 0 && !partialReply.trim()) {
    return baseMessages;
  }

  const lines: string[] = [
    '[FAILOVER CHECKPOINT — STATE ALREADY EXECUTED ON BACKEND]',
    'Another AI provider started this turn and encountered an error before finishing its reply.',
    'The following backend tools ALREADY ran and persisted their real state. DO NOT call any already-succeeded mutating tool again (especially add_to_cart, update_cart_item, clear_cart, place_order, cancel_order). Use these authoritative results directly to complete the customer-facing reply:',
  ];

  for (const t of executedTools) {
    lines.push(
      `- ${t.toolName} (${t.status}) | args=${JSON.stringify(t.args)} | summary=${t.summary} | result=${JSON.stringify(t.result ?? null).slice(0, 1200)}`,
    );
  }

  if (partialReply.trim()) {
    lines.push(
      `Previous provider streamed this partial draft before interrupting: "${redactUpstreamSecrets(partialReply.trim()).slice(0, 500)}" — provide a clean, complete final reply.`,
    );
  }

  return [
    ...baseMessages,
    {
      role: 'user',
      content: lines.join('\n'),
    },
  ];
}

export class AllProvidersExhaustedError extends Error {
  public readonly code = 'LLM_QUOTA_EXCEEDED';
  public readonly statusCode = 503;
  public readonly isDailyQuota = true;
  public readonly retryAfterSeconds: number | null;
  public readonly attempts: FailoverAttemptSummary[];

  constructor(
    message: string,
    attempts: FailoverAttemptSummary[],
    retryAfterSeconds: number | null,
  ) {
    super(message);
    this.name = 'AllProvidersExhaustedError';
    this.attempts = attempts;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Deterministic multi-provider failover router:
 * - Respects configurable LLM_PROVIDER_ORDER + health/circuit-breaker + free-tier allowlist.
 * - Never retries exhausted daily quotas or invalid keys blindly.
 * - Allows at most 1 short retry on transient 502/503/504 or tiny Retry-After (<= 5s).
 * - Preserves executed tool state across mid-turn failovers so side effects never duplicate.
 * - Never leaks upstream secrets or falls back to paid models.
 */
export async function executeWithProviderFailover(params: {
  baseMessages: ModelMessage[];
  executedTools: ExecutedToolCheckpoint[];
  quotaManager: ProviderQuotaManager;
  registry?: ProviderEntry[];
  providerOverride?: LlmProviderId;
  modelOverride?: string;
  conversationId?: string;
  abortSignal?: AbortSignal;
  onProviderSwitch?: (event: FailoverSwitchEvent) => void;
  onBeforeAttempt?: (entry: ProviderEntry, attemptIndex: number) => void;
  modelFactory?: (entry: ProviderEntry) => LanguageModel;
  executeAttempt: (ctx: {
    entry: ProviderEntry;
    model: LanguageModel;
    messages: ModelMessage[];
    isFailover: boolean;
  }) => Promise<StreamRunOutput>;
}): Promise<FailoverExecutionResult> {
  const healthManager = new ProviderHealthManager(params.quotaManager);
  // Always synchronize durable quota state (e.g. PostgreSQL) before picking providers
  // so replaced or horizontally scaled containers immediately respect active cooldowns.
  await params.quotaManager.syncFromStore();
  const registry =
    params.registry ??
    buildProviderRegistry({
      providerOverride: params.providerOverride,
      modelOverride: params.modelOverride,
    });
  const modelFactory = params.modelFactory ?? createModelForProviderEntry;

  const attempts: FailoverAttemptSummary[] = [];
  let switchCount = 0;
  let lastFailedEntry: ProviderEntry | null = null;
  let lastError: ClassifiedProviderError | null = null;
  let partialReplyAccumulated = '';
  let minRetryAfter: number | null = null;

  for (let i = 0; i < registry.length; i += 1) {
    const entry = registry[i]!;
    if (params.abortSignal?.aborted) {
      throw new Error('Aborted by client.');
    }

    if (!entry.configured) {
      attempts.push({
        providerId: entry.providerId,
        modelId: entry.modelId,
        outcome: 'skipped',
        errorKind: 'NOT_CONFIGURED',
        latencyMs: 0,
      });
      continue;
    }

    if (!entry.freeTierEligible) {
      attempts.push({
        providerId: entry.providerId,
        modelId: entry.modelId,
        outcome: 'skipped',
        errorKind: 'FREE_ELIGIBILITY_UNVERIFIED',
        latencyMs: 0,
      });
      continue;
    }

    const health = healthManager.check(entry.providerId, entry.modelId);
    if (!health.available) {
      attempts.push({
        providerId: entry.providerId,
        modelId: entry.modelId,
        outcome: 'skipped',
        errorKind: health.reason ?? 'COOLDOWN_ACTIVE',
        latencyMs: 0,
      });
      continue;
    }

    if (lastFailedEntry && lastError) {
      switchCount += 1;
      await params.quotaManager.recordFailoverAndPersist({
        fromProvider: lastFailedEntry.providerId,
        fromModel: lastFailedEntry.modelId,
        toProvider: entry.providerId,
        toModel: entry.modelId,
        reasonKind: lastError.kind,
        timestamp: new Date().toISOString(),
        conversationId: params.conversationId,
      });
      params.onProviderSwitch?.({
        fromProvider: lastFailedEntry.providerId,
        fromModel: lastFailedEntry.modelId,
        toProvider: entry.providerId,
        toModel: entry.modelId,
        reasonKind: lastError.kind,
        switchCount,
        userMessage:
          'Genie switched to an available AI provider so your conversation can continue.',
      });
    }

    const attemptMessages =
      lastFailedEntry !== null
        ? buildToolCheckpointMessages(
            params.baseMessages,
            params.executedTools,
            partialReplyAccumulated,
          )
        : params.baseMessages;

    // Try up to 2 times ONLY for transient 502/503/504 or tiny Retry-After (<= 5s)
    const maxSameProviderTries = 2;
    let model: LanguageModel;
    try {
      model = modelFactory(entry);
    } catch (initErr) {
      const classified = classifyProviderError(initErr, {
        providerId: entry.providerId,
        modelId: entry.modelId,
      });
      await healthManager.onFailureAsync(entry.providerId, entry.modelId, {
        kind: classified.kind,
        retryAfterSeconds: classified.retryAfterSeconds,
        resetSource: classified.resetSource,
        disableUntilReset: classified.disableUntilReset,
        disableConfig: classified.disableConfig,
      });
      lastFailedEntry = entry;
      lastError = classified;
      attempts.push({
        providerId: entry.providerId,
        modelId: entry.modelId,
        outcome: 'failed',
        errorKind: classified.kind,
        latencyMs: 0,
      });
      continue;
    }

    let movedToNextProvider = false;
    for (let tryNum = 0; tryNum < maxSameProviderTries; tryNum += 1) {
      const t0 = Date.now();
      const observedFailureEpoch = params.quotaManager.getState(
        entry.providerId,
        entry.modelId,
      ).failureEpoch;
      params.onBeforeAttempt?.(entry, i);
      try {
        const output = await params.executeAttempt({
          entry,
          model,
          messages: attemptMessages,
          isFailover: lastFailedEntry !== null,
        });
        await healthManager.onSuccessAsync(
          entry.providerId,
          entry.modelId,
          {
            promptTokens: output.promptTokens,
            completionTokens: output.completionTokens,
          },
          new Date(),
          observedFailureEpoch,
        );
        attempts.push({
          providerId: entry.providerId,
          modelId: entry.modelId,
          outcome: 'success',
          latencyMs: Date.now() - t0,
        });
        return {
          providerId: entry.providerId,
          modelId: entry.modelId,
          entry,
          replyText: output.replyText,
          promptTokens: output.promptTokens,
          completionTokens: output.completionTokens,
          totalTokens: output.totalTokens,
          ttftMs: output.ttftMs,
          switchCount,
          attempts,
        };
      } catch (err) {
        if (params.abortSignal?.aborted) {
          throw err;
        }
        const classified = classifyProviderError(err, {
          providerId: entry.providerId,
          modelId: entry.modelId,
          partialTextReceived: Boolean(
            (err as { partialText?: string })?.partialText?.trim(),
          ),
        });
        const pt = (err as { partialText?: string })?.partialText;
        if (pt && pt.trim()) {
          partialReplyAccumulated = pt.trim();
        }
        if (classified.retryAfterSeconds !== null) {
          minRetryAfter =
            minRetryAfter === null
              ? classified.retryAfterSeconds
              : Math.min(minRetryAfter, classified.retryAfterSeconds);
        }

        await healthManager.onFailureAsync(entry.providerId, entry.modelId, {
          kind: classified.kind,
          retryAfterSeconds: classified.retryAfterSeconds,
          resetSource: classified.resetSource,
          disableUntilReset: classified.disableUntilReset,
          disableConfig: classified.disableConfig,
        });
        attempts.push({
          providerId: entry.providerId,
          modelId: entry.modelId,
          outcome: 'failed',
          errorKind: classified.kind,
          latencyMs: Date.now() - t0,
        });
        lastError = classified;

        // Invalid request payload should NOT be blindly sprayed across every provider
        if (!classified.shouldFailover) {
          throw new AllProvidersExhaustedError(
            classified.userMessage,
            attempts,
            null,
          );
        }

        // Only perform 1 quick bounded retry on same provider for transient outage / tiny <= 5s wait
        const shouldRetrySame =
          tryNum === 0 &&
          classified.retryableSameProvider &&
          (classified.kind === 'TEMP_OUTAGE' ||
            (classified.retryAfterSeconds !== null && classified.retryAfterSeconds <= 5));
        if (shouldRetrySame) {
          const delayMs = Math.min(
            2000,
            classified.kind === 'RATE_LIMITED'
              ? (classified.retryAfterSeconds ?? 1) * 1000
              : 400,
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }

        lastFailedEntry = entry;
        movedToNextProvider = true;
        break;
      }
    }

    if (!movedToNextProvider) {
      lastFailedEntry = entry;
    }
  }

  const friendlyMsg =
    attempts.some((a) => a.outcome === 'failed') || attempts.some((a) => a.errorKind?.includes('quota') || a.errorKind?.includes('Cooldown'))
      ? 'All configured free AI providers are currently unavailable or have reached their free-tier limits. Your conversation, cart, and order preview have been safely preserved. Please try again shortly.'
      : 'No free AI provider is currently configured and eligible. Set GEMINI_API_KEY, GROQ_API_KEY, CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID, SAMBANOVA_API_KEY, or OPENROUTER_API_KEY (openrouter/free) in .env. Your conversation and cart have been preserved.';

  throw new AllProvidersExhaustedError(friendlyMsg, attempts, minRetryAfter);
}
