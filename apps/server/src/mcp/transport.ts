import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { recordAuditEvent } from '@twiggy/security';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireAuth } from '../middleware/auth.js';
import { createUserMcpServer } from './server.js';

interface ActiveMcpSession {
  userId: string;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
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

  app.addHook('preClose', async () => {
    for (const session of sessions.values()) {
      await session.transport.close().catch(() => {});
      await session.server.close().catch(() => {});
    }
    sessions.clear();
  });

  app.addHook('onClose', async () => {
    for (const session of sessions.values()) {
      await session.transport.close().catch(() => {});
      await session.server.close().catch(() => {});
    }
    sessions.clear();
  });

  async function handleMcpRequest(request: FastifyRequest, reply: FastifyReply) {
    const auth = await requireAuth(request);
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

      forwardFastifyHeadersToRaw(reply);
      reply.hijack();
      await existing.transport.handleRequest(request.raw, reply.raw, request.body);
      return;
    }

    if (request.method === 'POST' && isInitializeRequest(request.body)) {
      const server = createUserMcpServer(auth);
      let transport: StreamableHTTPServerTransport;
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId) => {
          sessions.set(newSessionId, {
            userId: auth.userId,
            server,
            transport,
          });
        },
      });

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
      const server = createUserMcpServer(auth);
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
