import {
  AppError,
  createEvalUserToken,
  getUserProfile,
  loginUser,
  registerUser,
  revokeSession,
  updateUserProfile,
} from '@twiggy/commerce';
import {
  EvalTokenRequestSchema,
  LoginRequestSchema,
  ProfileUpdateSchema,
  RegisterRequestSchema,
} from '@twiggy/shared';
import type { FastifyInstance } from 'fastify';
import { requireAuth } from '../middleware/auth.js';

function routeLimit(envName: string, fallback: number) {
  const val = Number(process.env[envName] ?? fallback);
  return {
    rateLimit: {
      max: Number.isFinite(val) && val > 0 ? Math.floor(val) : fallback,
      timeWindow: '1 minute',
    },
  };
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  // CRITICAL AUTOMATED TEST CONTRACT
  app.post(
    '/api/eval/token',
    { config: routeLimit('EVAL_TOKEN_RATE_LIMIT', 30) },
    async (request, reply) => {
    const rawBody = request.body as Record<string, unknown> | undefined;
    if (rawBody && ('userId' in rawBody || 'user_id' in rawBody || 'id' in rawBody)) {
      throw new AppError(
        'FORBIDDEN_FIELD',
        400,
        'Arbitrary user IDs cannot be supplied to /api/eval/token.',
      );
    }

    const input = EvalTokenRequestSchema.parse(request.body);
    const result = await createEvalUserToken(input);
    return reply.status(200).send(result);
  });

  app.post(
    '/api/auth/register',
    { config: routeLimit('AUTH_REGISTER_RATE_LIMIT', 15) },
    async (request, reply) => {
    const input = RegisterRequestSchema.parse(request.body);
    const result = await registerUser(input);
    return reply.status(201).send(result);
  });

  app.post(
    '/api/auth/login',
    { config: routeLimit('AUTH_LOGIN_RATE_LIMIT', 20) },
    async (request, reply) => {
    const input = LoginRequestSchema.parse(request.body);
    const result = await loginUser(input);
    return reply.status(200).send(result);
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const auth = await requireAuth(request);
    await revokeSession(auth);
    return reply.status(200).send({ ok: true });
  });

  app.get('/api/auth/me', async (request) => {
    const auth = await requireAuth(request);
    return {
      user: { id: auth.userId, email: auth.email, isEvalUser: auth.isEvalUser },
      profile: auth.profile,
    };
  });

  app.get('/api/profile', async (request) => {
    const auth = await requireAuth(request);
    const profile = await getUserProfile(auth);
    return { profile };
  });

  app.put(
    '/api/profile',
    { config: routeLimit('PROFILE_UPDATE_RATE_LIMIT', 30) },
    async (request) => {
    const auth = await requireAuth(request);
    const patch = ProfileUpdateSchema.parse(request.body);
    const profile = await updateUserProfile(auth, patch);
    return { profile };
  });

  app.patch(
    '/api/profile',
    { config: routeLimit('PROFILE_UPDATE_RATE_LIMIT', 30) },
    async (request) => {
    const auth = await requireAuth(request);
    const patch = ProfileUpdateSchema.parse(request.body);
    const profile = await updateUserProfile(auth, patch);
    return { profile };
  });
}
