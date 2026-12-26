import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { toSafeErrorPayload } from '@twiggy/commerce';
import { prisma } from '@twiggy/database';
import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import { registerMcpRoutes } from './mcp/transport.js';
import { registerAgentRoutes } from './routes/agent.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerCommerceRoutes } from './routes/commerce.js';
import { registerFeatureRoutes } from './routes/features.js';
import { registerGroupOrderRoutes } from './routes/group-orders.js';

export async function buildServer(): Promise<FastifyInstance> {
  const app = Fastify({
    forceCloseConnections: true,
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.body.password',
        ],
        censor: '[REDACTED]',
      },
    },
    genReqId: (req) => {
      const headerId = req.headers['x-request-id'];
      if (typeof headerId === 'string' && headerId.trim().length > 0) {
        return headerId.trim();
      }
      return randomUUID();
    },
  });

  app.addHook('onSend', async (request, reply) => {
    void reply.header('x-request-id', request.id);
    void reply.header('x-content-type-options', 'nosniff');
    void reply.header('x-frame-options', 'DENY');
  });

  const allowedOrigins = (process.env.CORS_ORIGIN ?? 'http://localhost:3000')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
        cb(null, true);
        return;
      }
      // Allow local MCP Inspector / dev tools on localhost
      if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
        cb(null, true);
        return;
      }
      cb(null, false);
    },
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Mcp-Session-Id',
      'Last-Event-ID',
      'X-Request-Id',
      'X-Group-Participant-Token',
      'Idempotency-Key',
    ],
    exposedHeaders: ['Mcp-Session-Id', 'X-Request-Id'],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  await app.register(rateLimit, {
    max: Number(process.env.RATE_LIMIT_MAX ?? 240),
    timeWindow: '1 minute',
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return reply.status(400).send({
        error: 'VALIDATION_ERROR',
        message: error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '),
        requestId: request.id,
      });
    }

    const safe = toSafeErrorPayload(error);
    if (safe.statusCode >= 500) {
      request.log.error({ err: error, requestId: request.id }, 'Unhandled server error');
    }

    return reply.status(safe.statusCode).send({
      error: safe.code,
      message: safe.message,
      ...(safe.details ? { details: safe.details } : {}),
      requestId: request.id,
    });
  });

  async function healthHandler() {
    await prisma.$queryRaw`SELECT 1`;
    const [restaurants, dishes] = await Promise.all([
      prisma.restaurant.count(),
      prisma.dish.count(),
    ]);
    return {
      status: 'ok',
      service: 'twiggy-genie-server',
      timestamp: new Date().toISOString(),
      database: 'connected',
      catalog: { restaurants, dishes },
    };
  }

  app.get('/health', healthHandler);
  app.get('/api/health', healthHandler);

  await registerAuthRoutes(app);
  await registerCommerceRoutes(app);
  await registerFeatureRoutes(app);
  await registerGroupOrderRoutes(app);
  await registerAgentRoutes(app);
  await registerMcpRoutes(app);

  return app;
}
