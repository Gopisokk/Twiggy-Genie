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
  providerId?: LlmProviderId;
  modelId?: string;
  userMessage: string;
}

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

export function parseRetryAfterSeconds(err: unknown): number | null {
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
  const headerVal =
    errObj?.responseHeaders?.['retry-after'] ??
    errObj?.lastError?.responseHeaders?.['retry-after'] ??
    errObj?.responseHeaders?.['Retry-After'] ??
    errObj?.lastError?.responseHeaders?.['Retry-After'];
  if (headerVal) {
    const asNum = Number(headerVal);
    if (Number.isFinite(asNum) && asNum > 0) return Math.max(1, Math.ceil(asNum));
    const asDate = Date.parse(headerVal);
    if (Number.isFinite(asDate) && asDate > Date.now()) {
      return Math.max(1, Math.ceil((asDate - Date.now()) / 1000));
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
    return Math.max(1, Math.ceil(Number(retryDelayJson[1])));
  }

  const hmsMatch = /retry in\s+(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s/i.exec(text);
  if (hmsMatch) {
    const hrs = Number(hmsMatch[1] ?? 0);
    const mins = Number(hmsMatch[2] ?? 0);
    const secs = Number(hmsMatch[3] ?? 0);
    const total = hrs * 3600 + mins * 60 + secs;
    if (total > 0) return Math.ceil(total);
  }

  return null;
}

/**
 * Strips potential API keys / bearer tokens from upstream messages so they never leak into logs or state.
 */
export function redactUpstreamSecrets(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9_.\-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/gsk_[0-9A-Za-z]{16,}/g, '[REDACTED_GROQ_KEY]')
    .replace(/sk-or-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_OPENROUTER_KEY]')
    .replace(/sk-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_KEY]')
    .slice(0, 600);
}

export function classifyProviderError(
  err: unknown,
  meta?: { providerId?: LlmProviderId; modelId?: string; partialTextReceived?: boolean },
): ClassifiedProviderError {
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
  const retryAfterSeconds = parseRetryAfterSeconds(err);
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
      providerId: meta?.providerId,
      modelId: meta?.modelId,
      userMessage: `Provider ${label} requires billing or a payment method and was disabled under the Free-Tier Only Policy.`,
    };
  }

  // 2. Daily quota exhaustion (must NOT be blindly retried!)
  const isDailyQuota =
    /PerDay|per day|daily limit|GenerateRequestsPerDay|free_tier_requests|neurons?.*exceeded|daily quota|TPD|RPD/i.test(
      text,
    ) ||
    ((statusCode === 429 || /RESOURCE_EXHAUSTED|quota/i.test(text)) &&
      retryAfterSeconds !== null &&
      retryAfterSeconds > 300);

  if (isDailyQuota) {
    const waitLabel = formatRetryDuration(retryAfterSeconds);
    return {
      kind: 'DAILY_QUOTA_EXCEEDED',
      code: 'LLM_QUOTA_EXCEEDED',
      statusCode: 429,
      isDailyQuota: true,
      retryableSameProvider: false,
      shouldFailover: true,
      disableUntilReset: true,
      disableConfig: false,
      retryAfterSeconds: retryAfterSeconds ?? 3600,
      providerId: meta?.providerId,
      modelId: meta?.modelId,
      userMessage: `Daily free-tier quota reached for ${label}. Retry in ${waitLabel} or use another free provider. Your conversation and cart have been preserved.`,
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
    /UNAVAILABLE|overloaded|high demand|bad gateway|gateway timeout|ECONNRESET|ETIMEDOUT|fetch failed|TimeoutError/i.test(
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
      providerId: meta?.providerId,
      modelId: meta?.modelId,
      userMessage: 'Genie could not process this request format with the configured AI model. Your conversation and cart have been preserved.',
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
    providerId: meta?.providerId,
    modelId: meta?.modelId,
    userMessage: 'Genie could not reach the AI provider right now. Your conversation and cart have been preserved.',
  };
}
