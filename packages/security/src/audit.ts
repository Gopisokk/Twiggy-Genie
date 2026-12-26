import { prisma, type Prisma } from '@twiggy/database';

const SENSITIVE_KEYS = new Set([
  'password',
  'passwordhash',
  'token',
  'tokenhash',
  'authorization',
  'cookie',
  'secret',
  'apikey',
  'gemini_api_key',
  'openai_api_key',
]);

export function redactSensitiveData(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(redactSensitiveData);
  }
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(key.toLowerCase())) {
        output[key] = '[REDACTED]';
      } else {
        output[key] = redactSensitiveData(val);
      }
    }
    return output;
  }
  if (typeof value === 'string') {
    return value
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
      .replace(/twg_[A-Za-z0-9_-]+/g, 'twg_[REDACTED]');
  }
  return value;
}

export async function recordAuditEvent(params: {
  userId?: string | null;
  action: string;
  resourceId?: string | null;
  outcome: 'ALLOWED' | 'DENIED' | 'BLOCKED' | 'ERROR';
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    const safeDetails = params.details
      ? (redactSensitiveData(params.details) as Prisma.InputJsonValue)
      : undefined;

    await prisma.auditEvent.create({
      data: {
        userId: params.userId ?? null,
        action: params.action,
        resourceId: params.resourceId ?? null,
        outcome: params.outcome,
        details: safeDetails,
      },
    });
  } catch {
    // Audit logging must not crash business logic or leak sensitive details.
  }
}
