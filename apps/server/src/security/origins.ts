export interface OriginValidationResult {
  allowed: boolean;
  normalizedOrigin: string | null;
  reason?: string;
}

export interface HostValidationResult {
  allowed: boolean;
  reason?: string;
}

function isProductionEnv(): boolean {
  return process.env.NODE_ENV === 'production';
}

export function getAllowedOrigins(): Set<string> {
  const raw = process.env.CORS_ORIGIN ?? 'http://localhost:3000';
  const origins = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === '*') continue; // Never allow wildcard origin with credentials
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origins.add(parsed.origin.toLowerCase());
      }
    } catch {
      // Ignore malformed configured origin entries
    }
  }
  return origins;
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

export function validateOriginHeader(
  originHeader: string | string[] | undefined,
): OriginValidationResult {
  const raw = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  // Missing Origin header is permitted for non-browser clients (Claude Desktop, Cursor, eval SDKs)
  if (!raw || raw.trim() === '') {
    return { allowed: true, normalizedOrigin: null };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return {
      allowed: false,
      normalizedOrigin: null,
      reason: 'Malformed Origin header.',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      allowed: false,
      normalizedOrigin: null,
      reason: 'Unsupported Origin protocol.',
    };
  }

  const normalized = parsed.origin.toLowerCase();
  const allowedOrigins = getAllowedOrigins();
  if (allowedOrigins.has(normalized)) {
    return { allowed: true, normalizedOrigin: normalized };
  }

  const allowLoopback =
    !isProductionEnv() || process.env.ALLOW_LOCALHOST_ORIGINS === 'true';
  if (allowLoopback && isLoopbackOrigin(normalized)) {
    return { allowed: true, normalizedOrigin: normalized };
  }

  return {
    allowed: false,
    normalizedOrigin: null,
    reason: 'Untrusted Origin header.',
  };
}

export function getAllowedHosts(): Set<string> {
  const hosts = new Set<string>();
  const addHost = (val: string | undefined) => {
    if (!val) return;
    for (const part of val.split(',')) {
      const cleaned = part.trim().toLowerCase();
      if (!cleaned) continue;
      // Strip optional port to compare hostnames consistently
      if (cleaned.startsWith('[')) {
        const end = cleaned.indexOf(']');
        if (end > 0) hosts.add(cleaned.slice(0, end + 1));
      } else {
        hosts.add(cleaned.split(':')[0]!);
      }
    }
  };

  addHost(process.env.ALLOWED_HOSTS);
  addHost(process.env.RENDER_EXTERNAL_HOSTNAME);
  addHost(process.env.RAILWAY_PUBLIC_DOMAIN);

  const publicUrl = process.env.PUBLIC_SERVER_URL;
  if (publicUrl) {
    try {
      hosts.add(new URL(publicUrl).hostname.toLowerCase());
    } catch {
      // Ignore malformed PUBLIC_SERVER_URL
    }
  }

  // Always allow loopback hostnames in non-production (tests, MCP Inspector, local dev)
  if (!isProductionEnv() || process.env.ALLOW_LOCALHOST_HOSTS === 'true') {
    hosts.add('localhost');
    hosts.add('127.0.0.1');
    hosts.add('[::1]');
  }

  return hosts;
}

export function validateHostHeader(
  hostHeader: string | string[] | undefined,
): HostValidationResult {
  const raw = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  if (!raw || !raw.trim()) {
    return { allowed: false, reason: 'Missing Host header.' };
  }

  const trimmed = raw.trim().toLowerCase();
  let hostname = trimmed;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end < 0) return { allowed: false, reason: 'Malformed IPv6 Host header.' };
    hostname = trimmed.slice(0, end + 1);
  } else {
    hostname = trimmed.split(':')[0] ?? '';
  }

  if (!hostname || !/^[a-z0-9.\-:\[\]]+$/.test(hostname)) {
    return { allowed: false, reason: 'Invalid Host header syntax.' };
  }

  const allowedHosts = getAllowedHosts();
  // In production without explicit hosts configured, deny arbitrary spoofed hosts
  if (allowedHosts.has(hostname)) {
    return { allowed: true };
  }

  // Allow exact wildcard subdomains only when configured explicitly as ".example.com"
  for (const entry of allowedHosts) {
    if (entry.startsWith('.') && hostname.endsWith(entry)) {
      return { allowed: true };
    }
  }

  return { allowed: false, reason: `Untrusted Host header "${hostname}".` };
}

export function buildSseHeaders(
  originHeader: string | string[] | undefined,
): Record<string, string> {
  const originCheck = validateOriginHeader(originHeader);
  const headers: Record<string, string> = {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    Vary: 'Origin',
  };
  if (originCheck.allowed && originCheck.normalizedOrigin) {
    headers['Access-Control-Allow-Origin'] = originCheck.normalizedOrigin;
    headers['Access-Control-Allow-Credentials'] = 'true';
  }
  return headers;
}
