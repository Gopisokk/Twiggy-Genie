import type { LlmProviderId } from './capabilities.js';
import type { ProviderErrorKind, QuotaResetSource } from './error-classifier.js';
import type { HealthState, ProviderQuotaManager } from './quota-manager.js';

export interface ProviderHealthSnapshot {
  providerId: LlmProviderId;
  modelId: string;
  state: HealthState;
  available: boolean;
  reason: string | null;
  consecutiveFailures: number;
  cooldownUntil: string | null;
}

/**
 * Circuit-breaker facade over ProviderQuotaManager so routing logic stays explicit
 * and unit-testable independently of network calls.
 */
export class ProviderHealthManager {
  constructor(private readonly quotaManager: ProviderQuotaManager) {}

  public check(
    providerId: LlmProviderId,
    modelId: string,
    now = new Date(),
  ): ProviderHealthSnapshot {
    const st = this.quotaManager.getState(providerId, modelId, now);
    const elig = this.quotaManager.isEligible(providerId, modelId, now);
    return {
      providerId,
      modelId,
      state: st.healthState,
      available: elig.eligible,
      reason: elig.reason,
      consecutiveFailures: st.consecutiveFailures,
      cooldownUntil: st.cooldownUntil,
    };
  }

  public onSuccess(
    providerId: LlmProviderId,
    modelId: string,
    usage?: { promptTokens?: number; completionTokens?: number },
    now = new Date(),
    expectedFailureEpoch?: number,
  ): void {
    this.quotaManager.recordSuccess(
      providerId,
      modelId,
      usage,
      now,
      expectedFailureEpoch,
    );
  }

  public async onSuccessAsync(
    providerId: LlmProviderId,
    modelId: string,
    usage?: { promptTokens?: number; completionTokens?: number },
    now = new Date(),
    expectedFailureEpoch?: number,
  ): Promise<void> {
    await this.quotaManager.recordSuccessAndPersist(
      providerId,
      modelId,
      usage,
      now,
      expectedFailureEpoch,
    );
  }

  public onFailure(
    providerId: LlmProviderId,
    modelId: string,
    info: {
      kind: ProviderErrorKind;
      retryAfterSeconds: number | null;
      resetSource?: QuotaResetSource | null;
      disableUntilReset?: boolean;
      disableConfig?: boolean;
    },
    now = new Date(),
  ): void {
    this.quotaManager.recordFailure(providerId, modelId, info, now);
  }

  public async onFailureAsync(
    providerId: LlmProviderId,
    modelId: string,
    info: {
      kind: ProviderErrorKind;
      retryAfterSeconds: number | null;
      resetSource?: QuotaResetSource | null;
      disableUntilReset?: boolean;
      disableConfig?: boolean;
    },
    now = new Date(),
  ): Promise<void> {
    await this.quotaManager.recordFailureAndPersist(providerId, modelId, info, now);
  }
}
