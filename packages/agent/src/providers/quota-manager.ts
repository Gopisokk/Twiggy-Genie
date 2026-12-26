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
  failureEpoch: number;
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

export interface ProviderQuotaSuccessOptions {
  usage?: { promptTokens?: number; completionTokens?: number };
  expectedFailureEpoch?: number;
}

export interface ProviderQuotaStore {
  readonly kind: 'postgres' | 'file' | 'memory';
  readonly durable: boolean;
  loadAll(): Promise<{
    models: ProviderModelQuotaState[];
    lastFailoverEvent: FailoverEventRecord | null;
  }>;
  upsertModel(state: ProviderModelQuotaState): Promise<ProviderModelQuotaState | void>;
  recordFailureAtomic?(state: ProviderModelQuotaState): Promise<ProviderModelQuotaState>;
  recordSuccessAtomic?(
    state: ProviderModelQuotaState,
    expectedFailureEpoch: number,
  ): Promise<ProviderModelQuotaState>;
  appendFailoverEvent(event: FailoverEventRecord): Promise<void>;
  clearAll?(): Promise<void>;
}

interface RawQuotaRow {
  key: string;
  provider_id: string;
  model_id: string;
  requests_made: number;
  daily_requests_date: string;
  daily_requests_count: number;
  rate_limit_responses: number;
  daily_quota_exhausted: boolean;
  cooldown_until: Date | string | null;
  last_retry_after_seconds: number | null;
  last_reset_source: string | null;
  last_success_at: Date | string | null;
  last_failure_at: Date | string | null;
  last_failure_code: string | null;
  estimated_prompt_tokens: number;
  estimated_completion_tokens: number;
  health_state: string;
  consecutive_failures: number;
  disabled_config_reason: string | null;
  failure_epoch: number;
}

function toIso(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  const parsed = Date.parse(val);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function mapRawRow(row: RawQuotaRow): ProviderModelQuotaState {
  return {
    key: row.key,
    providerId: row.provider_id as LlmProviderId,
    modelId: row.model_id,
    requestsMade: Number(row.requests_made),
    dailyRequestsDate: row.daily_requests_date,
    dailyRequestsCount: Number(row.daily_requests_count),
    rateLimitResponses: Number(row.rate_limit_responses),
    dailyQuotaExhausted: Boolean(row.daily_quota_exhausted),
    cooldownUntil: toIso(row.cooldown_until),
    lastRetryAfterSeconds: row.last_retry_after_seconds,
    lastResetSource: (row.last_reset_source as QuotaResetSource | null) ?? null,
    lastSuccessAt: toIso(row.last_success_at),
    lastFailureAt: toIso(row.last_failure_at),
    lastFailureCode: (row.last_failure_code as ProviderErrorKind | null) ?? null,
    estimatedPromptTokens: Number(row.estimated_prompt_tokens),
    estimatedCompletionTokens: Number(row.estimated_completion_tokens),
    healthState: row.health_state as HealthState,
    consecutiveFailures: Number(row.consecutive_failures),
    disabledConfigReason: (row.disabled_config_reason as DisabledConfigReason) ?? null,
    failureEpoch: Number(row.failure_epoch ?? 0),
  };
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
    failureEpoch: 0,
  };
}

/**
 * Shared durable PostgreSQL store for multi-container and restart-safe cooldowns.
 * Uses single-statement atomic `INSERT ... ON CONFLICT (key) DO UPDATE SET ... RETURNING *`
 * with monotonic `failure_epoch` fencing:
 * - Zero TOCTOU races and zero avoidable P2002 errors on concurrent cold inserts.
 * - Longer cooldowns can never be overwritten by shorter cooldowns.
 * - `last_retry_after_seconds` and `last_reset_source` stay coupled to the winning cooldown.
 * - Active `OPEN` / disabled states never revert to `CLOSED` on transient failures.
 * - Stale in-flight successes (`expectedFailureEpoch < failure_epoch`) cannot clear newer failures.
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
      failureEpoch: row.failureEpoch,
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

  public async recordFailureAtomic(
    state: ProviderModelQuotaState,
  ): Promise<ProviderModelQuotaState> {
    const cdIso = state.cooldownUntil;
    const failIso = state.lastFailureAt ?? new Date().toISOString();
    const rateLimitDelta =
      state.lastFailureCode === 'RATE_LIMITED' ||
      state.lastFailureCode === 'DAILY_QUOTA_EXCEEDED'
        ? 1
        : 0;

    const rows = await prisma.$queryRaw<RawQuotaRow[]>`
      INSERT INTO "provider_quota_states" (
        "key",
        "provider_id",
        "model_id",
        "requests_made",
        "daily_requests_date",
        "daily_requests_count",
        "rate_limit_responses",
        "daily_quota_exhausted",
        "cooldown_until",
        "last_retry_after_seconds",
        "last_reset_source",
        "last_success_at",
        "last_failure_at",
        "last_failure_code",
        "estimated_prompt_tokens",
        "estimated_completion_tokens",
        "health_state",
        "consecutive_failures",
        "disabled_config_reason",
        "failure_epoch",
        "updated_at"
      ) VALUES (
        ${state.key},
        ${state.providerId},
        ${state.modelId},
        1,
        ${state.dailyRequestsDate},
        1,
        ${rateLimitDelta},
        ${state.dailyQuotaExhausted},
        CASE WHEN ${cdIso}::text IS NULL THEN NULL ELSE (CAST(${cdIso} AS timestamptz) AT TIME ZONE 'UTC')::timestamp(3) END,
        ${state.lastRetryAfterSeconds},
        ${state.lastResetSource},
        NULL,
        (CAST(${failIso} AS timestamptz) AT TIME ZONE 'UTC')::timestamp(3),
        ${state.lastFailureCode},
        0,
        0,
        ${state.healthState},
        1,
        ${state.disabledConfigReason},
        1,
        CURRENT_TIMESTAMP
      )
      ON CONFLICT ("key") DO UPDATE SET
        "requests_made" = "provider_quota_states"."requests_made" + 1,
        "daily_requests_date" = CASE
          WHEN EXCLUDED."daily_requests_date" >= "provider_quota_states"."daily_requests_date"
            THEN EXCLUDED."daily_requests_date"
          ELSE "provider_quota_states"."daily_requests_date"
        END,
        "daily_requests_count" = CASE
          WHEN EXCLUDED."daily_requests_date" > "provider_quota_states"."daily_requests_date"
            THEN 1
          WHEN EXCLUDED."daily_requests_date" = "provider_quota_states"."daily_requests_date"
            THEN "provider_quota_states"."daily_requests_count" + 1
          ELSE "provider_quota_states"."daily_requests_count"
        END,
        "rate_limit_responses" = "provider_quota_states"."rate_limit_responses" + EXCLUDED."rate_limit_responses",
        "daily_quota_exhausted" = "provider_quota_states"."daily_quota_exhausted" OR EXCLUDED."daily_quota_exhausted",
        "last_retry_after_seconds" = CASE
          WHEN EXCLUDED."cooldown_until" IS NOT NULL
            AND ("provider_quota_states"."cooldown_until" IS NULL OR EXCLUDED."cooldown_until" > "provider_quota_states"."cooldown_until")
            THEN EXCLUDED."last_retry_after_seconds"
          WHEN "provider_quota_states"."cooldown_until" IS NOT NULL
            THEN "provider_quota_states"."last_retry_after_seconds"
          ELSE COALESCE(EXCLUDED."last_retry_after_seconds", "provider_quota_states"."last_retry_after_seconds")
        END,
        "last_reset_source" = CASE
          WHEN EXCLUDED."cooldown_until" IS NOT NULL
            AND ("provider_quota_states"."cooldown_until" IS NULL OR EXCLUDED."cooldown_until" > "provider_quota_states"."cooldown_until")
            THEN EXCLUDED."last_reset_source"
          WHEN "provider_quota_states"."cooldown_until" IS NOT NULL
            THEN "provider_quota_states"."last_reset_source"
          ELSE COALESCE(EXCLUDED."last_reset_source", "provider_quota_states"."last_reset_source")
        END,
        "cooldown_until" = CASE
          WHEN "provider_quota_states"."cooldown_until" IS NULL THEN EXCLUDED."cooldown_until"
          WHEN EXCLUDED."cooldown_until" IS NULL THEN "provider_quota_states"."cooldown_until"
          WHEN EXCLUDED."cooldown_until" > "provider_quota_states"."cooldown_until" THEN EXCLUDED."cooldown_until"
          ELSE "provider_quota_states"."cooldown_until"
        END,
        "disabled_config_reason" = COALESCE("provider_quota_states"."disabled_config_reason", EXCLUDED."disabled_config_reason"),
        "consecutive_failures" = "provider_quota_states"."consecutive_failures" + 1,
        "health_state" = CASE
          WHEN COALESCE("provider_quota_states"."disabled_config_reason", EXCLUDED."disabled_config_reason") IS NOT NULL THEN 'OPEN'
          WHEN GREATEST("provider_quota_states"."cooldown_until", EXCLUDED."cooldown_until") > EXCLUDED."last_failure_at" THEN 'OPEN'
          WHEN "provider_quota_states"."health_state" = 'OPEN' THEN 'OPEN'
          WHEN EXCLUDED."health_state" = 'OPEN' THEN 'OPEN'
          ELSE EXCLUDED."health_state"
        END,
        "last_failure_at" = GREATEST("provider_quota_states"."last_failure_at", EXCLUDED."last_failure_at"),
        "last_failure_code" = CASE
          WHEN EXCLUDED."last_failure_at" >= COALESCE("provider_quota_states"."last_failure_at", EXCLUDED."last_failure_at")
            THEN EXCLUDED."last_failure_code"
          ELSE "provider_quota_states"."last_failure_code"
        END,
        "failure_epoch" = "provider_quota_states"."failure_epoch" + 1,
        "updated_at" = CURRENT_TIMESTAMP
      RETURNING *
    `;

    return mapRawRow(rows[0]!);
  }

  public async recordSuccessAtomic(
    state: ProviderModelQuotaState,
    expectedFailureEpoch: number,
  ): Promise<ProviderModelQuotaState> {
    const succIso = state.lastSuccessAt ?? new Date().toISOString();
    const promptDelta = Math.max(0, state.estimatedPromptTokens);
    const compDelta = Math.max(0, state.estimatedCompletionTokens);

    const rows = await prisma.$queryRaw<RawQuotaRow[]>`
      INSERT INTO "provider_quota_states" (
        "key",
        "provider_id",
        "model_id",
        "requests_made",
        "daily_requests_date",
        "daily_requests_count",
        "rate_limit_responses",
        "daily_quota_exhausted",
        "cooldown_until",
        "last_retry_after_seconds",
        "last_reset_source",
        "last_success_at",
        "last_failure_at",
        "last_failure_code",
        "estimated_prompt_tokens",
        "estimated_completion_tokens",
        "health_state",
        "consecutive_failures",
        "disabled_config_reason",
        "failure_epoch",
        "updated_at"
      ) VALUES (
        ${state.key},
        ${state.providerId},
        ${state.modelId},
        1,
        ${state.dailyRequestsDate},
        1,
        0,
        false,
        NULL,
        NULL,
        NULL,
        (CAST(${succIso} AS timestamptz) AT TIME ZONE 'UTC')::timestamp(3),
        NULL,
        NULL,
        ${promptDelta},
        ${compDelta},
        'CLOSED',
        0,
        NULL,
        0,
        CURRENT_TIMESTAMP
      )
      ON CONFLICT ("key") DO UPDATE SET
        "requests_made" = "provider_quota_states"."requests_made" + 1,
        "daily_requests_date" = CASE
          WHEN EXCLUDED."daily_requests_date" >= "provider_quota_states"."daily_requests_date"
            THEN EXCLUDED."daily_requests_date"
          ELSE "provider_quota_states"."daily_requests_date"
        END,
        "daily_requests_count" = CASE
          WHEN EXCLUDED."daily_requests_date" > "provider_quota_states"."daily_requests_date"
            THEN 1
          WHEN EXCLUDED."daily_requests_date" = "provider_quota_states"."daily_requests_date"
            THEN "provider_quota_states"."daily_requests_count" + 1
          ELSE "provider_quota_states"."daily_requests_count"
        END,
        "estimated_prompt_tokens" = "provider_quota_states"."estimated_prompt_tokens" + EXCLUDED."estimated_prompt_tokens",
        "estimated_completion_tokens" = "provider_quota_states"."estimated_completion_tokens" + EXCLUDED."estimated_completion_tokens",
        "last_success_at" = GREATEST("provider_quota_states"."last_success_at", EXCLUDED."last_success_at"),
        -- Fence stale in-flight successes: ONLY clear cooldown/exhaustion when expectedFailureEpoch
        -- matches or exceeds the current DB failure_epoch AND config is not disabled.
        "daily_quota_exhausted" = CASE
          WHEN ${expectedFailureEpoch} >= "provider_quota_states"."failure_epoch"
            AND "provider_quota_states"."disabled_config_reason" IS NULL
            THEN false
          ELSE "provider_quota_states"."daily_quota_exhausted"
        END,
        "cooldown_until" = CASE
          WHEN ${expectedFailureEpoch} >= "provider_quota_states"."failure_epoch"
            AND "provider_quota_states"."disabled_config_reason" IS NULL
            THEN NULL
          ELSE "provider_quota_states"."cooldown_until"
        END,
        "consecutive_failures" = CASE
          WHEN ${expectedFailureEpoch} >= "provider_quota_states"."failure_epoch"
            AND "provider_quota_states"."disabled_config_reason" IS NULL
            THEN 0
          ELSE "provider_quota_states"."consecutive_failures"
        END,
        "health_state" = CASE
          WHEN ${expectedFailureEpoch} >= "provider_quota_states"."failure_epoch"
            AND "provider_quota_states"."disabled_config_reason" IS NULL
            THEN 'CLOSED'
          ELSE "provider_quota_states"."health_state"
        END,
        "updated_at" = CURRENT_TIMESTAMP
      RETURNING *
    `;

    return mapRawRow(rows[0]!);
  }

  public async upsertModel(state: ProviderModelQuotaState): Promise<ProviderModelQuotaState> {
    if (state.lastFailureAt && (!state.lastSuccessAt || state.lastFailureAt >= state.lastSuccessAt)) {
      return this.recordFailureAtomic(state);
    }
    return this.recordSuccessAtomic(state, state.failureEpoch);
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
            this.cacheModels.set(key, {
              ...entry,
              lastResetSource: entry.lastResetSource ?? null,
              failureEpoch: typeof entry.failureEpoch === 'number' ? entry.failureEpoch : 0,
            });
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
 * failure epochs, and failover events per (providerId, modelId).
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
              failureEpoch: typeof entry.failureEpoch === 'number' ? entry.failureEpoch : 0,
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
      const seenKeys = new Set<string>();
      for (const remote of loaded.models) {
        seenKeys.add(remote.key);
        this.models.set(remote.key, {
          ...remote,
          lastResetSource: remote.lastResetSource ?? null,
          failureEpoch: typeof remote.failureEpoch === 'number' ? remote.failureEpoch : 0,
        });
      }
      if (this.store.kind === 'postgres') {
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
    expectedFailureEpoch?: number,
  ): { state: ProviderModelQuotaState; deltaPrompt: number; deltaCompletion: number; expectedEpoch: number } {
    const st = this.getState(providerId, modelId, now);
    const expectedEpoch = expectedFailureEpoch ?? st.failureEpoch;
    const canClearLocal =
      expectedEpoch >= st.failureEpoch && st.disabledConfigReason === null;
    const deltaPrompt = usage?.promptTokens ?? 0;
    const deltaCompletion = usage?.completionTokens ?? 0;

    const updated: ProviderModelQuotaState = {
      ...st,
      requestsMade: st.requestsMade + 1,
      dailyRequestsCount: st.dailyRequestsCount + 1,
      estimatedPromptTokens: st.estimatedPromptTokens + deltaPrompt,
      estimatedCompletionTokens: st.estimatedCompletionTokens + deltaCompletion,
      lastSuccessAt: now.toISOString(),
      dailyQuotaExhausted: canClearLocal ? false : st.dailyQuotaExhausted,
      cooldownUntil: canClearLocal ? null : st.cooldownUntil,
      consecutiveFailures: canClearLocal ? 0 : st.consecutiveFailures,
      healthState: canClearLocal ? 'CLOSED' : st.healthState,
      disabledConfigReason: st.disabledConfigReason,
    };
    this.models.set(updated.key, updated);
    return { state: updated, deltaPrompt, deltaCompletion, expectedEpoch };
  }

  public recordSuccess(
    providerId: LlmProviderId,
    modelId: string,
    usage?: { promptTokens?: number; completionTokens?: number },
    now = new Date(),
    expectedFailureEpoch?: number,
  ): void {
    const { state, deltaPrompt, deltaCompletion, expectedEpoch } =
      this.computeSuccessUpdate(providerId, modelId, usage, now, expectedFailureEpoch);
    if (this.fileStore) {
      this.saveFileSync();
    } else if (this.store && this.persistEnabled) {
      const payload: ProviderModelQuotaState = {
        ...state,
        estimatedPromptTokens: deltaPrompt,
        estimatedCompletionTokens: deltaCompletion,
      };
      if (this.store.recordSuccessAtomic) {
        void this.store
          .recordSuccessAtomic(payload, expectedEpoch)
          .then((merged) => this.models.set(merged.key, merged))
          .catch(() => undefined);
      } else {
        void this.store.upsertModel(payload).catch(() => undefined);
      }
    }
  }

  public async recordSuccessAndPersist(
    providerId: LlmProviderId,
    modelId: string,
    usage?: { promptTokens?: number; completionTokens?: number },
    now = new Date(),
    expectedFailureEpoch?: number,
  ): Promise<void> {
    const { state, deltaPrompt, deltaCompletion, expectedEpoch } =
      this.computeSuccessUpdate(providerId, modelId, usage, now, expectedFailureEpoch);
    if (this.fileStore) {
      this.saveFileSync();
    } else if (this.store && this.persistEnabled) {
      const payload: ProviderModelQuotaState = {
        ...state,
        estimatedPromptTokens: deltaPrompt,
        estimatedCompletionTokens: deltaCompletion,
      };
      if (this.store.recordSuccessAtomic) {
        const merged = await this.store.recordSuccessAtomic(payload, expectedEpoch);
        this.models.set(merged.key, merged);
      } else {
        await this.store.upsertModel(payload);
      }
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
  ): { local: ProviderModelQuotaState; delta: ProviderModelQuotaState } {
    const st = this.getState(providerId, modelId, now);
    const consecutiveFailures = st.consecutiveFailures + 1;

    let incomingCooldownUntil: string | null = null;
    let incomingDailyExhausted = false;
    let incomingHealthState: HealthState = 'CLOSED';
    let incomingDisabledReason: DisabledConfigReason = null;
    let incomingRetryAfter: number | null = info.retryAfterSeconds;
    let incomingResetSource: QuotaResetSource | null = info.resetSource ?? null;

    if (
      info.kind === 'AUTH_ERROR' ||
      info.kind === 'INVALID_MODEL' ||
      info.kind === 'PAYMENT_REQUIRED'
    ) {
      incomingDisabledReason = info.kind;
      incomingHealthState = 'OPEN';
      incomingCooldownUntil = null;
    } else if (info.kind === 'DAILY_QUOTA_EXCEEDED' || info.disableUntilReset) {
      incomingDailyExhausted = true;
      const resolved = resolveDailyQuotaCooldown(
        providerId,
        {
          seconds: info.retryAfterSeconds,
          source: info.resetSource ?? null,
        },
        now,
      );
      incomingRetryAfter = resolved.seconds;
      incomingResetSource = resolved.source;
      incomingCooldownUntil = new Date(now.getTime() + resolved.seconds * 1000).toISOString();
      incomingHealthState = 'OPEN';
    } else if (info.kind === 'RATE_LIMITED') {
      const waitSec = info.retryAfterSeconds ?? 60;
      incomingRetryAfter = waitSec;
      incomingCooldownUntil = new Date(now.getTime() + waitSec * 1000).toISOString();
      incomingHealthState = 'OPEN';
    } else if (info.kind === 'TOOL_INCOMPATIBLE') {
      const waitSec = info.retryAfterSeconds ?? 300;
      incomingRetryAfter = waitSec;
      incomingCooldownUntil = new Date(now.getTime() + waitSec * 1000).toISOString();
      incomingHealthState = 'OPEN';
    } else if (
      info.kind === 'TEMP_OUTAGE' ||
      info.kind === 'STREAM_INTERRUPTED' ||
      info.kind === 'UNKNOWN'
    ) {
      if (consecutiveFailures >= 2) {
        const waitSec = Math.min(
          300,
          (info.retryAfterSeconds ?? 30) * Math.min(consecutiveFailures, 4),
        );
        incomingRetryAfter = waitSec;
        incomingCooldownUntil = new Date(now.getTime() + waitSec * 1000).toISOString();
        incomingHealthState = 'OPEN';
      }
    }

    // Merge monotonically into local cache too
    const existingCdMs = st.cooldownUntil ? Date.parse(st.cooldownUntil) : -Infinity;
    const incomingCdMs = incomingCooldownUntil ? Date.parse(incomingCooldownUntil) : -Infinity;
    const winningIncoming = incomingCdMs > existingCdMs;
    const mergedCooldown =
      incomingCooldownUntil && winningIncoming
        ? incomingCooldownUntil
        : st.cooldownUntil ?? incomingCooldownUntil;
    const mergedRetryAfter = winningIncoming
      ? incomingRetryAfter
      : st.cooldownUntil
        ? st.lastRetryAfterSeconds
        : (incomingRetryAfter ?? st.lastRetryAfterSeconds);
    const mergedResetSource = winningIncoming
      ? incomingResetSource
      : st.cooldownUntil
        ? st.lastResetSource
        : (incomingResetSource ?? st.lastResetSource);
    const mergedDisabled = st.disabledConfigReason ?? incomingDisabledReason;
    const mergedHealth: HealthState =
      mergedDisabled ||
      (mergedCooldown && Date.parse(mergedCooldown) > now.getTime()) ||
      st.healthState === 'OPEN' ||
      incomingHealthState === 'OPEN'
        ? 'OPEN'
        : incomingHealthState;

    const failIso = now.toISOString();
    const local: ProviderModelQuotaState = {
      ...st,
      requestsMade: st.requestsMade + 1,
      dailyRequestsCount: st.dailyRequestsCount + 1,
      rateLimitResponses:
        st.rateLimitResponses +
        (info.kind === 'RATE_LIMITED' || info.kind === 'DAILY_QUOTA_EXCEEDED' ? 1 : 0),
      dailyQuotaExhausted: st.dailyQuotaExhausted || incomingDailyExhausted,
      cooldownUntil: mergedCooldown,
      lastRetryAfterSeconds: mergedRetryAfter,
      lastResetSource: mergedResetSource,
      lastFailureAt: failIso,
      lastFailureCode: info.kind,
      consecutiveFailures,
      healthState: mergedHealth,
      disabledConfigReason: mergedDisabled,
      failureEpoch: st.failureEpoch + 1,
    };

    // Pure delta row for atomic SQL ON CONFLICT merging (avoids poisoning existing DB state with stale local fields)
    const delta: ProviderModelQuotaState = {
      key: st.key,
      providerId,
      modelId,
      requestsMade: 1,
      dailyRequestsDate: st.dailyRequestsDate,
      dailyRequestsCount: 1,
      rateLimitResponses:
        info.kind === 'RATE_LIMITED' || info.kind === 'DAILY_QUOTA_EXCEEDED' ? 1 : 0,
      dailyQuotaExhausted: incomingDailyExhausted,
      cooldownUntil: incomingCooldownUntil,
      lastRetryAfterSeconds: incomingRetryAfter,
      lastResetSource: incomingResetSource,
      lastSuccessAt: null,
      lastFailureAt: failIso,
      lastFailureCode: info.kind,
      estimatedPromptTokens: 0,
      estimatedCompletionTokens: 0,
      healthState: incomingHealthState,
      consecutiveFailures: 1,
      disabledConfigReason: incomingDisabledReason,
      failureEpoch: st.failureEpoch + 1,
    };

    this.models.set(local.key, local);
    return { local, delta };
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
    const { delta } = this.computeFailureUpdate(providerId, modelId, info, now);
    if (this.fileStore) {
      this.saveFileSync();
    } else if (this.store && this.persistEnabled) {
      if (this.store.recordFailureAtomic) {
        void this.store
          .recordFailureAtomic(delta)
          .then((merged) => this.models.set(merged.key, merged))
          .catch(() => undefined);
      } else {
        void this.store.upsertModel(delta).catch(() => undefined);
      }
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
    const { delta } = this.computeFailureUpdate(providerId, modelId, info, now);
    if (this.fileStore) {
      this.saveFileSync();
    } else if (this.store && this.persistEnabled) {
      if (this.store.recordFailureAtomic) {
        const merged = await this.store.recordFailureAtomic(delta);
        this.models.set(merged.key, merged);
      } else {
        await this.store.upsertModel(delta);
      }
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
