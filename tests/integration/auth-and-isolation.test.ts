import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../apps/server/src/app.js';
import { prisma } from '../../packages/database/src/index.js';
import { hashToken } from '../../packages/security/src/index.js';

describe('Authentication, /api/eval/token contract, and per-user data isolation', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    // Pin JS Date to 13:30 IST so seeded R001 (10:00-23:00 IST) is deterministically open at any wall-clock hour
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-26T08:00:00.000Z'));
    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    vi.useRealTimers();
    await app.close();
    await prisma.$disconnect();
  });

  it('rejects missing, malformed, invalid, expired, and revoked bearer tokens', async () => {
    const missing = await app.inject({ method: 'GET', url: '/api/cart' });
    expect(missing.statusCode).toBe(401);

    const malformed = await app.inject({
      method: 'GET',
      url: '/api/cart',
      headers: { authorization: 'Basic abc123' },
    });
    expect(malformed.statusCode).toBe(401);

    const invalid = await app.inject({
      method: 'GET',
      url: '/api/cart',
      headers: { authorization: 'Bearer twg_nonexistent_token_value' },
    });
    expect(invalid.statusCode).toBe(401);

    // Create fresh eval token, test valid access, then expire and revoke
    const evalRes = await app.inject({
      method: 'POST',
      url: '/api/eval/token',
      payload: {
        diet: 'veg',
        allergens: ['peanut'],
        city: 'Bengaluru',
        budget: 500,
      },
    });
    expect(evalRes.statusCode).toBe(200);
    const { token } = evalRes.json<{ token: string }>();
    expect(token).toMatch(/^twg_/);

    const okRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(okRes.statusCode).toBe(200);
    const me = okRes.json<{
      user: { id: string };
      profile: { address: string | null; isCityCentreFallback: boolean; city: string };
    }>();
    expect(me.profile.address).toBeNull();
    expect(me.profile.isCityCentreFallback).toBe(true);
    expect(me.profile.city).toBe('Bengaluru');

    // Force token expiration in DB
    const tokenHash = hashToken(token);
    await prisma.authSession.update({
      where: { tokenHash },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const expiredRes = await app.inject({
      method: 'GET',
      url: '/api/cart',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(expiredRes.statusCode).toBe(401);
    expect(expiredRes.json<{ error: string }>().error).toBe('TOKEN_EXPIRED');

    // Restore expiry, then logout (revoke)
    await prisma.authSession.update({
      where: { tokenHash },
      data: { expiresAt: new Date(Date.now() + 600_000) },
    });
    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(logoutRes.statusCode).toBe(200);

    const revokedRes = await app.inject({
      method: 'GET',
      url: '/api/cart',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(revokedRes.statusCode).toBe(401);
    expect(revokedRes.json<{ error: string }>().error).toBe('TOKEN_REVOKED');
  });

  it('supports POST /api/eval/token for all four diets and rejects user_id injection', async () => {
    for (const diet of ['veg', 'jain', 'eggetarian', 'nonveg'] as const) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/eval/token',
        payload: {
          diet,
          allergens: ['Peanut'],
          city: 'Mumbai',
          budget: 600,
        },
      });
      expect(res.statusCode).toBe(200);
      const { token } = res.json<{ token: string }>();
      const me = await app.inject({
        method: 'GET',
        url: '/api/profile',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json<{ profile: { diet: string; allergens: string[] } }>().profile).toMatchObject({
        diet,
        allergens: ['peanut'],
      });
    }

    const withUserId = await app.inject({
      method: 'POST',
      url: '/api/eval/token',
      payload: {
        userId: 'admin-override',
        diet: 'veg',
        allergens: [],
        city: 'Delhi',
      },
    });
    expect(withUserId.statusCode).toBe(400);
  });

  it('supports register, Argon2id login, concurrent sessions, and cross-user isolation', async () => {
    const emailA = `usera-${randomUUID()}@test.local`;
    const emailB = `userb-${randomUUID()}@test.local`;

    const regA = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: emailA,
        password: 'Password123!',
        name: 'User A',
        city: 'Bengaluru',
        diet: 'veg',
        allergens: ['peanut'],
        defaultBudget: 1500,
      },
    });
    expect(regA.statusCode).toBe(201);
    const tokenA1 = regA.json<{ token: string }>().token;

    // Second concurrent login session for User A
    const loginA2 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: emailA, password: 'Password123!' },
    });
    expect(loginA2.statusCode).toBe(200);
    const tokenA2 = loginA2.json<{ token: string }>().token;
    expect(tokenA2).not.toBe(tokenA1);

    // Register User B
    const regB = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: emailB,
        password: 'Password123!',
        name: 'User B',
        city: 'Bengaluru',
        diet: 'nonveg',
        allergens: [],
        defaultBudget: 1500,
      },
    });
    expect(regB.statusCode).toBe(201);
    const tokenB = regB.json<{ token: string }>().token;

    // User A adds D0005 (Idli Sambar) to cart; both A sessions see it, User B sees empty cart
    const addA = await app.inject({
      method: 'POST',
      url: '/api/cart/items',
      headers: { authorization: `Bearer ${tokenA1}` },
      payload: { dishId: 'D0005', quantity: 1 },
    });
    expect(addA.statusCode).toBe(200);

    const cartA2 = await app.inject({
      method: 'GET',
      url: '/api/cart',
      headers: { authorization: `Bearer ${tokenA2}` },
    });
    expect(cartA2.json<{ cart: { items: unknown[] } }>().cart.items).toHaveLength(1);

    const cartB = await app.inject({
      method: 'GET',
      url: '/api/cart',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(cartB.json<{ cart: { items: unknown[] } }>().cart.items).toHaveLength(0);

    // User A previews & places order -> User B cannot track or cancel User A's order
    const prevA = await app.inject({
      method: 'POST',
      url: '/api/orders/preview',
      headers: { authorization: `Bearer ${tokenA1}` },
      payload: {},
    });
    const confirmationId = prevA.json<{ preview: { confirmationId: string } }>().preview
      .confirmationId;

    // User B tries to place order using User A's confirmationId -> 403
    const hijackPlace = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${tokenB}` },
      payload: { confirmationId },
    });
    expect(hijackPlace.statusCode).toBe(403);

    const placeA = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${tokenA1}` },
      payload: { confirmationId },
    });
    expect(placeA.statusCode).toBe(201);
    const orderId = placeA.json<{ order: { orderId: string } }>().order.orderId;

    const trackB = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(trackB.statusCode).toBe(404);

    const cancelB = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/cancel`,
      headers: { authorization: `Bearer ${tokenB}` },
      payload: {},
    });
    expect(cancelB.statusCode).toBe(404);
  });
});
