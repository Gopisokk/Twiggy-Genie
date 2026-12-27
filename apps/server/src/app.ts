import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { LlmQuotaError, resolveQuotaStoreConfig, sanitizeErrorForLogging } from '@twiggy/agent';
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
import { validateOriginHeader } from './security/origins.js';

export async function buildServer(): Promise<FastifyInstance> {
  // Fail fast in production if ephemeral local quota storage is configured
  resolveQuotaStoreConfig();

  const app = Fastify({
    forceCloseConnections: true,
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["x-api-key"]',
          'req.headers["x-goog-api-key"]',
          'req.body.password',
          'req.body.token',
          'req.body.apiKey',
          'req.body.audioBase64',
          '*.apiKey',
          '*.api_key',
          '*.authorization',
          '*.responseBody',
          '*.requestBodyValues',
          'err.config.headers',
          'err.request.headers',
          'err.response.config.headers',
        ],
        censor: '[REDACTED]',
      },
      serializers: {
        err: (error) => {
          const clean = sanitizeErrorForLogging(error);
          return {
            type: clean.name,
            message: clean.message,
            stack: clean.stack ?? '',
            ...(clean.code ? { code: clean.code } : {}),
            ...(clean.statusCode !== undefined ? { statusCode: clean.statusCode } : {}),
          };
        },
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

  await app.register(cors, {
    origin: (origin, cb) => {
      const check = validateOriginHeader(origin);
      cb(null, check.allowed);
    },
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Mcp-Session-Id',
      'Last-Event-ID',
      'X-Request-Id',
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

    if (error instanceof LlmQuotaError) {
      if (error.retryAfterSeconds) {
        void reply.header('retry-after', String(error.retryAfterSeconds));
      }
      return reply.status(error.statusCode).send({
        error: error.code,
        message: error.message,
        retryAfterSeconds: error.retryAfterSeconds,
        isDailyQuota: error.isDailyQuota,
        requestId: request.id,
      });
    }

    const fastifyErr = error as { statusCode?: number; code?: string; message?: string };
    if (fastifyErr.statusCode === 429) {
      return reply.status(429).send({
        error: 'RATE_LIMITED',
        message: 'Too many requests. Please retry shortly.',
        requestId: request.id,
      });
    }
    if (
      fastifyErr.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' ||
      fastifyErr.code === 'FST_ERR_CTP_INVALID_JSON_BODY'
    ) {
      return reply.status(400).send({
        error: 'INVALID_JSON_BODY',
        message: 'Request body must be valid JSON (or omit Content-Type for empty POST requests).',
        requestId: request.id,
      });
    }
    if (fastifyErr.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || fastifyErr.statusCode === 413) {
      return reply.status(413).send({
        error: 'STT_INVALID_AUDIO_SIZE',
        message: 'Uploaded payload exceeds the maximum allowed size.',
        requestId: request.id,
      });
    }

    const safe = toSafeErrorPayload(error);
    if (safe.statusCode >= 500) {
      request.log.error(
        { err: sanitizeErrorForLogging(error), requestId: request.id },
        'Unhandled server error',
      );
    }

    return reply.status(safe.statusCode).send({
      error: safe.code,
      message: safe.message,
      ...(safe.details ? { details: safe.details } : {}),
      requestId: request.id,
    });
  });

  // Lightweight liveness probe for Render Free & UptimeRobot — NEVER queries PostgreSQL
  // so keep-alive pings do not wake Neon Free compute from scale-to-zero.
  function liveHandler() {
    return {
      status: 'ok',
      service: 'twiggy-genie-server',
      timestamp: new Date().toISOString(),
    };
  }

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

  app.get('/live', liveHandler);
  app.get('/api/live', liveHandler);
  app.get('/health', healthHandler);
  app.get('/api/health', healthHandler);

  await registerAuthRoutes(app);
  await registerCommerceRoutes(app);
  await registerFeatureRoutes(app);
  await registerAgentRoutes(app);
  await registerMcpRoutes(app);

  return app;
}
