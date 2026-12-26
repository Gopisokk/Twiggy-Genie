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

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  // CRITICAL AUTOMATED TEST CONTRACT
  app.post('/api/eval/token', async (request, reply) => {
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

  app.post('/api/auth/register', async (request, reply) => {
    const input = RegisterRequestSchema.parse(request.body);
    const result = await registerUser(input);
    return reply.status(201).send(result);
  });

  app.post('/api/auth/login', async (request, reply) => {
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

  app.put('/api/profile', async (request) => {
    const auth = await requireAuth(request);
    const patch = ProfileUpdateSchema.parse(request.body);
    const profile = await updateUserProfile(auth, patch);
    return { profile };
  });

  app.patch('/api/profile', async (request) => {
    const auth = await requireAuth(request);
    const patch = ProfileUpdateSchema.parse(request.body);
    const profile = await updateUserProfile(auth, patch);
    return { profile };
  });
}
