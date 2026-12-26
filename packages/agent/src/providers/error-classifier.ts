import type { LlmProviderId } from './capabilities.js';

export type ProviderErrorKind =
  | 'DAILY_QUOTA_EXCEEDED'
  | 'RATE_LIMITED'
  | 'TEMP_OUTAGE'
  | 'AUTH_ERROR'
  | 'PAYMENT_REQUIRED'
  | 'INVALID_MODEL'
  | 'TOOL_INCOMPATIBLE'
  | 'INVALID_REQUEST'
  | 'STREAM_INTERRUPTED'
  | 'UNKNOWN';

export type QuotaResetSource =
  | 'provider_header'
  | 'provider_body'
  | 'provider_reset_schedule'
  | 'conservative_default';

export interface ClassifiedProviderError {
  kind: ProviderErrorKind;
  code: 'LLM_QUOTA_EXCEEDED' | 'LLM_RATE_LIMITED' | 'LLM_UNAVAILABLE' | 'LLM_ERROR';
  statusCode: number;
  isDailyQuota: boolean;
  retryableSameProvider: boolean;
  shouldFailover: boolean;
  disableUntilReset: boolean;
  disableConfig: boolean;
  retryAfterSeconds: number | null;
  resetSource?: QuotaResetSource | null;
  providerId?: LlmProviderId;
  modelId?: string;
  userMessage: string;
}

const DEFAULT_CONSERVATIVE_DAILY_COOLDOWN_SECONDS = 6 * 3600; // 6 hours (never arbitrary 1h)

const SECRET_ENV_NAMES = [
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GROQ_API_KEY',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'SAMBANOVA_API_KEY',
  'OPENROUTER_API_KEY',
  'OPENAI_API_KEY',
  'STT_API_KEY',
] as const;

export function formatRetryDuration(seconds: number | null): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return 'shortly';
  if (seconds >= 3600) {
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
  }
  if (seconds >= 60) {
    return `${Math.ceil(seconds / 60)} min`;
  }
  return `${Math.ceil(seconds)}s`;
}

/**
 * Computes seconds until the next 00:00:00 local midnight in an IANA timezone
 * (DST-safe via Intl.DateTimeFormat), plus a 60s safety buffer so retries never
 * hit the provider just before quota rollover.
 */
export function secondsUntilNextTimezoneMidnight(
  now: Date,
  timeZone: string,
  safetyBufferSeconds = 60,
): number {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const partsOf = (d: Date) => {
    const out: Record<string, number> = {};
    for (const p of fmt.formatToParts(d)) {
      if (p.type !== 'literal') {
        out[p.type] = Number(p.value);
      }
    }
    const hour = out.hour === 24 ? 0 : (out.hour ?? 0);
    return {
      year: out.year ?? d.getUTCFullYear(),
      month: out.month ?? d.getUTCMonth() + 1,
      day: out.day ?? d.getUTCDate(),
      hour,
      minute: out.minute ?? 0,
      second: out.second ?? 0,
    };
  };

  const localNow = partsOf(now);
  // Target: next calendar day 00:00:00 in `timeZone`
  const targetNaiveUtc = Date.UTC(
    localNow.year,
    localNow.month - 1,
    localNow.day + 1,
    0,
    0,
    0,
  );

  // Two-pass offset refinement handles DST transitions accurately
  let candidateMs = targetNaiveUtc;
  for (let pass = 0; pass < 2; pass += 1) {
    const cLocal = partsOf(new Date(candidateMs));
    const cNaiveUtc = Date.UTC(
      cLocal.year,
      cLocal.month - 1,
      cLocal.day,
      cLocal.hour,
      cLocal.minute,
      cLocal.second,
    );
    const offsetMs = cNaiveUtc - candidateMs;
    candidateMs = targetNaiveUtc - offsetMs;
  }

  const deltaSeconds = Math.ceil((candidateMs - now.getTime()) / 1000);
  return Math.max(safetyBufferSeconds, deltaSeconds + safetyBufferSeconds);
}

function getConfiguredDailyCooldownFallbackSeconds(): number {
  const raw = process.env.LLM_DAILY_QUOTA_COOLDOWN_SECONDS?.trim();
  if (!raw) return DEFAULT_CONSERVATIVE_DAILY_COOLDOWN_SECONDS;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 60) {
    return Math.ceil(parsed);
  }
  return DEFAULT_CONSERVATIVE_DAILY_COOLDOWN_SECONDS;
}

export function resolveDailyQuotaCooldown(
  providerId: LlmProviderId | undefined,
  parsed: { seconds: number | null; source: QuotaResetSource | null },
  now = new Date(),
): { seconds: number; source: QuotaResetSource } {
  // Honor explicit provider reset durations >= 5 min
  if (parsed.seconds !== null && parsed.seconds >= 300 && parsed.source) {
    return { seconds: parsed.seconds, source: parsed.source };
  }

  // Provider-documented daily reset schedules (prevents arbitrary 1h re-enablement)
  if (providerId === 'gemini') {
    return {
      seconds: secondsUntilNextTimezoneMidnight(now, 'America/Los_Angeles', 60),
      source: 'provider_reset_schedule',
    };
  }
  if (providerId === 'cloudflare') {
    return {
      seconds: secondsUntilNextTimezoneMidnight(now, 'UTC', 60),
      source: 'provider_reset_schedule',
    };
  }

  return {
    seconds: getConfiguredDailyCooldownFallbackSeconds(),
    source: 'conservative_default',
  };
}

function parseDurationExpression(raw: string, nowMs: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const asNum = Number(trimmed);
  if (Number.isFinite(asNum) && asNum > 0) {
    // Distinguish Unix epoch timestamp (seconds > 1e9) from relative delay seconds
    if (asNum > 1_000_000_000) {
      const delta = Math.ceil(asNum - nowMs / 1000);
      return delta > 0 ? delta : null;
    }
    return Math.max(1, Math.ceil(asNum));
  }

  const hmsMatch = /(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s/i.exec(trimmed);
  if (hmsMatch && (hmsMatch[1] || hmsMatch[2] || hmsMatch[3])) {
    const hrs = Number(hmsMatch[1] ?? 0);
    const mins = Number(hmsMatch[2] ?? 0);
    const secs = Number(hmsMatch[3] ?? 0);
    const total = hrs * 3600 + mins * 60 + secs;
    if (total > 0) return Math.ceil(total);
  }

  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate) && asDate > nowMs) {
    return Math.max(1, Math.ceil((asDate - nowMs) / 1000));
  }

  return null;
}

function getHeaderCaseInsensitive(
  headers: Record<string, string | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v) return v;
  }
  return undefined;
}

export function parseRetryAfterWithSource(
  err: unknown,
  now = new Date(),
): { seconds: number | null; source: QuotaResetSource | null } {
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
  const nowMs = now.getTime();

  const headerSources: Array<[string, Record<string, string | undefined> | undefined]> = [
    ['retry-after', errObj?.responseHeaders],
    ['retry-after', errObj?.lastError?.responseHeaders],
    ['x-ratelimit-reset-requests', errObj?.responseHeaders],
    ['x-ratelimit-reset-requests', errObj?.lastError?.responseHeaders],
    ['x-ratelimit-reset-tokens', errObj?.responseHeaders],
    ['x-ratelimit-reset-tokens', errObj?.lastError?.responseHeaders],
    ['x-ratelimit-reset', errObj?.responseHeaders],
    ['x-ratelimit-reset', errObj?.lastError?.responseHeaders],
  ];

  for (const [headerName, headers] of headerSources) {
    const val = getHeaderCaseInsensitive(headers, headerName);
    if (val) {
      const secs = parseDurationExpression(val, nowMs);
      if (secs !== null) {
        return { seconds: secs, source: 'provider_header' };
      }
    }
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
    return {
      seconds: Math.max(1, Math.ceil(Number(retryDelayJson[1]))),
      source: 'provider_body',
    };
  }

  const resetAtJson = /"(?:resetAt|reset_at|quota_reset_time)"\s*:\s*"([^"]+)"/i.exec(text);
  if (resetAtJson?.[1]) {
    const secs = parseDurationExpression(resetAtJson[1], nowMs);
    if (secs !== null) {
      return { seconds: secs, source: 'provider_body' };
    }
  }

  const hmsMatch = /(?:retry|try again)\s+in\s+(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s/i.exec(text);
  if (hmsMatch) {
    const hrs = Number(hmsMatch[1] ?? 0);
    const mins = Number(hmsMatch[2] ?? 0);
    const secs = Number(hmsMatch[3] ?? 0);
    const total = hrs * 3600 + mins * 60 + secs;
    if (total > 0) {
      return { seconds: Math.ceil(total), source: 'provider_body' };
    }
  }

  return { seconds: null, source: null };
}

export function parseRetryAfterSeconds(err: unknown, now = new Date()): number | null {
  return parseRetryAfterWithSource(err, now).seconds;
}

/**
 * Strips API keys, bearer tokens, account IDs, query params, JSON secrets,
 * billing portal URLs, and exact runtime credential env values so upstream
 * secrets can never leak into logs, error payloads, or persisted state.
 */
export function redactUpstreamSecrets(raw: string): string {
  let out = raw;

  // 1. Dynamically scrub exact runtime env credentials (catches prefix-less keys like SambaNova UUIDs)
  for (const envName of SECRET_ENV_NAMES) {
    const secretVal = process.env[envName]?.trim();
    if (secretVal && secretVal.length >= 8) {
      out = out.split(secretVal).join(`[REDACTED_${envName}]`);
    }
  }

  // 2. Pattern-based scrubbing
  out = out
    .replace(/Bearer\s+[A-Za-z0-9_.\-]+/gi, 'Bearer [REDACTED]')
    .replace(/Basic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/gsk_[0-9A-Za-z]{16,}/g, '[REDACTED_GROQ_KEY]')
    .replace(/sk-or-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_OPENROUTER_KEY]')
    .replace(/sk-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_KEY]')
    .replace(/cf(?:at|ut)_[0-9A-Za-z\-_]{16,}/g, '[REDACTED_CLOUDFLARE_TOKEN]')
    .replace(/twg_[A-Za-z0-9_-]{8,}/g, '[REDACTED_TOKEN]')
    .replace(/conf_[A-Za-z0-9_-]{8,}/g, '[REDACTED_CONFIRMATION]')
    .replace(/\/accounts\/[A-Fa-f0-9_-]{16,}\//g, '/accounts/[REDACTED_ACCOUNT]/')
    .replace(
      /([?&](?:key|api_?key|token|access_?token|secret|auth)=)[^&\s"'<>]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /("(?:api[_-]?key|token|secret|authorization|password|cookie|x-api-key|x-goog-api-key|billing_portal_url)"\s*:\s*")[^"]*"/gi,
      '$1[REDACTED]"',
    )
    .replace(
      /((?:authorization|x-api-key|x-goog-api-key|cookie)\s*:\s*)[^\r\n,;]+/gi,
      '$1[REDACTED]',
    )
    .replace(/https?:\/\/cloud\.sambanova\.ai\/plans\/billing[^\s"']*/gi, '[REDACTED_BILLING_URL]');

  return out.slice(0, 600);
}

/**
 * Produces a log-safe plain object from any thrown error, stripping headers,
 * request bodies, response bodies, SDK configs, and redacting credentials.
 */
export function sanitizeErrorForLogging(err: unknown): {
  name: string;
  message: string;
  code?: string;
  statusCode?: number;
  stack?: string;
} {
  if (!(err instanceof Error)) {
    return {
      name: 'NonError',
      message: redactUpstreamSecrets(String(err)),
    };
  }
  const errObj = err as Error & {
    code?: unknown;
    statusCode?: unknown;
    status?: unknown;
  };
  const statusRaw = errObj.statusCode ?? errObj.status;
  const statusCode =
    typeof statusRaw === 'number' && Number.isFinite(statusRaw) ? statusRaw : undefined;
  const code =
    typeof errObj.code === 'string' ? redactUpstreamSecrets(errObj.code) : undefined;
  const stack =
    typeof err.stack === 'string' ? redactUpstreamSecrets(err.stack) : undefined;

  return {
    name: err.name || 'Error',
    message: redactUpstreamSecrets(err.message || ''),
    ...(code ? { code } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(stack ? { stack } : {}),
  };
}

export function classifyProviderError(
  err: unknown,
  meta?: {
    providerId?: LlmProviderId;
    modelId?: string;
    partialTextReceived?: boolean;
    now?: Date;
  },
): ClassifiedProviderError {
  const now = meta?.now ?? new Date();
  const errObj = err as {
    statusCode?: number;
    status?: number;
    responseBody?: string;
    lastError?: { statusCode?: number; status?: number; responseBody?: string; message?: string };
    name?: string;
  };

  const text = redactUpstreamSecrets(
    [
      err instanceof Error ? err.message : String(err),
      errObj?.responseBody,
      errObj?.lastError?.message,
      errObj?.lastError?.responseBody,
    ]
      .filter(Boolean)
      .join('\n'),
  );

  const statusCode =
    errObj?.statusCode ??
    errObj?.status ??
    errObj?.lastError?.statusCode ??
    errObj?.lastError?.status ??
    0;
  const parsedReset = parseRetryAfterWithSource(err, now);
  const retryAfterSeconds = parsedReset.seconds;
  const label = meta?.providerId
    ? `${meta.providerId}/${meta.modelId ?? 'unknown'}`
    : 'the configured AI model';

  // 1. Authentication / invalid key errors
  if (
    statusCode === 401 ||
    statusCode === 403 ||
    /invalid[_ ]api[_ ]key|unauthorized|authentication failed|API_KEY_INVALID|invalid bearer|forbidden/i.test(
      text,
    )
  ) {
    return {
      kind: 'AUTH_ERROR',
      code: 'LLM_ERROR',
      statusCode: statusCode || 401,
      isDailyQuota: false,
      retryableSameProvider: false,
      shouldFailover: true,
      disableUntilReset: false,
      disableConfig: true,
      retryAfterSeconds: null,
      resetSource: null,
      providerId: meta?.providerId,
      modelId: meta?.modelId,
      userMessage: `Provider ${label} failed authentication and was temporarily disabled.`,
    };
  }

  // 1b. Billing / payment method required (strict Free-Tier Only Policy: disable immediately, zero retries)
  if (
    statusCode === 402 ||
    /PAYMENT_METHOD_REQUIRED|payment method is required|balance_units["']?\s*:\s*0|insufficient[_ ]?(credits|balance)|billing[_ ]?required/i.test(
      text,
    )
  ) {
    return {
      kind: 'PAYMENT_REQUIRED',
      code: 'LLM_ERROR',
      statusCode: 402,
      isDailyQuota: false,
      retryableSameProvider: false,
      shouldFailover: true,
      disableUntilReset: false,
      disableConfig: true,
      retryAfterSeconds: null,
      resetSource: null,
      providerId: meta?.providerId,
      modelId: meta?.modelId,
      userMessage: `Provider ${label} requires billing or a payment method and was disabled under the Free-Tier Only Policy.`,
    };
  }

  // 2. Daily quota exhaustion (must NOT retry blindly or reset after an arbitrary 1h cooldown!)
  const mentionsMinuteLimitOnly =
    /per[_ ]?minute|\bRPM\b|\bTPM\b|requests_per_minute|tokens_per_minute/i.test(text) &&
    !/PerDay|per[_ ]?day|daily|free_tier_requests|\bRPD\b|\bTPD\b/i.test(text);

  const isDailyQuota =
    !mentionsMinuteLimitOnly &&
    (/PerDay|per[_ ]?day|daily[_ ]?(limit|quota)|GenerateRequestsPerDay|GenerateContent.*PerDay|free_tier_requests|neurons?.*exceeded|requests_per_day|tokens_per_day|\bTPD\b|\bRPD\b|daily.*exhausted|quota.*exceeded.*day/i.test(
      text,
    ) ||
      ((statusCode === 429 || /RESOURCE_EXHAUSTED|quota/i.test(text)) &&
        retryAfterSeconds !== null &&
        retryAfterSeconds > 300) ||
      (meta?.providerId === 'gemini' &&
        (statusCode === 429 || /RESOURCE_EXHAUSTED/i.test(text)) &&
        /exceeded your current quota|RESOURCE_EXHAUSTED/i.test(text) &&
        (retryAfterSeconds === null || retryAfterSeconds > 300)));

  if (isDailyQuota) {
    const resolved = resolveDailyQuotaCooldown(meta?.providerId, parsedReset, now);
    const waitLabel = formatRetryDuration(resolved.seconds);
    const resetHint =
      resolved.source === 'provider_reset_schedule'
        ? `estimated daily reset in ${waitLabel}`
        : `retry in ${waitLabel}`;
    return {
      kind: 'DAILY_QUOTA_EXCEEDED',
      code: 'LLM_QUOTA_EXCEEDED',
      statusCode: 429,
      isDailyQuota: true,
      retryableSameProvider: false,
      shouldFailover: true,
      disableUntilReset: true,
      disableConfig: false,
      retryAfterSeconds: resolved.seconds,
      resetSource: resolved.source,
      providerId: meta?.providerId,
      modelId: meta?.modelId,
      userMessage: `Daily free-tier quota reached for ${label} (${resetHint}). Your conversation and cart have been preserved.`,
    };
  }

  // 3. Per-minute rate limit
  if (statusCode === 429 || /RESOURCE_EXHAUSTED|rate[- ]?limit|too many requests|quota/i.test(text)) {
    const waitLabel = formatRetryDuration(retryAfterSeconds);
    return {
      kind: 'RATE_LIMITED',
      code: 'LLM_RATE_LIMITED',
      statusCode: 429,
      isDailyQuota: false,
      retryableSameProvider: retryAfterSeconds !== null && retryAfterSeconds <= 5,
      shouldFailover: true,
      disableUntilReset: false,
      disableConfig: false,
      retryAfterSeconds: retryAfterSeconds ?? 60,
      resetSource: parsedReset.source ?? 'conservative_default',
      providerId: meta?.providerId,
      modelId: meta?.modelId,
      userMessage: `Rate limit reached for ${label}. Retry in ${waitLabel}. Your conversation and cart have been preserved.`,
    };
  }

  // 4. Invalid / deprecated / nonexistent model
  if (
    statusCode === 404 ||
    /model[_ ]not[_ ]found|does not exist|unknown model|invalid model|model.*decommissioned|not supported for generateContent/i.test(
      text,
    )
  ) {
    return {
      kind: 'INVALID_MODEL',
      code: 'LLM_ERROR',
      statusCode: statusCode || 404,
      isDailyQuota: false,
      retryableSameProvider: false,
      shouldFailover: true,
      disableUntilReset: false,
      disableConfig: true,
      retryAfterSeconds: null,
      resetSource: null,
      providerId: meta?.providerId,
      modelId: meta?.modelId,
      userMessage: `Model ${label} is unavailable or invalid and was disabled.`,
    };
  }

  // 5. Tool-calling incompatibility (try another tool-capable provider!)
  if (
    /does not support tools?|tool[_ ]use is not supported|function calling is not supported|tools? not supported|failed to call a function|tool_use_failed/i.test(
      text,
    )
  ) {
    return {
      kind: 'TOOL_INCOMPATIBLE',
      code: 'LLM_ERROR',
      statusCode: statusCode || 400,
      isDailyQuota: false,
      retryableSameProvider: false,
      shouldFailover: true,
      disableUntilReset: false,
      disableConfig: false,
      retryAfterSeconds: 300,
      resetSource: null,
      providerId: meta?.providerId,
      modelId: meta?.modelId,
      userMessage: `Model ${label} had a tool-calling compatibility error.`,
    };
  }

  // 6. Temporary upstream outage / 502 / 503 / 504 / network / timeout
  if (
    statusCode === 502 ||
    statusCode === 503 ||
    statusCode === 504 ||
    statusCode === 500 ||
    statusCode === 529 ||
    /UNAVAILABLE|overloaded|high demand|bad gateway|gateway timeout|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|TimeoutError/i.test(
      text,
    ) ||
    errObj?.name === 'TimeoutError'
  ) {
    return {
      kind: 'TEMP_OUTAGE',
      code: 'LLM_UNAVAILABLE',
      statusCode: statusCode || 503,
      isDailyQuota: false,
      retryableSameProvider: true,
      shouldFailover: true,
      disableUntilReset: false,
      disableConfig: false,
      retryAfterSeconds: retryAfterSeconds ?? 30,
      resetSource: parsedReset.source,
      providerId: meta?.providerId,
      modelId: meta?.modelId,
      userMessage: `${label} is temporarily unavailable. Your conversation and cart have been preserved.`,
    };
  }

  // 7. Stream interrupted mid-response
  if (meta?.partialTextReceived || /stream.*(abort|interrupt|closed|reset|error)|terminated/i.test(text)) {
    return {
      kind: 'STREAM_INTERRUPTED',
      code: 'LLM_UNAVAILABLE',
      statusCode: statusCode || 503,
      isDailyQuota: false,
      retryableSameProvider: false,
      shouldFailover: true,
      disableUntilReset: false,
      disableConfig: false,
      retryAfterSeconds: 15,
      resetSource: null,
      providerId: meta?.providerId,
      modelId: meta?.modelId,
      userMessage: `Streaming from ${label} was interrupted.`,
    };
  }

  // 8. Generic invalid request — DO NOT blindly broadcast identical malformed requests across every provider!
  if (statusCode === 400 || statusCode === 422) {
    return {
      kind: 'INVALID_REQUEST',
      code: 'LLM_ERROR',
      statusCode,
      isDailyQuota: false,
      retryableSameProvider: false,
      shouldFailover: false,
      disableUntilReset: false,
      disableConfig: false,
      retryAfterSeconds: null,
      resetSource: null,
      providerId: meta?.providerId,
      modelId: meta?.modelId,
      userMessage:
        'Genie could not process this request format with the configured AI model. Your conversation and cart have been preserved.',
    };
  }

  return {
    kind: 'UNKNOWN',
    code: 'LLM_ERROR',
    statusCode: statusCode || 500,
    isDailyQuota: false,
    retryableSameProvider: false,
    shouldFailover: true,
    disableUntilReset: false,
    disableConfig: false,
    retryAfterSeconds: 30,
    resetSource: null,
    providerId: meta?.providerId,
    modelId: meta?.modelId,
    userMessage:
      'Genie could not reach the AI provider right now. Your conversation and cart have been preserved.',
  };
}
