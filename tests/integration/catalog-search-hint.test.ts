import 'dotenv/config';
import { afterAll, describe, expect, it } from 'vitest';
import {
  authenticateBearerToken,
  createEvalUserToken,
  searchRestaurants,
} from '../../packages/commerce/src/index.js';
import { prisma } from '../../packages/database/src/index.js';

const DAYTIME_IST = new Date('2026-12-26T14:00:00+05:30');
const LATE_NIGHT_IST = new Date('2026-12-26T23:30:00+05:30');

describe('Catalog searchHint and allergen/availability edge regressions', () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('returns policy-aware searchHint when Chinese veg food is blocked by soy allergy in Chennai (both closed daytime and open late-night)', async () => {
    const { token } = await createEvalUserToken({
      diet: 'veg',
      allergens: ['soy'],
      city: 'Chennai',
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    // At 14:00 IST, R120 (18:00-02:00) is closed AND its dishes fail veg/soy policy
    const daytimeRes = await searchRestaurants(
      auth,
      { city: 'Chennai', cuisine: 'Chinese', includeClosed: false, limit: 10 },
      DAYTIME_IST,
    );
    expect(daytimeRes.totalMatches).toBe(0);
    expect(daytimeRes.searchHint).toContain('Urban Point 120');
    expect(daytimeRes.searchHint).toContain('excluded due to your diet (veg) or allergen restrictions (soy)');
    expect(daytimeRes.searchHint).toContain('Open cuisines in Chennai with at least one dish satisfying all active filters');

    // At 23:30 IST, R120 is open so blockedByPolicyCount > 0 directly
    const nightRes = await searchRestaurants(
      auth,
      { city: 'Chennai', cuisine: 'Chinese', includeClosed: false, limit: 10 },
      LATE_NIGHT_IST,
    );
    expect(nightRes.totalMatches).toBe(0);
    expect(nightRes.blockedByPolicyCount).toBeGreaterThan(0);
    expect(nightRes.searchHint).toContain('excluded due to your diet (veg) or allergen restrictions (soy)');
  });

  it('returns partial compatible alternatives in searchHint for bulk missing query in Pune', async () => {
    const { token } = await createEvalUserToken({
      diet: 'veg',
      allergens: [],
      city: 'Pune',
      budget: 400,
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    const res = await searchRestaurants(
      auth,
      { city: 'Pune', query: 'paneer biryani', includeClosed: false, limit: 10 },
      DAYTIME_IST,
    );
    expect(res.totalMatches).toBe(0);
    expect(res.searchHint).toContain('No exact match for "paneer biryani" in Pune');
    expect(res.searchHint).toContain('Paneer');
  });
});
