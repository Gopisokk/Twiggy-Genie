import { describe, expect, it } from 'vitest';
import { KNOWN_ALLERGENS, normalizeAllergenList } from '../../packages/shared/src/index.js';
import {
  checkAllergenCompliance,
  checkDietCompliance,
  evaluateCartPolicy,
  evaluateDishPolicy,
} from '../../packages/security/src/index.js';

describe('Deterministic Diet, Allergen, and Budget Policy Engine', () => {
  describe('Diet rules', () => {
    it('veg rejects egg and nonveg, allows veg', () => {
      expect(
        checkDietCompliance('veg', {
          name: 'Idli',
          vegType: 'veg',
          jainFriendly: false,
        }).allowed,
      ).toBe(true);
      expect(
        checkDietCompliance('veg', {
          name: 'Egg Fried Rice',
          vegType: 'egg',
          jainFriendly: false,
        }).allowed,
      ).toBe(false);
      expect(
        checkDietCompliance('veg', {
          name: 'Butter Chicken',
          vegType: 'nonveg',
          jainFriendly: false,
        }).allowed,
      ).toBe(false);
    });

    it('jain allows only veg AND jainFriendly=true', () => {
      expect(
        checkDietCompliance('jain', {
          name: 'Jain Dal',
          vegType: 'veg',
          jainFriendly: true,
        }).allowed,
      ).toBe(true);
      expect(
        checkDietCompliance('jain', {
          name: 'Masala Dosa',
          vegType: 'veg',
          jainFriendly: false,
        }).allowed,
      ).toBe(false);
      expect(
        checkDietCompliance('jain', {
          name: 'Egg Biryani',
          vegType: 'egg',
          jainFriendly: false,
        }).allowed,
      ).toBe(false);
      expect(
        checkDietCompliance('jain', {
          name: 'Prawn Curry',
          vegType: 'nonveg',
          jainFriendly: false,
        }).allowed,
      ).toBe(false);
    });

    it('eggetarian allows veg and egg, rejects nonveg', () => {
      expect(
        checkDietCompliance('eggetarian', {
          name: 'Dosa',
          vegType: 'veg',
          jainFriendly: false,
        }).allowed,
      ).toBe(true);
      expect(
        checkDietCompliance('eggetarian', {
          name: 'Egg Biryani',
          vegType: 'egg',
          jainFriendly: false,
        }).allowed,
      ).toBe(true);
      expect(
        checkDietCompliance('eggetarian', {
          name: 'Mutton Biryani',
          vegType: 'nonveg',
          jainFriendly: false,
        }).allowed,
      ).toBe(false);
    });

    it('nonveg allows all veg_types unless blocked by allergens', () => {
      const res = evaluateDishPolicy(
        { diet: 'nonveg', allergens: ['shellfish'] },
        {
          id: 'D9999',
          name: 'Prawn Curry',
          vegType: 'nonveg',
          jainFriendly: false,
          allergens: ['shellfish'],
          price: 450,
        },
      );
      expect(res.allowed).toBe(false);
      expect(res.dietViolation).toBe(false);
      expect(res.allergenViolation).toBe(true);
      expect(res.matchedAllergens).toEqual(['shellfish']);
    });
  });

  describe('Allergen rules across all supplied categories and edge cases', () => {
    it.each(KNOWN_ALLERGENS)('blocks supplied allergen category "%s"', (allergen) => {
      const res = checkAllergenCompliance([allergen], {
        name: `Test Dish (${allergen})`,
        vegType: 'veg',
        allergens: [allergen],
      });
      expect(res.allowed).toBe(false);
      expect(res.matchedAllergens).toContain(allergen);
    });

    it('normalizes case, hyphens, spaces, plurals, and aliases', () => {
      expect(
        normalizeAllergenList([
          'PEANUTS',
          'Tree Nuts',
          'tree-nut',
          'Shell Fish',
          'SOYA',
          'Milk',
          'Wheat',
          'Eggs',
        ]),
      ).toEqual(['peanut', 'tree_nut', 'shellfish', 'soy', 'dairy', 'gluten', 'egg']);

      const res = checkAllergenCompliance(['PEANUTS', 'Tree Nuts'], {
        name: 'Kaju Peanut Barfi',
        vegType: 'veg',
        allergens: ['tree_nut', 'peanut'],
      });
      expect(res.allowed).toBe(false);
      expect(res.matchedAllergens.sort()).toEqual(['peanut', 'tree_nut']);
    });

    it('handles empty allergen arrays safely and preserves unknown custom allergens', () => {
      const emptyRes = checkAllergenCompliance([], {
        name: 'Lemon Rice',
        vegType: 'veg',
        allergens: ['peanut'],
      });
      expect(emptyRes.allowed).toBe(true);

      const unknownRes = checkAllergenCompliance(['Sesame Seeds'], {
        name: 'Tahini Salad',
        vegType: 'veg',
        allergens: ['sesame_seeds'],
      });
      expect(unknownRes.allowed).toBe(false);
      expect(unknownRes.matchedAllergens).toEqual(['sesame_seeds']);
    });

    it('implicitly treats egg vegType as containing egg allergen', () => {
      const res = checkAllergenCompliance(['egg'], {
        name: 'Egg Roll',
        vegType: 'egg',
        allergens: [],
      });
      expect(res.allowed).toBe(false);
      expect(res.matchedAllergens).toEqual(['egg']);
    });
  });

  describe('Cart policy, authoritative subtotal, budget, and > ₹2,000 threshold', () => {
    it('rechecks every item in cart and catches violations after cart edits', () => {
      const evalRes = evaluateCartPolicy(
        { diet: 'veg', allergens: ['peanut'], defaultBudget: 600 },
        [
          {
            dish: {
              id: 'D0005',
              name: 'Idli Sambar',
              vegType: 'veg',
              jainFriendly: true,
              allergens: [],
              price: 250,
            },
            quantity: 1,
          },
          {
            dish: {
              id: 'D0010',
              name: 'Lemon Rice',
              vegType: 'veg',
              jainFriendly: true,
              allergens: ['peanut'],
              price: 200,
            },
            quantity: 1,
          },
        ],
        { enforceProfileBudget: true },
      );

      expect(evalRes.allowed).toBe(false);
      expect(evalRes.subtotal).toBe(450);
      expect(evalRes.itemViolations).toHaveLength(1);
      expect(evalRes.itemViolations[0]?.dishId).toBe('D0010');
    });

    it('enforces budget limits and high-value > ₹2,000 totalPayable threshold strictly', () => {
      const exact2000 = evaluateCartPolicy(
        { diet: 'veg', allergens: [], defaultBudget: 2500 },
        [
          {
            dish: {
              id: 'D0001',
              name: 'Dosa',
              vegType: 'veg',
              jainFriendly: false,
              allergens: [],
              price: 1876,
            },
            quantity: 1,
          },
        ],
        { enforceProfileBudget: true },
      );
      expect(exact2000.allowed).toBe(true);
      expect(exact2000.subtotal).toBe(1876);
      expect(exact2000.totalPayable).toBe(2000);
      expect(exact2000.requiresHighValueApproval).toBe(false);

      const above2000ByFees = evaluateCartPolicy(
        { diet: 'veg', allergens: [], defaultBudget: 5000 },
        [
          {
            dish: {
              id: 'D0001',
              name: 'Dosa',
              vegType: 'veg',
              jainFriendly: false,
              allergens: [],
              price: 1877,
            },
            quantity: 1,
          },
        ],
        { enforceProfileBudget: true },
      );
      expect(above2000ByFees.allowed).toBe(true);
      expect(above2000ByFees.subtotal).toBe(1877);
      expect(above2000ByFees.totalPayable).toBe(2001);
      expect(above2000ByFees.requiresHighValueApproval).toBe(true);

      const above2000 = evaluateCartPolicy(
        { diet: 'veg', allergens: [], defaultBudget: 5000 },
        [
          {
            dish: {
              id: 'D0001',
              name: 'Dosa',
              vegType: 'veg',
              jainFriendly: false,
              allergens: [],
              price: 201,
            },
            quantity: 10,
          },
        ],
        { enforceProfileBudget: true },
      );
      expect(above2000.allowed).toBe(true);
      expect(above2000.subtotal).toBe(2010);
      expect(above2000.totalPayable).toBe(2141);
      expect(above2000.requiresHighValueApproval).toBe(true);

      const overBudget = evaluateCartPolicy(
        { diet: 'veg', allergens: [], defaultBudget: 500 },
        [
          {
            dish: {
              id: 'D0001',
              name: 'Dosa',
              vegType: 'veg',
              jainFriendly: false,
              allergens: [],
              price: 300,
            },
            quantity: 2,
          },
        ],
        { enforceProfileBudget: true },
      );
      expect(overBudget.allowed).toBe(false);
      expect(overBudget.budgetViolation).toBe(true);
    });
  });
});
