import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { LlmProviderId } from './capabilities.js';
import type { ProviderErrorKind } from './error-classifier.js';

export type HealthState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface ProviderModelQuotaState {
  key: string; // `${providerId}::${modelId}`
  providerId: LlmProviderId;
  modelId: string;
  requestsMade: number;
  dailyRequestsDate: string; // YYYY-MM-DD UTC
  dailyRequestsCount: number;
  rateLimitResponses: number;
  dailyQuotaExhausted: boolean;
  cooldownUntil: string | null; // ISO timestamp
  lastRetryAfterSeconds: number | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailureCode: ProviderErrorKind | null;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
  healthState: HealthState;
  consecutiveFailures: number;
  disabledConfigReason: 'AUTH_ERROR' | 'INVALID_MODEL' | 'PAYMENT_REQUIRED' | null;
}

export interface FailoverEventRecord {
  fromProvider: LlmProviderId;
  fromModel: string;
  toProvider: LlmProviderId;
  toModel: string;
  reasonKind: ProviderErrorKind;
  timestamp: string;
  conversationId?: string;
}

interface PersistedQuotaFile {
  version: 1;
  updatedAt: string;
  models: Record<string, ProviderModelQuotaState>;
  lastFailoverEvent: FailoverEventRecord | null;
}

function modelKey(providerId: LlmProviderId, modelId: string): string {
  return `${providerId}::${modelId}`;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function getDailySafetyBudget(providerId: LlmProviderId): number | null {
  const envName = `LLM_DAILY_SAFETY_BUDGET_${providerId.toUpperCase()}`;
  const raw = process.env[envName];
  if (!raw || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function defaultStatePath(): string {
  const configured = process.env.LLM_QUOTA_STATE_PATH?.trim();
  if (configured) return resolve(configured);
  return resolve(process.cwd(), '.data', 'provider-quota-state.json');
}

function createEmptyEntry(
  providerId: LlmProviderId,
  modelId: string,
): ProviderModelQuotaState {
  return {
    key: modelKey(providerId, modelId),
    providerId,
    modelId,
    requestsMade: 0,
    dailyRequestsDate: todayUtc(),
    dailyRequestsCount: 0,
    rateLimitResponses: 0,
    dailyQuotaExhausted: false,
    cooldownUntil: null,
    lastRetryAfterSeconds: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastFailureCode: null,
    estimatedPromptTokens: 0,
    estimatedCompletionTokens: 0,
    healthState: 'CLOSED',
    consecutiveFailures: 0,
    disabledConfigReason: null,
  };
}

/**
 * Tracks non-secret usage, cooldowns, Retry-After windows, circuit-breaker health,
 * and failover events per (providerId, modelId). Persists cleanly across restarts.
 * Never claims exact remaining provider quotas when APIs do not expose them.
 */
export class ProviderQuotaManager {
  private readonly statePath: string;
  private readonly models = new Map<string, ProviderModelQuotaState>();
  private lastFailoverEvent: FailoverEventRecord | null = null;
  private readonly persistEnabled: boolean;

  constructor(options?: { statePath?: string; persist?: boolean }) {
    this.statePath = options?.statePath ?? defaultStatePath();
    this.persistEnabled = options?.persist ?? true;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.persistEnabled || !existsSync(this.statePath)) return;
    try {
      const raw = readFileSync(this.statePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<PersistedQuotaFile>;
      if (parsed.models && typeof parsed.models === 'object') {
        for (const [key, entry] of Object.entries(parsed.models)) {
          if (entry && typeof entry === 'object' && entry.providerId && entry.modelId) {
            this.models.set(key, entry);
          }
        }
      }
      if (parsed.lastFailoverEvent) {
        this.lastFailoverEvent = parsed.lastFailoverEvent;
      }
    } catch {
      // Corrupt state file must never break startup
    }
  }

  private saveToDisk(): void {
    if (!this.persistEnabled) return;
    try {
      const dir = dirname(this.statePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const payload: PersistedQuotaFile = {
        version: 1,
        updatedAt: new Date().toISOString(),
        models: Object.fromEntries(this.models.entries()),
        lastFailoverEvent: this.lastFailoverEvent,
      };
      const tmp = `${this.statePath}.tmp.${process.pid}`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
      renameSync(tmp, this.statePath);
    } catch {
      // Non-fatal persistence failure (read-only container fs etc.)
    }
  }

  public getState(
    providerId: LlmProviderId,
    modelId: string,
    now = new Date(),
  ): ProviderModelQuotaState {
    const key = modelKey(providerId, modelId);
    let entry = this.models.get(key);
    if (!entry) {
      entry = createEmptyEntry(providerId, modelId);
      this.models.set(key, entry);
    }

    const today = now.toISOString().slice(0, 10);
    if (entry.dailyRequestsDate !== today) {
      entry.dailyRequestsDate = today;
      entry.dailyRequestsCount = 0;
    }

    // Automatic recovery check when cooldown expires
    if (entry.cooldownUntil) {
      const cdTime = Date.parse(entry.cooldownUntil);
      if (Number.isFinite(cdTime) && now.getTime() >= cdTime) {
        entry.cooldownUntil = null;
        entry.dailyQuotaExhausted = false;
        if (entry.healthState === 'OPEN' && !entry.disabledConfigReason) {
          entry.healthState = 'HALF_OPEN';
        }
      }
    }

    return { ...entry };
  }

  public isEligible(
    providerId: LlmProviderId,
    modelId: string,
    now = new Date(),
  ): { eligible: boolean; reason: string | null } {
    const st = this.getState(providerId, modelId, now);
    if (st.disabledConfigReason) {
      return {
        eligible: false,
        reason: `Disabled (${st.disabledConfigReason})`,
      };
    }
    if (st.cooldownUntil && Date.parse(st.cooldownUntil) > now.getTime()) {
      return {
        eligible: false,
        reason: st.dailyQuotaExhausted
          ? `Daily quota exhausted until ${st.cooldownUntil}`
          : `Cooldown active until ${st.cooldownUntil}`,
      };
    }
    const budget = getDailySafetyBudget(providerId);
    if (budget !== null && st.dailyRequestsCount >= budget) {
      return {
        eligible: false,
        reason: `Local daily safety budget (${budget}) reached for ${providerId}`,
      };
    }
    return { eligible: true, reason: null };
  }

  public recordSuccess(
    providerId: LlmProviderId,
    modelId: string,
    usage?: { promptTokens?: number; completionTokens?: number },
    now = new Date(),
  ): void {
    const st = this.getState(providerId, modelId, now);
    const key = modelKey(providerId, modelId);
    const updated: ProviderModelQuotaState = {
      ...st,
      requestsMade: st.requestsMade + 1,
      dailyRequestsCount: st.dailyRequestsCount + 1,
      estimatedPromptTokens: st.estimatedPromptTokens + (usage?.promptTokens ?? 0),
      estimatedCompletionTokens:
        st.estimatedCompletionTokens + (usage?.completionTokens ?? 0),
      lastSuccessAt: now.toISOString(),
      dailyQuotaExhausted: false,
      cooldownUntil: null,
      consecutiveFailures: 0,
      healthState: 'CLOSED',
      disabledConfigReason: null,
    };
    this.models.set(key, updated);
    this.saveToDisk();
  }

  public recordFailure(
    providerId: LlmProviderId,
    modelId: string,
    info: {
      kind: ProviderErrorKind;
      retryAfterSeconds: number | null;
      disableUntilReset?: boolean;
      disableConfig?: boolean;
    },
    now = new Date(),
  ): void {
    const st = this.getState(providerId, modelId, now);
    const key = modelKey(providerId, modelId);
    const consecutiveFailures = st.consecutiveFailures + 1;

    let cooldownUntil = st.cooldownUntil;
    let dailyQuotaExhausted = st.dailyQuotaExhausted;
    let healthState: HealthState = st.healthState;
    let disabledConfigReason = st.disabledConfigReason;

    if (
      info.kind === 'AUTH_ERROR' ||
      info.kind === 'INVALID_MODEL' ||
      info.kind === 'PAYMENT_REQUIRED'
    ) {
      disabledConfigReason = info.kind;
      healthState = 'OPEN';
      cooldownUntil = null;
    } else if (info.kind === 'DAILY_QUOTA_EXCEEDED' || info.disableUntilReset) {
      dailyQuotaExhausted = true;
      const waitSec = info.retryAfterSeconds ?? 3600;
      cooldownUntil = new Date(now.getTime() + waitSec * 1000).toISOString();
      healthState = 'OPEN';
    } else if (info.kind === 'RATE_LIMITED') {
      const waitSec = info.retryAfterSeconds ?? 60;
      cooldownUntil = new Date(now.getTime() + waitSec * 1000).toISOString();
      healthState = 'OPEN';
    } else if (info.kind === 'TOOL_INCOMPATIBLE') {
      const waitSec = info.retryAfterSeconds ?? 300;
      cooldownUntil = new Date(now.getTime() + waitSec * 1000).toISOString();
      healthState = 'OPEN';
    } else if (
      info.kind === 'TEMP_OUTAGE' ||
      info.kind === 'STREAM_INTERRUPTED' ||
      info.kind === 'UNKNOWN'
    ) {
      // Circuit breaker opens after 2 consecutive transient failures (or explicit retryAfter)
      if (consecutiveFailures >= 2) {
        const waitSec = Math.min(300, (info.retryAfterSeconds ?? 30) * Math.min(consecutiveFailures, 4));
        cooldownUntil = new Date(now.getTime() + waitSec * 1000).toISOString();
        healthState = 'OPEN';
      }
    }

    const updated: ProviderModelQuotaState = {
      ...st,
      requestsMade: st.requestsMade + 1,
      dailyRequestsCount: st.dailyRequestsCount + 1,
      rateLimitResponses:
        st.rateLimitResponses +
        (info.kind === 'RATE_LIMITED' || info.kind === 'DAILY_QUOTA_EXCEEDED' ? 1 : 0),
      dailyQuotaExhausted,
      cooldownUntil,
      lastRetryAfterSeconds: info.retryAfterSeconds,
      lastFailureAt: now.toISOString(),
      lastFailureCode: info.kind,
      consecutiveFailures,
      healthState,
      disabledConfigReason,
    };
    this.models.set(key, updated);
    this.saveToDisk();
  }

  public recordFailover(event: FailoverEventRecord): void {
    this.lastFailoverEvent = event;
    this.saveToDisk();
  }

  public getLastFailoverEvent(): FailoverEventRecord | null {
    return this.lastFailoverEvent ? { ...this.lastFailoverEvent } : null;
  }

  public clearAllForTest(): void {
    this.models.clear();
    this.lastFailoverEvent = null;
    this.saveToDisk();
  }
}

let sharedQuotaManager: ProviderQuotaManager | null = null;
export function getSharedQuotaManager(): ProviderQuotaManager {
  if (!sharedQuotaManager) {
    sharedQuotaManager = new ProviderQuotaManager();
  }
  return sharedQuotaManager;
}
