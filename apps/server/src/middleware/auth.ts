import { authenticateBearerToken, type AuthContext } from '@twiggy/commerce';
import type { FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    authContext?: AuthContext;
  }
}

export async function requireAuth(request: FastifyRequest): Promise<AuthContext> {
  const auth = await authenticateBearerToken(request.headers.authorization);
  request.authContext = auth;
  return auth;
}

export async function optionalAuth(
  request: FastifyRequest,
): Promise<AuthContext | null> {
  if (!request.headers.authorization) {
    return null;
  }
  try {
    const auth = await authenticateBearerToken(request.headers.authorization);
    request.authContext = auth;
    return auth;
  } catch {
    return null;
  }
}
