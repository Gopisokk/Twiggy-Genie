import {
  HIGH_VALUE_THRESHOLD_INR,
  computeOrderPricing,
  normalizeAllergenList,
  type DietType,
  type VegType,
} from '@twiggy/shared';

export const ALLERGEN_LIMITATION_NOTICE =
  'Allergen compatibility is verified strictly against supplied restaurant dish metadata. Unlisted ingredients or kitchen cross-contamination cannot be ruled out.';

export interface PolicyUserContext {
  diet: DietType;
  allergens: readonly string[];
  defaultBudget?: number | null;
}

export interface PolicyDishInput {
  id: string;
  name: string;
  vegType: VegType;
  jainFriendly: boolean;
  allergens: readonly string[];
  price: number;
}

export interface DishPolicyEvaluation {
  allowed: boolean;
  dietViolation: boolean;
  allergenViolation: boolean;
  matchedAllergens: string[];
  reasons: string[];
}

export function checkDietCompliance(
  diet: DietType,
  dish: Pick<PolicyDishInput, 'vegType' | 'jainFriendly' | 'name'>,
): { allowed: boolean; reason: string | null } {
  switch (diet) {
    case 'veg': {
      if (dish.vegType !== 'veg') {
        return {
          allowed: false,
          reason: `Diet restriction (veg): "${dish.name}" is classified as "${dish.vegType}".`,
        };
      }
      return { allowed: true, reason: null };
    }
    case 'jain': {
      if (dish.vegType !== 'veg' || !dish.jainFriendly) {
        return {
          allowed: false,
          reason: `Diet restriction (jain): "${dish.name}" is not Jain-friendly (vegType=${dish.vegType}, jainFriendly=${String(dish.jainFriendly)}).`,
        };
      }
      return { allowed: true, reason: null };
    }
    case 'eggetarian': {
      if (dish.vegType === 'nonveg') {
        return {
          allowed: false,
          reason: `Diet restriction (eggetarian): "${dish.name}" is classified as "nonveg".`,
        };
      }
      return { allowed: true, reason: null };
    }
    case 'nonveg': {
      return { allowed: true, reason: null };
    }
  }
}

export function getEffectiveDishAllergens(
  dish: Pick<PolicyDishInput, 'vegType' | 'allergens'>,
): string[] {
  const combined = [...dish.allergens];
  if (dish.vegType === 'egg') {
    combined.push('egg');
  }
  return normalizeAllergenList(combined);
}

export function checkAllergenCompliance(
  restrictedAllergens: readonly string[],
  dish: Pick<PolicyDishInput, 'vegType' | 'allergens' | 'name'>,
  extraExcludeAllergens: readonly string[] = [],
): { allowed: boolean; matchedAllergens: string[]; reason: string | null } {
  const restricted = new Set(
    normalizeAllergenList([...restrictedAllergens, ...extraExcludeAllergens]),
  );

  if (restricted.size === 0) {
    return { allowed: true, matchedAllergens: [], reason: null };
  }

  const dishAllergens = getEffectiveDishAllergens(dish);
  const matchedAllergens = dishAllergens.filter((allergen) => restricted.has(allergen));

  if (matchedAllergens.length > 0) {
    return {
      allowed: false,
      matchedAllergens,
      reason: `Allergen restriction: "${dish.name}" contains restricted allergen(s): ${matchedAllergens.join(', ')}.`,
    };
  }

  return { allowed: true, matchedAllergens: [], reason: null };
}

export function evaluateDishPolicy(
  user: Pick<PolicyUserContext, 'diet' | 'allergens'>,
  dish: PolicyDishInput,
  extraExcludeAllergens: readonly string[] = [],
): DishPolicyEvaluation {
  const dietResult = checkDietCompliance(user.diet, dish);
  const allergenResult = checkAllergenCompliance(
    user.allergens,
    dish,
    extraExcludeAllergens,
  );

  const reasons: string[] = [];
  if (dietResult.reason) {
    reasons.push(dietResult.reason);
  }
  if (allergenResult.reason) {
    reasons.push(allergenResult.reason);
  }

  return {
    allowed: dietResult.allowed && allergenResult.allowed,
    dietViolation: !dietResult.allowed,
    allergenViolation: !allergenResult.allowed,
    matchedAllergens: allergenResult.matchedAllergens,
    reasons,
  };
}

export interface CartPolicyItem {
  dish: PolicyDishInput;
  quantity: number;
}

export interface CartPolicyEvaluation {
  allowed: boolean;
  subtotal: number;
  deliveryFee: number;
  taxRatePercent: number;
  taxAmount: number;
  totalPayable: number;
  requiresHighValueApproval: boolean;
  budgetViolation: boolean;
  budgetReason: string | null;
  itemViolations: Array<{
    dishId: string;
    dishName: string;
    reasons: string[];
  }>;
}

export function evaluateCartPolicy(
  user: PolicyUserContext,
  items: readonly CartPolicyItem[],
  options: {
    enforceProfileBudget?: boolean;
    explicitBudget?: number | null;
  } = {},
): CartPolicyEvaluation {
  let subtotal = 0;
  const itemViolations: CartPolicyEvaluation['itemViolations'] = [];

  for (const entry of items) {
    if (!Number.isInteger(entry.quantity) || entry.quantity <= 0) {
      itemViolations.push({
        dishId: entry.dish.id,
        dishName: entry.dish.name,
        reasons: [`Invalid quantity ${String(entry.quantity)}.`],
      });
      continue;
    }

    subtotal += entry.dish.price * entry.quantity;
    const dishEval = evaluateDishPolicy(user, entry.dish);
    if (!dishEval.allowed) {
      itemViolations.push({
        dishId: entry.dish.id,
        dishName: entry.dish.name,
        reasons: dishEval.reasons,
      });
    }
  }

  const pricing = computeOrderPricing(subtotal);
  const effectiveBudget =
    options.explicitBudget !== undefined
      ? options.explicitBudget
      : options.enforceProfileBudget
        ? (user.defaultBudget ?? null)
        : null;

  let budgetViolation = false;
  let budgetReason: string | null = null;
  if (effectiveBudget !== null && pricing.totalPayable > effectiveBudget) {
    budgetViolation = true;
    budgetReason = `Order total ₹${pricing.totalPayable} (subtotal ₹${subtotal} + delivery ₹${pricing.deliveryFee} + GST ${pricing.taxRatePercent}% ₹${pricing.taxAmount}) exceeds spending limit of ₹${effectiveBudget}.`;
  }

  // High-value secondary approval threshold (> ₹2,000) applies to total payable (subtotal + delivery + GST)
  const requiresHighValueApproval = pricing.totalPayable > HIGH_VALUE_THRESHOLD_INR;

  return {
    allowed: itemViolations.length === 0 && !budgetViolation,
    subtotal,
    deliveryFee: pricing.deliveryFee,
    taxRatePercent: pricing.taxRatePercent,
    taxAmount: pricing.taxAmount,
    totalPayable: pricing.totalPayable,
    requiresHighValueApproval,
    budgetViolation,
    budgetReason,
    itemViolations,
  };
}
