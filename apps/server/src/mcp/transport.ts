import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { recordAuditEvent } from '@twiggy/security';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireAuth } from '../middleware/auth.js';
import { validateHostHeader, validateOriginHeader } from '../security/origins.js';
import { createUserMcpServer } from './server.js';

interface ActiveMcpSession {
  userId: string;
  currentAuth: import('@twiggy/commerce').AuthContext;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  createdAt: number;
  lastActiveAt: number;
}

function getPositiveIntEnv(name: string, fallback: number): number {
  const val = Number(process.env[name] ?? fallback);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : fallback;
}

function forwardFastifyHeadersToRaw(reply: FastifyReply): void {
  const headers = reply.getHeaders();
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) {
      reply.raw.setHeader(key, value as string | number | readonly string[]);
    }
  }
}

export async function registerMcpRoutes(app: FastifyInstance): Promise<void> {
  const sessions = new Map<string, ActiveMcpSession>();
  const initAttemptsByUser = new Map<string, number[]>();

  const idleTtlMs = getPositiveIntEnv('MCP_SESSION_IDLE_TTL_MS', 30 * 60 * 1000);
  const maxSessions = getPositiveIntEnv('MCP_MAX_SESSIONS', 200);
  const maxSessionsPerUser = getPositiveIntEnv('MCP_MAX_SESSIONS_PER_USER', 10);
  const maxInitsPerMinute = getPositiveIntEnv('MCP_INIT_RATE_LIMIT', 30);

  async function closeAndDeleteSession(sessionId: string): Promise<void> {
    const existing = sessions.get(sessionId);
    if (!existing) return;
    sessions.delete(sessionId);
    await existing.transport.close().catch(() => {});
    await existing.server.close().catch(() => {});
  }

  async function sweepExpiredSessions(now = Date.now()): Promise<void> {
    const expired: string[] = [];
    for (const [id, session] of sessions.entries()) {
      if (now - session.lastActiveAt > idleTtlMs) {
        expired.push(id);
      }
    }
    for (const id of expired) {
      await closeAndDeleteSession(id);
    }
  }

  function allowMcpInitForUser(userId: string, now = Date.now()): boolean {
    const windowStart = now - 60_000;
    const recent = (initAttemptsByUser.get(userId) ?? []).filter((t) => t > windowStart);
    if (recent.length >= maxInitsPerMinute) {
      initAttemptsByUser.set(userId, recent);
      return false;
    }
    recent.push(now);
    initAttemptsByUser.set(userId, recent);
    return true;
  }

  const sweepTimer = setInterval(() => {
    void sweepExpiredSessions();
    const cutoff = Date.now() - 60_000;
    for (const [uid, times] of initAttemptsByUser.entries()) {
      const kept = times.filter((t) => t > cutoff);
      if (kept.length === 0) initAttemptsByUser.delete(uid);
      else initAttemptsByUser.set(uid, kept);
    }
  }, 60_000);
  sweepTimer.unref?.();

  async function closeAllSessions(): Promise<void> {
    clearInterval(sweepTimer);
    const ids = [...sessions.keys()];
    for (const id of ids) {
      await closeAndDeleteSession(id);
    }
    initAttemptsByUser.clear();
  }

  app.addHook('preClose', async () => {
    await closeAllSessions();
  });

  app.addHook('onClose', async () => {
    await closeAllSessions();
  });

  async function handleMcpRequest(request: FastifyRequest, reply: FastifyReply) {
    // 1. Validate Host & Origin headers BEFORE session lookup / creation (never log bearer tokens)
    const hostCheck = validateHostHeader(request.headers.host);
    if (!hostCheck.allowed) {
      await recordAuditEvent({
        userId: null,
        action: 'MCP_HOST_REJECTED',
        resourceId: '/mcp',
        outcome: 'DENIED',
        details: { reason: hostCheck.reason },
      });
      return reply.status(403).send({
        jsonrpc: '2.0',
        error: {
          code: -32003,
          message: 'Forbidden: untrusted Host header.',
        },
        id: null,
      });
    }

    const originCheck = validateOriginHeader(request.headers.origin);
    if (!originCheck.allowed) {
      await recordAuditEvent({
        userId: null,
        action: 'MCP_ORIGIN_REJECTED',
        resourceId: '/mcp',
        outcome: 'DENIED',
        details: { reason: originCheck.reason },
      });
      return reply.status(originCheck.reason?.includes('Malformed') ? 400 : 403).send({
        jsonrpc: '2.0',
        error: {
          code: -32003,
          message: 'Forbidden: untrusted or malformed Origin header.',
        },
        id: null,
      });
    }

    // 2. Authenticate per-user bearer token
    const auth = await requireAuth(request);
    await sweepExpiredSessions();

    const sessionIdHeader = request.headers['mcp-session-id'];
    const sessionId = Array.isArray(sessionIdHeader)
      ? sessionIdHeader[0]
      : sessionIdHeader;

    if (sessionId) {
      const existing = sessions.get(sessionId);
      if (!existing) {
        return reply.status(404).send({
          jsonrpc: '2.0',
          error: {
            code: -32001,
            message: 'MCP session not found or expired.',
          },
          id: null,
        });
      }

      if (existing.userId !== auth.userId) {
        await recordAuditEvent({
          userId: auth.userId,
          action: 'MCP_SESSION_HIJACK_ATTEMPT',
          resourceId: sessionId,
          outcome: 'DENIED',
        });
        return reply.status(403).send({
          jsonrpc: '2.0',
          error: {
            code: -32003,
            message: 'Forbidden: MCP session belongs to another authenticated user.',
          },
          id: null,
        });
      }

      // Finding 2: Refresh session's AuthContext from PostgreSQL on every single request
      // so diet, allergen, city, address, and budget updates take effect immediately.
      existing.currentAuth = auth;
      existing.lastActiveAt = Date.now();
      forwardFastifyHeadersToRaw(reply);
      reply.hijack();
      await existing.transport.handleRequest(request.raw, reply.raw, request.body);
      return;
    }

    if (request.method === 'POST' && isInitializeRequest(request.body)) {
      if (!allowMcpInitForUser(auth.userId)) {
        return reply.status(429).send({
          jsonrpc: '2.0',
          error: {
            code: -32029,
            message: 'Too many MCP session initializations. Please retry shortly.',
          },
          id: null,
        });
      }

      if (sessions.size >= maxSessions) {
        await recordAuditEvent({
          userId: auth.userId,
          action: 'MCP_SESSION_LIMIT_REACHED',
          resourceId: '/mcp',
          outcome: 'DENIED',
          details: { scope: 'global', activeSessions: sessions.size },
        });
        return reply.status(503).send({
          jsonrpc: '2.0',
          error: {
            code: -32004,
            message: 'MCP server session capacity reached. Please retry shortly.',
          },
          id: null,
        });
      }

      let userSessionCount = 0;
      for (const s of sessions.values()) {
        if (s.userId === auth.userId) userSessionCount += 1;
      }
      if (userSessionCount >= maxSessionsPerUser) {
        // Reclaim oldest idle session belonging strictly to this user
        let oldestId: string | null = null;
        let oldestTs = Infinity;
        for (const [sid, s] of sessions.entries()) {
          if (s.userId === auth.userId && s.lastActiveAt < oldestTs) {
            oldestTs = s.lastActiveAt;
            oldestId = sid;
          }
        }
        if (oldestId) {
          await closeAndDeleteSession(oldestId);
        }
      }

      let latestAuth = auth;
      const server = createUserMcpServer(() => latestAuth);
      const now = Date.now();
      let transport: StreamableHTTPServerTransport;
      const sessionHolder: ActiveMcpSession = {
        userId: auth.userId,
        get currentAuth() {
          return latestAuth;
        },
        set currentAuth(next) {
          latestAuth = next;
        },
        server,
        transport: undefined as unknown as StreamableHTTPServerTransport,
        createdAt: now,
        lastActiveAt: now,
      };
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId) => {
          sessionHolder.transport = transport;
          sessions.set(newSessionId, sessionHolder);
        },
      });
      sessionHolder.transport = transport;

      transport.onclose = () => {
        if (transport.sessionId) {
          sessions.delete(transport.sessionId);
        }
      };

      await server.connect(transport);
      forwardFastifyHeadersToRaw(reply);
      reply.hijack();
      await transport.handleRequest(request.raw, reply.raw, request.body);
      return;
    }

    if (request.method === 'POST') {
      // Stateless single-request fallback for clients omitting mcp-session-id
      const server = createUserMcpServer(() => auth);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      forwardFastifyHeadersToRaw(reply);
      reply.hijack();
      await transport.handleRequest(request.raw, reply.raw, request.body);
      await transport.close().catch(() => {});
      await server.close().catch(() => {});
      return;
    }

    return reply.status(400).send({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Bad Request: Mcp-Session-Id header is required for GET/DELETE /mcp.',
      },
      id: null,
    });
  }

  app.post('/mcp', handleMcpRequest);
  app.get('/mcp', handleMcpRequest);
  app.delete('/mcp', handleMcpRequest);
}
