import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DELIVERY_FEE_INR,
  DEFAULT_GST_TAX_RATE_PERCENT,
  checkRestaurantAvailability,
  computeOrderPricing,
  extractNormalizedFoodConstraints,
  getNextOpeningInfo,
  maxSubtotalForTotalBudget,
} from '@twiggy/shared';
import { evaluateCartPolicy } from '@twiggy/security';
import {
  applyTurnConstraintsToProfile,
  mergeConversationConstraints,
} from '@twiggy/commerce';
import { ensureHonestClosedRestaurantNotice } from '@twiggy/agent';

describe('Independent Audit Fixes — Unit Regression Suite', () => {
  describe('Pricing: delivery fee, GST, and reverse budget calculation', () => {
    it('returns zeros when subtotal is 0', () => {
      expect(computeOrderPricing(0)).toEqual({
        subtotal: 0,
        deliveryFee: 0,
        taxRatePercent: DEFAULT_GST_TAX_RATE_PERCENT,
        taxAmount: 0,
        totalPayable: 0,
      });
    });

    it('computes subtotal + delivery fee + GST accurately', () => {
      const p400 = computeOrderPricing(400);
      expect(p400.deliveryFee).toBe(DEFAULT_DELIVERY_FEE_INR);
      expect(p400.taxAmount).toBe(Math.round(400 * (DEFAULT_GST_TAX_RATE_PERCENT / 100)));
      expect(p400.totalPayable).toBe(400 + p400.deliveryFee + p400.taxAmount);

      const p2000 = computeOrderPricing(2000);
      expect(p2000.totalPayable).toBe(2000 + 30 + 100);
    });

    it('computes exact integer-rupee max subtotal for a total budget', () => {
      for (const budget of [100, 300, 500, 1000, 2000]) {
        const maxSub = maxSubtotalForTotalBudget(budget);
        expect(computeOrderPricing(maxSub).totalPayable).toBeLessThanOrEqual(budget);
        expect(computeOrderPricing(maxSub + 1).totalPayable).toBeGreaterThan(budget);
      }
      expect(maxSubtotalForTotalBudget(20)).toBe(0);
    });
  });

  describe('Budget policy validation including delivery fee + GST', () => {
    it('rejects subtotal ₹480 against budget ₹500 because total payable ₹534 > ₹500', () => {
      const evalRes = evaluateCartPolicy(
        { diet: 'veg', allergens: [], defaultBudget: 500 },
        [
          {
            dish: {
              id: 'D0001',
              name: 'Paneer Combo',
              vegType: 'veg',
              jainFriendly: false,
              allergens: [],
              price: 480,
            },
            quantity: 1,
          },
        ],
        { enforceProfileBudget: true },
      );

      expect(evalRes.allowed).toBe(false);
      expect(evalRes.budgetViolation).toBe(true);
      expect(evalRes.subtotal).toBe(480);
      expect(evalRes.deliveryFee).toBe(30);
      expect(evalRes.taxAmount).toBe(24);
      expect(evalRes.totalPayable).toBe(534);
      expect(evalRes.budgetReason).toContain('₹534');
      expect(evalRes.budgetReason).toContain('delivery');
      expect(evalRes.budgetReason).toContain('GST');
    });

    it('enforces high-value secondary approval gate strictly on totalPayable > ₹2,000', () => {
      const at2000 = evaluateCartPolicy(
        { diet: 'veg', allergens: [], defaultBudget: null },
        [
          {
            dish: {
              id: 'D0001',
              name: 'Family Thali',
              vegType: 'veg',
              jainFriendly: false,
              allergens: [],
              price: 1876,
            },
            quantity: 1,
          },
        ],
        { enforceProfileBudget: false },
      );
      expect(at2000.allowed).toBe(true);
      expect(at2000.subtotal).toBe(1876);
      expect(at2000.totalPayable).toBe(2000);
      expect(at2000.requiresHighValueApproval).toBe(false);

      const at2001 = evaluateCartPolicy(
        { diet: 'veg', allergens: [], defaultBudget: null },
        [
          {
            dish: {
              id: 'D0001',
              name: 'Family Thali',
              vegType: 'veg',
              jainFriendly: false,
              allergens: [],
              price: 1877,
            },
            quantity: 1,
          },
        ],
        { enforceProfileBudget: false },
      );
      expect(at2001.allowed).toBe(true);
      expect(at2001.subtotal).toBe(1877);
      expect(at2001.totalPayable).toBe(2001);
      expect(at2001.requiresHighValueApproval).toBe(true);

      const subtotalUnder2000TotalOver = evaluateCartPolicy(
        { diet: 'veg', allergens: [], defaultBudget: null },
        [
          {
            dish: {
              id: 'D0001',
              name: 'Family Thali',
              vegType: 'veg',
              jainFriendly: false,
              allergens: [],
              price: 1950,
            },
            quantity: 1,
          },
        ],
        { enforceProfileBudget: false },
      );
      expect(subtotalUnder2000TotalOver.subtotal).toBe(1950);
      expect(subtotalUnder2000TotalOver.totalPayable).toBe(2078);
      expect(subtotalUnder2000TotalOver.requiresHighValueApproval).toBe(true);
    });
  });

  describe('Language parsing: quantity, budget scope, ₹1,000 increase, bare replies', () => {
    it('parses two-person total budget', () => {
      const parsed = extractNormalizedFoodConstraints('dinner for two under ₹500');
      expect(parsed.quantity).toBe(2);
      expect(parsed.estimatedPartySize).toBe(2);
      expect(parsed.budgetScope).toBe('total_order');
      expect(parsed.maxTotalBudgetInr).toBe(500);
      expect(parsed.maxPerDishPriceInr).toBeNull();
    });

    it('parses per-dish budget separately from total budget', () => {
      const parsed = extractNormalizedFoodConstraints('order 2 dishes under ₹250 each');
      expect(parsed.quantity).toBe(2);
      expect(parsed.budgetScope).toBe('per_dish');
      expect(parsed.maxPerDishPriceInr).toBe(250);
      expect(parsed.maxTotalBudgetInr).toBeNull();
    });

    it('parses explicit budget increase with comma formatting ("₹1,000")', () => {
      const parsed = extractNormalizedFoodConstraints('Increase my budget to ₹1,000');
      expect(parsed.maxPriceInr).toBe(1000);
      expect(parsed.replaceBudget).toBe(true);
      expect(parsed.clearBudget).toBe(false);
    });

    it('parses budget removal and bare yes/yeah/no replies', () => {
      expect(extractNormalizedFoodConstraints('no budget limit').clearBudget).toBe(true);
      expect(extractNormalizedFoodConstraints('yes').intentSignals.isAmbiguousBareReply).toBe(true);
      expect(extractNormalizedFoodConstraints('yeah').intentSignals.isAmbiguousBareReply).toBe(true);
      expect(extractNormalizedFoodConstraints('haan').intentSignals.isAmbiguousBareReply).toBe(true);
      expect(extractNormalizedFoodConstraints('no').intentSignals.isAmbiguousBareReply).toBe(true);
      expect(
        extractNormalizedFoodConstraints('yes, order the paneer dosa').intentSignals
          .isAmbiguousBareReply,
      ).toBe(false);
    });
  });

  describe('Conversation constraint merging & explicit budget override', () => {
    it('replaces ₹500 cap with ₹1,000 without loosening vegOnly or allergens', () => {
      const turn1 = mergeConversationConstraints(undefined, {
        vegOnly: true,
        excludedAllergens: ['peanut'],
        excludedIngredients: ['onion'],
        maxTotalBudgetInr: 500,
      });
      const turn2 = mergeConversationConstraints(
        turn1,
        {
          excludedAllergens: [],
          excludedIngredients: [],
          maxTotalBudgetInr: 1000,
        },
        { replaceBudget: true },
      );

      expect(turn2?.vegOnly).toBe(true);
      expect(turn2?.excludedAllergens).toEqual(['peanut']);
      expect(turn2?.excludedIngredients).toEqual(['onion']);
      expect(turn2?.maxTotalBudgetInr).toBe(1000);
      expect(turn2?.budgetOverrideInr).toBe(1000);

      const effective = applyTurnConstraintsToProfile(
        { diet: 'nonveg', allergens: ['dairy'], defaultBudget: 500 },
        turn2,
      );
      expect(effective.diet).toBe('veg');
      expect(effective.allergens).toEqual(['dairy', 'peanut']);
      expect(effective.defaultBudget).toBe(1000);
    });

    it('keeps tightening when replaceBudget is false', () => {
      const turn1 = mergeConversationConstraints(undefined, {
        excludedAllergens: [],
        excludedIngredients: [],
        maxTotalBudgetInr: 500,
      });
      const turn2 = mergeConversationConstraints(turn1, {
        excludedAllergens: [],
        excludedIngredients: [],
        maxTotalBudgetInr: 1000,
      });
      expect(turn2?.maxTotalBudgetInr).toBe(500);
      expect(turn2?.budgetOverrideInr ?? null).toBeNull();
    });
  });

  describe('Closed restaurants: next opening time & no pre-order promise safeguard', () => {
    it('reports next opening IST time for daytime and overnight schedules', () => {
      // 03:45 IST (22:15 UTC prev day)
      const earlyMorningUtc = new Date('2026-12-26T22:15:00.000Z');
      const dayNext = getNextOpeningInfo('10:00-23:00', earlyMorningUtc);
      expect(dayNext.nextOpenTimeIst).toBe('10:00 IST today');

      const availClosedHours = checkRestaurantAvailability(true, '10:00-23:00', earlyMorningUtc);
      expect(availClosedHours.available).toBe(false);
      expect(availClosedHours.nextOpenTimeIst).toBe('10:00 IST today');
      expect(availClosedHours.reason).toContain('10:00 IST today');

      // 23:30 IST (18:00 UTC)
      const lateNightUtc = new Date('2026-12-27T18:00:00.000Z');
      const nextDay = getNextOpeningInfo('10:00-23:00', lateNightUtc);
      expect(nextDay.nextOpenTimeIst).toBe('10:00 IST tomorrow');

      // Overnight 18:00-02:00 at 15:00 IST (09:30 UTC)
      const afternoonUtc = new Date('2026-12-27T09:30:00.000Z');
      expect(getNextOpeningInfo('18:00-02:00', afternoonUtc).nextOpenTimeIst).toBe(
        '18:00 IST today',
      );

      // Explicit is_open=false must not fabricate a reopening time
      const hardClosed = checkRestaurantAvailability(false, '10:00-23:00', earlyMorningUtc);
      expect(hardClosed.available).toBe(false);
      expect(hardClosed.nextOpenTimeIst).toBeNull();
      expect(hardClosed.reason).toContain('no confirmed reopening time');
    });

    it('appends honest correction if assistant promises to pre-order from closed restaurant', () => {
      const guarded = ensureHonestClosedRestaurantNotice({
        replyText: "Sure, I'll pre-order your meal and schedule it for when they open.",
        toolTraces: [
          {
            toolCallId: 'tc_1',
            toolName: 'search_restaurants',
            args: { query: 'dosa' },
            status: 'success',
            durationMs: 12,
            summary: '0 matches',
            result: {
              emptyReasonBreakdown: {
                closedRestaurants: [
                  {
                    id: 'R001',
                    name: 'Test Closed Rest',
                    nextOpenTimeIst: '10:00 IST today',
                  },
                ],
              },
            },
          },
        ],
      });

      expect(guarded.appendedNotice).toBeTruthy();
      expect(guarded.text).toContain("can't pre-order");
      expect(guarded.text).toContain('10:00 IST today');
    });
  });
});
