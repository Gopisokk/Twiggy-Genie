import { prisma } from '@twiggy/database';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { LlmProviderId } from './capabilities.js';
import {
  resolveDailyQuotaCooldown,
  type ProviderErrorKind,
  type QuotaResetSource,
} from './error-classifier.js';

export type HealthState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';
export type DisabledConfigReason = 'AUTH_ERROR' | 'INVALID_MODEL' | 'PAYMENT_REQUIRED' | null;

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
  lastResetSource: QuotaResetSource | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailureCode: ProviderErrorKind | null;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
  healthState: HealthState;
  consecutiveFailures: number;
  disabledConfigReason: DisabledConfigReason;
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

export interface ProviderQuotaStore {
  readonly kind: 'postgres' | 'file' | 'memory';
  readonly durable: boolean;
  loadAll(): Promise<{
    models: ProviderModelQuotaState[];
    lastFailoverEvent: FailoverEventRecord | null;
  }>;
  upsertModel(state: ProviderModelQuotaState): Promise<void>;
  appendFailoverEvent(event: FailoverEventRecord): Promise<void>;
  clearAll?(): Promise<void>;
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
    lastResetSource: null,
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
 * Shared durable PostgreSQL store for multi-container and restart-safe cooldowns.
 * Uses monotonic cooldown merging on upsert so concurrent containers never shorten
 * another instance's active cooldown or erase disabled config reasons.
 */
export class PostgresProviderQuotaStore implements ProviderQuotaStore {
  public readonly kind = 'postgres' as const;
  public readonly durable = true;

  public async loadAll(): Promise<{
    models: ProviderModelQuotaState[];
    lastFailoverEvent: FailoverEventRecord | null;
  }> {
    const [rows, latestEvent] = await Promise.all([
      prisma.providerQuotaState.findMany(),
      prisma.providerFailoverEvent.findFirst({
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const models: ProviderModelQuotaState[] = rows.map((row) => ({
      key: row.key,
      providerId: row.providerId as LlmProviderId,
      modelId: row.modelId,
      requestsMade: row.requestsMade,
      dailyRequestsDate: row.dailyRequestsDate,
      dailyRequestsCount: row.dailyRequestsCount,
      rateLimitResponses: row.rateLimitResponses,
      dailyQuotaExhausted: row.dailyQuotaExhausted,
      cooldownUntil: row.cooldownUntil ? row.cooldownUntil.toISOString() : null,
      lastRetryAfterSeconds: row.lastRetryAfterSeconds,
      lastResetSource: (row.lastResetSource as QuotaResetSource | null) ?? null,
      lastSuccessAt: row.lastSuccessAt ? row.lastSuccessAt.toISOString() : null,
      lastFailureAt: row.lastFailureAt ? row.lastFailureAt.toISOString() : null,
      lastFailureCode: (row.lastFailureCode as ProviderErrorKind | null) ?? null,
      estimatedPromptTokens: row.estimatedPromptTokens,
      estimatedCompletionTokens: row.estimatedCompletionTokens,
      healthState: row.healthState as HealthState,
      consecutiveFailures: row.consecutiveFailures,
      disabledConfigReason: row.disabledConfigReason as DisabledConfigReason,
    }));

    const lastFailoverEvent: FailoverEventRecord | null = latestEvent
      ? {
          fromProvider: latestEvent.fromProvider as LlmProviderId,
          fromModel: latestEvent.fromModel,
          toProvider: latestEvent.toProvider as LlmProviderId,
          toModel: latestEvent.toModel,
          reasonKind: latestEvent.reasonKind as ProviderErrorKind,
          timestamp: latestEvent.createdAt.toISOString(),
          ...(latestEvent.conversationId
            ? { conversationId: latestEvent.conversationId }
            : {}),
        }
      : null;

    return { models, lastFailoverEvent };
  }

  public async upsertModel(state: ProviderModelQuotaState): Promise<void> {
    const cdDate = state.cooldownUntil ? new Date(state.cooldownUntil) : null;
    const succDate = state.lastSuccessAt ? new Date(state.lastSuccessAt) : null;
    const failDate = state.lastFailureAt ? new Date(state.lastFailureAt) : null;

    await prisma.$transaction(async (tx) => {
      const existing = await tx.providerQuotaState.findUnique({
        where: { key: state.key },
      });

      if (!existing) {
        await tx.providerQuotaState.create({
          data: {
            key: state.key,
            providerId: state.providerId,
            modelId: state.modelId,
            requestsMade: state.requestsMade,
            dailyRequestsDate: state.dailyRequestsDate,
            dailyRequestsCount: state.dailyRequestsCount,
            rateLimitResponses: state.rateLimitResponses,
            dailyQuotaExhausted: state.dailyQuotaExhausted,
            cooldownUntil: cdDate,
            lastRetryAfterSeconds: state.lastRetryAfterSeconds,
            lastResetSource: state.lastResetSource,
            lastSuccessAt: succDate,
            lastFailureAt: failDate,
            lastFailureCode: state.lastFailureCode,
            estimatedPromptTokens: state.estimatedPromptTokens,
            estimatedCompletionTokens: state.estimatedCompletionTokens,
            healthState: state.healthState,
            consecutiveFailures: state.consecutiveFailures,
            disabledConfigReason: state.disabledConfigReason,
          },
        });
        return;
      }

      // Monotonic safety: keep the furthest future cooldown unless this write is a fresh success clearing it
      const isFreshSuccess =
        state.healthState === 'CLOSED' &&
        !state.disabledConfigReason &&
        state.lastSuccessAt !== null &&
        (!existing.lastFailureAt ||
          new Date(state.lastSuccessAt).getTime() >= existing.lastFailureAt.getTime());

      const mergedCooldown = isFreshSuccess
        ? null
        : existing.cooldownUntil && cdDate
          ? existing.cooldownUntil.getTime() > cdDate.getTime()
            ? existing.cooldownUntil
            : cdDate
          : cdDate ?? existing.cooldownUntil;

      const mergedDisabled = isFreshSuccess
        ? null
        : state.disabledConfigReason ?? existing.disabledConfigReason;

      await tx.providerQuotaState.update({
        where: { key: state.key },
        data: {
          requestsMade: Math.max(existing.requestsMade, state.requestsMade),
          dailyRequestsDate:
            state.dailyRequestsDate >= existing.dailyRequestsDate
              ? state.dailyRequestsDate
              : existing.dailyRequestsDate,
          dailyRequestsCount:
            state.dailyRequestsDate > existing.dailyRequestsDate
              ? state.dailyRequestsCount
              : state.dailyRequestsDate === existing.dailyRequestsDate
                ? Math.max(existing.dailyRequestsCount, state.dailyRequestsCount)
                : existing.dailyRequestsCount,
          rateLimitResponses: Math.max(existing.rateLimitResponses, state.rateLimitResponses),
          dailyQuotaExhausted: isFreshSuccess
            ? false
            : state.dailyQuotaExhausted || existing.dailyQuotaExhausted,
          cooldownUntil: mergedCooldown,
          lastRetryAfterSeconds: state.lastRetryAfterSeconds ?? existing.lastRetryAfterSeconds,
          lastResetSource: state.lastResetSource ?? existing.lastResetSource,
          lastSuccessAt:
            succDate && (!existing.lastSuccessAt || succDate > existing.lastSuccessAt)
              ? succDate
              : existing.lastSuccessAt,
          lastFailureAt:
            failDate && (!existing.lastFailureAt || failDate > existing.lastFailureAt)
              ? failDate
              : existing.lastFailureAt,
          lastFailureCode: state.lastFailureCode ?? existing.lastFailureCode,
          estimatedPromptTokens: Math.max(
            existing.estimatedPromptTokens,
            state.estimatedPromptTokens,
          ),
          estimatedCompletionTokens: Math.max(
            existing.estimatedCompletionTokens,
            state.estimatedCompletionTokens,
          ),
          healthState: isFreshSuccess
            ? 'CLOSED'
            : mergedDisabled
              ? 'OPEN'
              : state.healthState,
          consecutiveFailures: isFreshSuccess
            ? 0
            : Math.max(existing.consecutiveFailures, state.consecutiveFailures),
          disabledConfigReason: mergedDisabled,
        },
      });
    });
  }

  public async appendFailoverEvent(event: FailoverEventRecord): Promise<void> {
    await prisma.providerFailoverEvent.create({
      data: {
        fromProvider: event.fromProvider,
        fromModel: event.fromModel,
        toProvider: event.toProvider,
        toModel: event.toModel,
        reasonKind: event.reasonKind,
        conversationId: event.conversationId ?? null,
        createdAt: new Date(event.timestamp),
      },
    });
  }

  public async clearAll(): Promise<void> {
    await Promise.all([
      prisma.providerQuotaState.deleteMany(),
      prisma.providerFailoverEvent.deleteMany(),
    ]);
  }
}

/**
 * Local JSON file store strictly for non-production development and unit tests.
 * NOT durable across container replacements or multi-replica deployments.
 */
export class FileProviderQuotaStore implements ProviderQuotaStore {
  public readonly kind = 'file' as const;
  public readonly durable = false;
  private cacheModels = new Map<string, ProviderModelQuotaState>();
  private lastEvent: FailoverEventRecord | null = null;

  constructor(private readonly statePath: string) {}

  public loadSync(): void {
    if (!existsSync(this.statePath)) return;
    try {
      const raw = readFileSync(this.statePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<PersistedQuotaFile>;
      if (parsed.models && typeof parsed.models === 'object') {
        for (const [key, entry] of Object.entries(parsed.models)) {
          if (entry && typeof entry === 'object' && entry.providerId && entry.modelId) {
            this.cacheModels.set(key, entry);
          }
        }
      }
      if (parsed.lastFailoverEvent) {
        this.lastEvent = parsed.lastFailoverEvent;
      }
    } catch {
      // Corrupt state file must never break startup
    }
  }

  public saveSync(
    models: Map<string, ProviderModelQuotaState>,
    lastFailoverEvent: FailoverEventRecord | null,
  ): void {
    try {
      const dir = dirname(this.statePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const payload: PersistedQuotaFile = {
        version: 1,
        updatedAt: new Date().toISOString(),
        models: Object.fromEntries(models.entries()),
        lastFailoverEvent,
      };
      const tmp = `${this.statePath}.tmp.${process.pid}`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
      renameSync(tmp, this.statePath);
    } catch {
      // Non-fatal in read-only dev filesystems
    }
  }

  public async loadAll(): Promise<{
    models: ProviderModelQuotaState[];
    lastFailoverEvent: FailoverEventRecord | null;
  }> {
    this.cacheModels.clear();
    this.lastEvent = null;
    this.loadSync();
    return {
      models: Array.from(this.cacheModels.values()),
      lastFailoverEvent: this.lastEvent,
    };
  }

  public async upsertModel(state: ProviderModelQuotaState): Promise<void> {
    this.cacheModels.set(state.key, { ...state });
    this.saveSync(this.cacheModels, this.lastEvent);
  }

  public async appendFailoverEvent(event: FailoverEventRecord): Promise<void> {
    this.lastEvent = { ...event };
    this.saveSync(this.cacheModels, this.lastEvent);
  }

  public async clearAll(): Promise<void> {
    this.cacheModels.clear();
    this.lastEvent = null;
    this.saveSync(this.cacheModels, null);
  }
}

/**
 * Resolves the configured quota store mode and enforces durable PostgreSQL
 * persistence in production unless explicitly overridden for isolated tests.
 */
export function resolveQuotaStoreConfig(): {
  mode: 'postgres' | 'file';
  durable: boolean;
  reason: string;
} {
  const explicit = process.env.LLM_QUOTA_STORE?.trim().toLowerCase();
  const isProd = process.env.NODE_ENV === 'production';
  const allowEphemeral = process.env.LLM_ALLOW_EPHEMERAL_QUOTA_STORE === 'true';
  const hasDbUrl = Boolean(process.env.DATABASE_URL?.trim());

  if (explicit === 'file') {
    if (isProd && !allowEphemeral) {
      throw new Error(
        'Ephemeral file quota store (LLM_QUOTA_STORE=file) is forbidden in production because cooldowns are lost on container replacement. Use LLM_QUOTA_STORE=postgres with DATABASE_URL (or set LLM_ALLOW_EPHEMERAL_QUOTA_STORE=true explicitly for single-container testing).',
      );
    }
    return {
      mode: 'file',
      durable: false,
      reason: 'Explicit local file store (non-durable across container replacement).',
    };
  }

  if (explicit === 'postgres' || hasDbUrl) {
    if (!hasDbUrl) {
      throw new Error(
        'LLM_QUOTA_STORE=postgres requires DATABASE_URL to be configured for durable shared cooldown persistence.',
      );
    }
    return {
      mode: 'postgres',
      durable: true,
      reason: 'Shared PostgreSQL store (durable across restarts and container replacements).',
    };
  }

  if (isProd && !allowEphemeral) {
    throw new Error(
      'Production deployment requires durable shared quota persistence (DATABASE_URL + PostgreSQL). Ephemeral local files are disabled by default.',
    );
  }

  return {
    mode: 'file',
    durable: false,
    reason: 'Local development fallback file store (DATABASE_URL not set).',
  };
}

/**
 * Tracks non-secret usage, cooldowns, provider reset windows, circuit-breaker health,
 * and failover events per (providerId, modelId).
 *
 * Production uses PostgreSQL (`PostgresProviderQuotaStore`) so cooldowns survive
 * restarts, container replacements, and multi-replica deployments.
 */
export class ProviderQuotaManager {
  private readonly statePath: string;
  private readonly models = new Map<string, ProviderModelQuotaState>();
  private lastFailoverEvent: FailoverEventRecord | null = null;
  private readonly persistEnabled: boolean;
  private readonly store: ProviderQuotaStore | null;
  private readonly fileStore: FileProviderQuotaStore | null;

  constructor(options?: {
    statePath?: string;
    persist?: boolean;
    store?: ProviderQuotaStore;
  }) {
    this.statePath = options?.statePath ?? defaultStatePath();
    this.persistEnabled = options?.persist ?? true;
    if (options?.store) {
      this.store = options.store;
      this.fileStore = options.store instanceof FileProviderQuotaStore ? options.store : null;
      if (this.fileStore) {
        this.loadFromFileSync();
      }
    } else if (this.persistEnabled) {
      this.fileStore = new FileProviderQuotaStore(this.statePath);
      this.store = this.fileStore;
      this.loadFromFileSync();
    } else {
      this.fileStore = null;
      this.store = null;
    }
  }

  public getStoreInfo(): { kind: 'postgres' | 'file' | 'memory'; durable: boolean } {
    if (!this.store) return { kind: 'memory', durable: false };
    return { kind: this.store.kind, durable: this.store.durable };
  }

  private loadFromFileSync(): void {
    if (!existsSync(this.statePath)) return;
    try {
      const raw = readFileSync(this.statePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<PersistedQuotaFile>;
      if (parsed.models && typeof parsed.models === 'object') {
        for (const [key, entry] of Object.entries(parsed.models)) {
          if (entry && typeof entry === 'object' && entry.providerId && entry.modelId) {
            this.models.set(key, {
              ...entry,
              lastResetSource: entry.lastResetSource ?? null,
            });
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

  private saveFileSync(): void {
    if (!this.fileStore || !this.persistEnabled) return;
    this.fileStore.saveSync(this.models, this.lastFailoverEvent);
  }

  /**
   * Synchronizes in-memory view from the backing durable store (e.g. PostgreSQL)
   * so newly started or replaced containers see every active cooldown immediately.
   */
  public async syncFromStore(): Promise<void> {
    if (!this.store || !this.persistEnabled) return;
    try {
      const loaded = await this.store.loadAll();
      // Merge durable rows carefully: remote store is authoritative across container replacements
      const seenKeys = new Set<string>();
      for (const remote of loaded.models) {
        seenKeys.add(remote.key);
        this.models.set(remote.key, {
          ...remote,
          lastResetSource: remote.lastResetSource ?? null,
        });
      }
      if (this.store.kind === 'postgres') {
        // Clear stale local entries removed from durable store (e.g. test reset or ops clear)
        for (const existingKey of Array.from(this.models.keys())) {
          if (!seenKeys.has(existingKey)) {
            this.models.delete(existingKey);
          }
        }
      }
      if (loaded.lastFailoverEvent) {
        this.lastFailoverEvent = loaded.lastFailoverEvent;
      }
    } catch {
      // Keep last known local cache if store read transiently fails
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

  private computeSuccessUpdate(
    providerId: LlmProviderId,
    modelId: string,
    usage: { promptTokens?: number; completionTokens?: number } | undefined,
    now: Date,
  ): ProviderModelQuotaState {
    const st = this.getState(providerId, modelId, now);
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
    this.models.set(updated.key, updated);
    return updated;
  }

  public recordSuccess(
    providerId: LlmProviderId,
    modelId: string,
    usage?: { promptTokens?: number; completionTokens?: number },
    now = new Date(),
  ): void {
    const updated = this.computeSuccessUpdate(providerId, modelId, usage, now);
    if (this.fileStore) {
      this.saveFileSync();
    } else if (this.store && this.persistEnabled) {
      void this.store.upsertModel(updated).catch(() => undefined);
    }
  }

  public async recordSuccessAndPersist(
    providerId: LlmProviderId,
    modelId: string,
    usage?: { promptTokens?: number; completionTokens?: number },
    now = new Date(),
  ): Promise<void> {
    const updated = this.computeSuccessUpdate(providerId, modelId, usage, now);
    if (this.fileStore) {
      this.saveFileSync();
    } else if (this.store && this.persistEnabled) {
      await this.store.upsertModel(updated);
    }
  }

  private computeFailureUpdate(
    providerId: LlmProviderId,
    modelId: string,
    info: {
      kind: ProviderErrorKind;
      retryAfterSeconds: number | null;
      resetSource?: QuotaResetSource | null;
      disableUntilReset?: boolean;
      disableConfig?: boolean;
    },
    now: Date,
  ): ProviderModelQuotaState {
    const st = this.getState(providerId, modelId, now);
    const consecutiveFailures = st.consecutiveFailures + 1;

    let cooldownUntil = st.cooldownUntil;
    let dailyQuotaExhausted = st.dailyQuotaExhausted;
    let healthState: HealthState = st.healthState;
    let disabledConfigReason = st.disabledConfigReason;
    let lastRetryAfterSeconds = info.retryAfterSeconds;
    let lastResetSource: QuotaResetSource | null = info.resetSource ?? st.lastResetSource;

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
      const resolved = resolveDailyQuotaCooldown(
        providerId,
        {
          seconds: info.retryAfterSeconds,
          source: info.resetSource ?? null,
        },
        now,
      );
      lastRetryAfterSeconds = resolved.seconds;
      lastResetSource = resolved.source;
      cooldownUntil = new Date(now.getTime() + resolved.seconds * 1000).toISOString();
      healthState = 'OPEN';
    } else if (info.kind === 'RATE_LIMITED') {
      const waitSec = info.retryAfterSeconds ?? 60;
      lastRetryAfterSeconds = waitSec;
      cooldownUntil = new Date(now.getTime() + waitSec * 1000).toISOString();
      healthState = 'OPEN';
    } else if (info.kind === 'TOOL_INCOMPATIBLE') {
      const waitSec = info.retryAfterSeconds ?? 300;
      lastRetryAfterSeconds = waitSec;
      cooldownUntil = new Date(now.getTime() + waitSec * 1000).toISOString();
      healthState = 'OPEN';
    } else if (
      info.kind === 'TEMP_OUTAGE' ||
      info.kind === 'STREAM_INTERRUPTED' ||
      info.kind === 'UNKNOWN'
    ) {
      // Circuit breaker opens after 2 consecutive transient failures
      if (consecutiveFailures >= 2) {
        const waitSec = Math.min(
          300,
          (info.retryAfterSeconds ?? 30) * Math.min(consecutiveFailures, 4),
        );
        lastRetryAfterSeconds = waitSec;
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
      lastRetryAfterSeconds,
      lastResetSource,
      lastFailureAt: now.toISOString(),
      lastFailureCode: info.kind,
      consecutiveFailures,
      healthState,
      disabledConfigReason,
    };
    this.models.set(updated.key, updated);
    return updated;
  }

  public recordFailure(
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
    const updated = this.computeFailureUpdate(providerId, modelId, info, now);
    if (this.fileStore) {
      this.saveFileSync();
    } else if (this.store && this.persistEnabled) {
      void this.store.upsertModel(updated).catch(() => undefined);
    }
  }

  public async recordFailureAndPersist(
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
    const updated = this.computeFailureUpdate(providerId, modelId, info, now);
    if (this.fileStore) {
      this.saveFileSync();
    } else if (this.store && this.persistEnabled) {
      await this.store.upsertModel(updated);
    }
  }

  public recordFailover(event: FailoverEventRecord): void {
    this.lastFailoverEvent = event;
    if (this.fileStore) {
      this.saveFileSync();
    } else if (this.store && this.persistEnabled) {
      void this.store.appendFailoverEvent(event).catch(() => undefined);
    }
  }

  public async recordFailoverAndPersist(event: FailoverEventRecord): Promise<void> {
    this.lastFailoverEvent = event;
    if (this.fileStore) {
      this.saveFileSync();
    } else if (this.store && this.persistEnabled) {
      await this.store.appendFailoverEvent(event);
    }
  }

  public getLastFailoverEvent(): FailoverEventRecord | null {
    return this.lastFailoverEvent ? { ...this.lastFailoverEvent } : null;
  }

  public clearAllForTest(): void {
    this.models.clear();
    this.lastFailoverEvent = null;
    this.saveFileSync();
  }

  public async clearAllAndPersistForTest(): Promise<void> {
    this.models.clear();
    this.lastFailoverEvent = null;
    if (this.store?.clearAll) {
      await this.store.clearAll();
    } else {
      this.saveFileSync();
    }
  }
}

let sharedQuotaManager: ProviderQuotaManager | null = null;
export function getSharedQuotaManager(): ProviderQuotaManager {
  if (!sharedQuotaManager) {
    const cfg = resolveQuotaStoreConfig();
    if (cfg.mode === 'postgres') {
      sharedQuotaManager = new ProviderQuotaManager({
        store: new PostgresProviderQuotaStore(),
        persist: true,
      });
    } else {
      sharedQuotaManager = new ProviderQuotaManager({
        statePath: defaultStatePath(),
        persist: true,
      });
    }
  }
  return sharedQuotaManager;
}

export function resetSharedQuotaManagerForTest(): void {
  sharedQuotaManager = null;
}
