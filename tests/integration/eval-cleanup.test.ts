import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import {
  authenticateBearerToken,
  cleanupExpiredEvalUsers,
  createEvalUserToken,
  registerUser,
} from '../../packages/commerce/src/index.js';
import { prisma } from '../../packages/database/src/index.js';

describe('Evaluation-only user safe cleanup', () => {
  const createdUserIds: string[] = [];

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await prisma.$disconnect();
  });

  it('deletes only stale eval users with zero active sessions and never deletes active eval or regular users', async () => {
    const now = new Date('2026-12-27T12:00:00.000Z');
    const oldCreatedAt = new Date(now.getTime() - 48 * 60 * 60 * 1000);
    const expiredAt = new Date(now.getTime() - 60 * 1000);
    const futureAt = new Date(now.getTime() + 60 * 60 * 1000);

    // 1. Stale eval user with expired session -> MUST BE DELETED
    const staleEval = await createEvalUserToken({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 500,
    });
    const staleAuth = await authenticateBearerToken(`Bearer ${staleEval.token}`);
    createdUserIds.push(staleAuth.userId);
    await prisma.user.update({
      where: { id: staleAuth.userId },
      data: { createdAt: oldCreatedAt },
    });
    await prisma.authSession.updateMany({
      where: { userId: staleAuth.userId },
      data: { expiresAt: expiredAt },
    });

    // 2. Old eval user WITH active unexpired session -> MUST BE KEPT
    const activeEval = await createEvalUserToken({
      diet: 'jain',
      allergens: [],
      city: 'Mumbai',
    });
    const activeAuth = await authenticateBearerToken(`Bearer ${activeEval.token}`);
    createdUserIds.push(activeAuth.userId);
    await prisma.user.update({
      where: { id: activeAuth.userId },
      data: { createdAt: oldCreatedAt },
    });
    await prisma.authSession.updateMany({
      where: { userId: activeAuth.userId },
      data: { expiresAt: futureAt },
    });

    // 3. Old regular registered user with expired session -> MUST NEVER BE DELETED
    const reg = await registerUser({
      email: `keep-regular-${randomUUID()}@test.local`,
      password: 'Password123!',
      name: 'Regular Customer',
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
    });
    createdUserIds.push(reg.user.id);
    await prisma.user.update({
      where: { id: reg.user.id },
      data: { createdAt: oldCreatedAt },
    });
    await prisma.authSession.updateMany({
      where: { userId: reg.user.id },
      data: { expiresAt: expiredAt },
    });

    // Dry run reports eligible count without deleting anything
    const dry = await cleanupExpiredEvalUsers({ olderThanHours: 24, now, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.matchedCount).toBeGreaterThanOrEqual(1);
    expect(await prisma.user.findUnique({ where: { id: staleAuth.userId } })).not.toBeNull();

    // Actual run deletes staleEval ONLY
    const actual = await cleanupExpiredEvalUsers({ olderThanHours: 24, now });
    expect(actual.dryRun).toBe(false);
    expect(actual.deletedCount).toBeGreaterThanOrEqual(1);

    expect(await prisma.user.findUnique({ where: { id: staleAuth.userId } })).toBeNull();
    expect(await prisma.user.findUnique({ where: { id: activeAuth.userId } })).not.toBeNull();
    expect(await prisma.user.findUnique({ where: { id: reg.user.id } })).not.toBeNull();
  });
});
