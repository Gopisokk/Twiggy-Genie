import { Prisma, prisma } from '@twiggy/database';
import { evaluateCartPolicy, evaluateDishPolicy, recordAuditEvent } from '@twiggy/security';
import {
  HIGH_VALUE_THRESHOLD_INR,
  calculateEtaMinutes,
  checkRestaurantAvailability,
  computeOrderPricing,
  normalizeAllergenList,
  type AddToCartInput,
  type CartOutput,
  type DietType,
  type TurnConstraints,
  type UpdateCartItemInput,
  type VegType,
} from '@twiggy/shared';
import type { AuthContext } from './auth-service.js';
import { getDeliveryModelConfig } from './catalog-service.js';
import { AppError } from './errors.js';

const DIET_STRICTNESS: Record<DietType, number> = {
  nonveg: 0,
  eggetarian: 1,
  veg: 2,
  jain: 3,
};

/**
 * Merges optional turn/request constraints into an effective read-only policy profile.
 * Strictly tightening-only: never loosens diet, removes allergens, or raises budget.
 */
export function applyTurnConstraintsToProfile(
  profile: { diet: DietType; allergens: string[]; defaultBudget: number | null },
  constraints?: TurnConstraints,
): { diet: DietType; allergens: string[]; defaultBudget: number | null } {
  if (!constraints) {
    return profile;
  }

  let diet: DietType = profile.diet;
  if (constraints.jainFriendly === true && DIET_STRICTNESS.jain > DIET_STRICTNESS[diet]) {
    diet = 'jain';
  } else if (constraints.vegOnly === true && DIET_STRICTNESS.veg > DIET_STRICTNESS[diet]) {
    diet = 'veg';
  }

  const allergens = normalizeAllergenList([
    ...profile.allergens,
    ...(constraints.excludedAllergens ?? []),
  ]);

  let defaultBudget = profile.defaultBudget;
  // Explicit user-typed budget update in conversation (e.g. "increase budget to ₹1,000")
  // may replace the previous spending cap without ever loosening diet or allergen rules.
  if (
    constraints.budgetOverrideInr !== undefined &&
    constraints.budgetOverrideInr !== null
  ) {
    defaultBudget = constraints.budgetOverrideInr;
  } else if (
    constraints.maxTotalBudgetInr !== undefined &&
    constraints.maxTotalBudgetInr !== null
  ) {
    defaultBudget =
      defaultBudget === null
        ? constraints.maxTotalBudgetInr
        : Math.min(defaultBudget, constraints.maxTotalBudgetInr);
  }

  return { diet, allergens, defaultBudget };
}

/**
 * Merges conversation constraints across turns.
 * Safety constraints (vegOnly, jainFriendly, excludedAllergens, excludedIngredients)
 * remain strictly tightening-only unless explicitly cleared via `clearFilters`.
 * Spending cap allows explicit user budget increases (`replaceBudget: true`) or removals (`clearBudget: true`).
 */
export function mergeConversationConstraints(
  prev: TurnConstraints | undefined,
  next: TurnConstraints | undefined,
  options: {
    replaceBudget?: boolean;
    clearBudget?: boolean;
    clearFilters?: boolean;
  } = {},
): TurnConstraints | undefined {
  if (options.clearFilters) return undefined;
  if (!prev && !next && !options.clearBudget) return undefined;

  let maxTotalBudgetInr: number | null = prev?.maxTotalBudgetInr ?? null;
  let budgetOverrideInr: number | null = prev?.budgetOverrideInr ?? null;

  if (options.clearBudget) {
    maxTotalBudgetInr = null;
    budgetOverrideInr = null;
  } else if (options.replaceBudget && next?.maxTotalBudgetInr) {
    maxTotalBudgetInr = next.maxTotalBudgetInr;
    budgetOverrideInr = next.maxTotalBudgetInr;
  } else if (next?.maxTotalBudgetInr !== undefined && next.maxTotalBudgetInr !== null) {
    if (next.budgetOverrideInr !== undefined && next.budgetOverrideInr !== null) {
      maxTotalBudgetInr = next.budgetOverrideInr;
      budgetOverrideInr = next.budgetOverrideInr;
    } else if (maxTotalBudgetInr === null) {
      maxTotalBudgetInr = next.maxTotalBudgetInr;
    } else {
      maxTotalBudgetInr = Math.min(maxTotalBudgetInr, next.maxTotalBudgetInr);
    }
  }

  const maxPerDishPriceInr = options.clearBudget
    ? null
    : options.replaceBudget && next?.maxPerDishPriceInr !== undefined
      ? next.maxPerDishPriceInr
      : next?.maxPerDishPriceInr ?? prev?.maxPerDishPriceInr ?? null;

  const requestedQuantity =
    next?.requestedQuantity ?? prev?.requestedQuantity ?? null;

  const merged: TurnConstraints = {
    vegOnly: Boolean(prev?.vegOnly || next?.vegOnly) || undefined,
    jainFriendly: Boolean(prev?.jainFriendly || next?.jainFriendly) || undefined,
    excludedAllergens: normalizeAllergenList([
      ...(prev?.excludedAllergens ?? []),
      ...(next?.excludedAllergens ?? []),
    ]),
    excludedIngredients: [
      ...new Set([
        ...(prev?.excludedIngredients ?? []).map((x) => x.trim().toLowerCase()),
        ...(next?.excludedIngredients ?? []).map((x) => x.trim().toLowerCase()),
      ]),
    ].filter(Boolean),
    maxTotalBudgetInr,
    maxPerDishPriceInr,
    requestedQuantity,
    budgetOverrideInr,
  };

  const isEmpty =
    !merged.vegOnly &&
    !merged.jainFriendly &&
    merged.excludedAllergens.length === 0 &&
    merged.excludedIngredients.length === 0 &&
    !merged.maxTotalBudgetInr &&
    !merged.maxPerDishPriceInr &&
    !merged.requestedQuantity &&
    !merged.budgetOverrideInr;
  return isEmpty ? undefined : merged;
}

export function mergeTighterTurnConstraints(
  prev?: TurnConstraints,
  next?: TurnConstraints,
): TurnConstraints | undefined {
  if (!prev && !next) return undefined;
  const maxBudgetCandidates = [prev?.maxTotalBudgetInr, next?.maxTotalBudgetInr].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0,
  );
  return {
    vegOnly: Boolean(prev?.vegOnly || next?.vegOnly) || undefined,
    jainFriendly: Boolean(prev?.jainFriendly || next?.jainFriendly) || undefined,
    excludedAllergens: normalizeAllergenList([
      ...(prev?.excludedAllergens ?? []),
      ...(next?.excludedAllergens ?? []),
    ]),
    excludedIngredients: [
      ...new Set([
        ...(prev?.excludedIngredients ?? []).map((x) => x.trim().toLowerCase()),
        ...(next?.excludedIngredients ?? []).map((x) => x.trim().toLowerCase()),
      ]),
    ].filter(Boolean),
    maxTotalBudgetInr:
      maxBudgetCandidates.length > 0 ? Math.min(...maxBudgetCandidates) : null,
    maxPerDishPriceInr: next?.maxPerDishPriceInr ?? prev?.maxPerDishPriceInr ?? null,
    requestedQuantity: next?.requestedQuantity ?? prev?.requestedQuantity ?? null,
    budgetOverrideInr:
      next?.budgetOverrideInr ?? prev?.budgetOverrideInr ?? null,
  };
}

export function findExcludedIngredientMatches(
  dishName: string,
  excludedIngredients?: readonly string[],
): string[] {
  if (!excludedIngredients || excludedIngredients.length === 0) return [];
  const lowerName = dishName.toLowerCase();
  const hits: string[] = [];
  for (const rawTerm of excludedIngredients) {
    const term = rawTerm.trim().toLowerCase();
    if (!term) continue;
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`\\b${escaped}s?\\b`, 'i');
    if (regex.test(lowerName) && !hits.includes(term)) {
      hits.push(term);
    }
  }
  return hits;
}

export async function assertSameCityOrder(
  userId: string,
  userCity: string,
  restaurantCity: string,
  restaurantName: string,
  restaurantOriginalId: string,
): Promise<void> {
  if (restaurantCity.trim().toLowerCase() !== userCity.trim().toLowerCase()) {
    await recordAuditEvent({
      userId,
      action: 'CROSS_CITY_ORDER_BLOCKED',
      resourceId: restaurantOriginalId,
      outcome: 'BLOCKED',
      details: { userCity, restaurantCity },
    });
    throw new AppError(
      'CROSS_CITY_ORDER',
      422,
      `Cannot order from "${restaurantName}" in ${restaurantCity} while your delivery city is ${userCity}. Change your delivery city in Profile first or pick a restaurant in ${userCity}.`,
    );
  }
}

type CartWithItems = Prisma.CartGetPayload<{
  include: {
    restaurant: true;
    items: {
      include: {
        dish: {
          include: {
            restaurant: true;
          };
        };
      };
    };
  };
}>;

export function formatCartOutput(
  auth: AuthContext,
  cart: CartWithItems,
): CartOutput {
  const deliveryCfg = getDeliveryModelConfig();
  const sortedItems = [...cart.items].sort((a, b) =>
    a.dish.originalId.localeCompare(b.dish.originalId),
  );

  let subtotal = 0;
  let itemCount = 0;
  let maxPrep = 0;

  const formattedItems = sortedItems.map((item) => {
    const unitPrice = item.dish.price;
    const lineTotal = unitPrice * item.quantity;
    subtotal += lineTotal;
    itemCount += item.quantity;
    if (item.dish.prepMinutes > maxPrep) {
      maxPrep = item.dish.prepMinutes;
    }

    return {
      dishId: item.dish.originalId,
      dishName: item.dish.name,
      restaurantId: item.dish.restaurant.originalId,
      restaurantName: item.dish.restaurant.name,
      vegType: item.dish.vegType as VegType,
      jainFriendly: item.dish.jainFriendly,
      spiceLevel: item.dish.spiceLevel,
      allergens: item.dish.allergens,
      unitPrice,
      quantity: item.quantity,
      lineTotal,
      prepMinutes: item.dish.prepMinutes,
    };
  });

  const estimatedEtaMinutes =
    cart.restaurant && formattedItems.length > 0
      ? calculateEtaMinutes({
          prepMinutes: maxPrep,
          restaurantLat: cart.restaurant.latitude,
          restaurantLng: cart.restaurant.longitude,
          deliveryLat: auth.profile.latitude,
          deliveryLng: auth.profile.longitude,
          speedKmh: deliveryCfg.speedKmh,
          dispatchOverheadMinutes: deliveryCfg.dispatchOverheadMinutes,
        }).totalEtaMinutes
      : null;

  const budgetLimit = auth.profile.defaultBudget;
  const pricing = computeOrderPricing(subtotal);
  return {
    cartId: cart.id,
    version: cart.version,
    restaurantId: cart.restaurant?.originalId ?? null,
    restaurantName: cart.restaurant?.name ?? null,
    items: formattedItems,
    itemCount,
    subtotal,
    deliveryFee: pricing.deliveryFee,
    taxRatePercent: pricing.taxRatePercent,
    taxAmount: pricing.taxAmount,
    totalPayable: pricing.totalPayable,
    estimatedEtaMinutes,
    requiresHighValueApproval: pricing.totalPayable > HIGH_VALUE_THRESHOLD_INR,
    budgetLimit,
    exceedsBudget: budgetLimit !== null && pricing.totalPayable > budgetLimit,
    updatedAt: cart.updatedAt.toISOString(),
  };
}

async function fetchActiveCart(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<CartWithItems> {
  // Serialize active-cart creation and mutation per user (paired with PostgreSQL partial unique index)
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;

  const existing = await tx.cart.findFirst({
    where: { userId, status: 'ACTIVE' },
    orderBy: { updatedAt: 'desc' },
    include: {
      restaurant: true,
      items: {
        include: {
          dish: {
            include: {
              restaurant: true,
            },
          },
        },
      },
    },
  });

  if (existing) {
    await tx.$queryRaw`SELECT id FROM carts WHERE id = ${existing.id} FOR UPDATE`;
    return existing;
  }

  return tx.cart.create({
    data: {
      userId,
      status: 'ACTIVE',
      version: 1,
    },
    include: {
      restaurant: true,
      items: {
        include: {
          dish: {
            include: {
              restaurant: true,
            },
          },
        },
      },
    },
  });
}

async function invalidatePendingConfirmations(
  tx: Prisma.TransactionClient,
  userId: string,
  cartId: string,
): Promise<void> {
  await tx.orderConfirmation.updateMany({
    where: {
      userId,
      cartId,
      consumedAt: null,
    },
    data: {
      expiresAt: new Date(0),
    },
  });
}

export async function viewCart(auth: AuthContext): Promise<CartOutput> {
  const cart = await prisma.$transaction((tx) => fetchActiveCart(tx, auth.userId));
  return formatCartOutput(auth, cart);
}

export async function clearCart(
  auth: AuthContext,
  options: { tx?: Prisma.TransactionClient; afterCommit?: Array<() => void> } = {},
): Promise<CartOutput> {
  const runInTx = async (tx: Prisma.TransactionClient) => {
    const cart = await fetchActiveCart(tx, auth.userId);
    await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
    await invalidatePendingConfirmations(tx, auth.userId, cart.id);

    return tx.cart.update({
      where: { id: cart.id },
      data: {
        restaurantId: null,
        version: { increment: 1 },
      },
      include: {
        restaurant: true,
        items: {
          include: {
            dish: { include: { restaurant: true } },
          },
        },
      },
    });
  };

  const updated = options.tx ? await runInTx(options.tx) : await prisma.$transaction(runInTx);

  const emit = () => {
    void recordAuditEvent({
      userId: auth.userId,
      action: 'CART_CLEAR',
      resourceId: updated.id,
      outcome: 'ALLOWED',
    });
  };
  if (options.tx && options.afterCommit) {
    options.afterCommit.push(emit);
  } else if (!options.tx) {
    await recordAuditEvent({
      userId: auth.userId,
      action: 'CART_CLEAR',
      resourceId: updated.id,
      outcome: 'ALLOWED',
    });
  }

  return formatCartOutput(auth, updated);
}

export async function addToCart(
  auth: AuthContext,
  input: AddToCartInput,
  now: Date = new Date(),
  options: {
    replaceRestaurantCart?: boolean;
    ignoreProfileBudget?: boolean;
    constraints?: TurnConstraints;
    tx?: Prisma.TransactionClient;
    afterCommit?: Array<() => void>;
  } = {},
): Promise<CartOutput> {
  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 25) {
    throw new AppError(
      'INVALID_QUANTITY',
      400,
      'Quantity must be an integer between 1 and 25.',
    );
  }

  const db = options.tx ?? prisma;
  const dish = await db.dish.findFirst({
    where: {
      OR: [
        { originalId: { equals: input.dishId, mode: 'insensitive' } },
        { id: input.dishId },
      ],
    },
    include: { restaurant: true },
  });

  if (!dish) {
    throw new AppError('DISH_NOT_FOUND', 404, `Dish "${input.dishId}" was not found.`);
  }

  // Finding 4: Reject cross-city orders deterministically
  await assertSameCityOrder(
    auth.userId,
    auth.profile.city,
    dish.restaurant.city,
    dish.restaurant.name,
    dish.restaurant.originalId,
  );

  const availability = checkRestaurantAvailability(
    dish.restaurant.isOpen,
    dish.restaurant.openingHours,
    now,
  );

  if (!availability.available) {
    if (!options.tx) {
      await recordAuditEvent({
        userId: auth.userId,
        action: 'CART_ADD_BLOCKED_CLOSED',
        resourceId: dish.originalId,
        outcome: 'BLOCKED',
        details: { restaurantId: dish.restaurant.originalId, reason: availability.reason },
      });
    }
    throw new AppError(
      'RESTAURANT_CLOSED',
      409,
      `Cannot order from "${dish.restaurant.name}" (${dish.restaurant.originalId}): ${availability.reason}`,
    );
  }

  // Finding 3: Apply current-message/turn diet, allergen, ingredient & budget restrictions
  const effectiveProfile = applyTurnConstraintsToProfile(
    auth.profile,
    options.constraints,
  );
  const excludedIngHits = findExcludedIngredientMatches(
    dish.name,
    options.constraints?.excludedIngredients,
  );
  if (excludedIngHits.length > 0) {
    if (!options.tx) {
      await recordAuditEvent({
        userId: auth.userId,
        action: 'CART_ADD_BLOCKED_EXCLUDED_INGREDIENT',
        resourceId: dish.originalId,
        outcome: 'BLOCKED',
        details: { excludedIngHits },
      });
    }
    throw new AppError(
      'POLICY_VIOLATION',
      422,
      `"${dish.name}" matches your excluded ingredient(s): ${excludedIngHits.join(', ')}.`,
      { excludedIngredients: excludedIngHits },
    );
  }

  const dishPolicy = evaluateDishPolicy(effectiveProfile, {
    id: dish.originalId,
    name: dish.name,
    vegType: dish.vegType as VegType,
    jainFriendly: dish.jainFriendly,
    allergens: dish.allergens,
    price: dish.price,
  });

  if (!dishPolicy.allowed) {
    if (!options.tx) {
      await recordAuditEvent({
        userId: auth.userId,
        action: 'CART_ADD_BLOCKED_POLICY',
        resourceId: dish.originalId,
        outcome: 'BLOCKED',
        details: {
          diet: effectiveProfile.diet,
          allergens: effectiveProfile.allergens,
          reasons: dishPolicy.reasons,
        },
      });
    }
    throw new AppError('POLICY_VIOLATION', 422, dishPolicy.reasons.join(' '), {
      dietViolation: dishPolicy.dietViolation,
      allergenViolation: dishPolicy.allergenViolation,
      matchedAllergens: dishPolicy.matchedAllergens,
    });
  }

  const runInTx = async (tx: Prisma.TransactionClient) => {
    const cart = await fetchActiveCart(tx, auth.userId);

    if (
      cart.restaurantId &&
      cart.restaurantId !== dish.restaurantId &&
      cart.items.length > 0
    ) {
      if (options.replaceRestaurantCart) {
        await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
        cart.items = [];
      } else {
        throw new AppError(
          'MIXED_RESTAURANT_CART',
          409,
          `Your cart already contains items from "${cart.restaurant?.name ?? cart.restaurantId}". Clear the cart before ordering from "${dish.restaurant.name}".`,
        );
      }
    }

    const existingItem = cart.items.find((item) => item.dishId === dish.id);
    const nextQuantity = (existingItem?.quantity ?? 0) + input.quantity;
    if (nextQuantity > 25) {
      throw new AppError(
        'INVALID_QUANTITY',
        400,
        `Total quantity for "${dish.name}" cannot exceed 25 (requested total: ${nextQuantity}).`,
      );
    }

    const prospectiveItems = [
      ...cart.items
        .filter((item) => item.dishId !== dish.id)
        .map((item) => ({
          dish: {
            id: item.dish.originalId,
            name: item.dish.name,
            vegType: item.dish.vegType as VegType,
            jainFriendly: item.dish.jainFriendly,
            allergens: item.dish.allergens,
            price: item.dish.price,
          },
          quantity: item.quantity,
        })),
      {
        dish: {
          id: dish.originalId,
          name: dish.name,
          vegType: dish.vegType as VegType,
          jainFriendly: dish.jainFriendly,
          allergens: dish.allergens,
          price: dish.price,
        },
        quantity: nextQuantity,
      },
    ];

    const enforceBudget =
      !options.ignoreProfileBudget ||
      options.constraints?.maxTotalBudgetInr !== undefined;
    const cartPolicy = evaluateCartPolicy(effectiveProfile, prospectiveItems, {
      enforceProfileBudget: enforceBudget,
    });

    if (!cartPolicy.allowed) {
      const message =
        cartPolicy.budgetReason ??
        cartPolicy.itemViolations.flatMap((v) => v.reasons).join(' ');
      throw new AppError(
        cartPolicy.budgetViolation ? 'BUDGET_EXCEEDED' : 'POLICY_VIOLATION',
        422,
        message,
        {
          subtotal: cartPolicy.subtotal,
          budgetLimit: effectiveProfile.defaultBudget,
          requiresHighValueApproval: cartPolicy.requiresHighValueApproval,
        },
      );
    }

    await tx.cartItem.upsert({
      where: {
        cartId_dishId: {
          cartId: cart.id,
          dishId: dish.id,
        },
      },
      update: {
        quantity: nextQuantity,
        unitPrice: dish.price,
      },
      create: {
        cartId: cart.id,
        dishId: dish.id,
        quantity: nextQuantity,
        unitPrice: dish.price,
      },
    });

    await invalidatePendingConfirmations(tx, auth.userId, cart.id);

    return tx.cart.update({
      where: { id: cart.id },
      data: {
        restaurantId: dish.restaurantId,
        version: { increment: 1 },
      },
      include: {
        restaurant: true,
        items: {
          include: {
            dish: { include: { restaurant: true } },
          },
        },
      },
    });
  };

  const updated = options.tx ? await runInTx(options.tx) : await prisma.$transaction(runInTx);

  const emit = () => {
    void recordAuditEvent({
      userId: auth.userId,
      action: 'CART_ADD',
      resourceId: dish.originalId,
      outcome: 'ALLOWED',
      details: { quantity: input.quantity, cartVersion: updated.version },
    });
  };
  if (options.tx && options.afterCommit) {
    options.afterCommit.push(emit);
  } else if (!options.tx) {
    await recordAuditEvent({
      userId: auth.userId,
      action: 'CART_ADD',
      resourceId: dish.originalId,
      outcome: 'ALLOWED',
      details: { quantity: input.quantity, cartVersion: updated.version },
    });
  }

  return formatCartOutput(auth, updated);
}

export async function updateCartItem(
  auth: AuthContext,
  input: UpdateCartItemInput,
  now: Date = new Date(),
  options: {
    ignoreProfileBudget?: boolean;
    constraints?: TurnConstraints;
    tx?: Prisma.TransactionClient;
    afterCommit?: Array<() => void>;
  } = {},
): Promise<CartOutput> {
  if (!Number.isInteger(input.quantity) || input.quantity < 0 || input.quantity > 25) {
    throw new AppError(
      'INVALID_QUANTITY',
      400,
      'Quantity must be an integer between 0 and 25.',
    );
  }

  const db = options.tx ?? prisma;
  const dish = await db.dish.findFirst({
    where: {
      OR: [
        { originalId: { equals: input.dishId, mode: 'insensitive' } },
        { id: input.dishId },
      ],
    },
    include: { restaurant: true },
  });

  if (!dish) {
    throw new AppError('DISH_NOT_FOUND', 404, `Dish "${input.dishId}" was not found.`);
  }

  if (input.quantity > 0) {
    await assertSameCityOrder(
      auth.userId,
      auth.profile.city,
      dish.restaurant.city,
      dish.restaurant.name,
      dish.restaurant.originalId,
    );
  }

  const effectiveProfile = applyTurnConstraintsToProfile(
    auth.profile,
    options.constraints,
  );

  const runInTx = async (tx: Prisma.TransactionClient) => {
    const cart = await fetchActiveCart(tx, auth.userId);
    const existingItem = cart.items.find((item) => item.dishId === dish.id);

    if (!existingItem && input.quantity === 0) {
      return cart;
    }

    if (input.quantity > 0) {
      const availability = checkRestaurantAvailability(
        dish.restaurant.isOpen,
        dish.restaurant.openingHours,
        now,
      );
      if (!availability.available) {
        throw new AppError(
          'RESTAURANT_CLOSED',
          409,
          `Cannot update cart for "${dish.restaurant.name}": ${availability.reason}`,
        );
      }

      const excludedIngHits = findExcludedIngredientMatches(
        dish.name,
        options.constraints?.excludedIngredients,
      );
      if (excludedIngHits.length > 0) {
        throw new AppError(
          'POLICY_VIOLATION',
          422,
          `"${dish.name}" matches your excluded ingredient(s): ${excludedIngHits.join(', ')}.`,
        );
      }

      if (
        cart.restaurantId &&
        cart.restaurantId !== dish.restaurantId &&
        cart.items.length > 0
      ) {
        throw new AppError(
          'MIXED_RESTAURANT_CART',
          409,
          `Your cart contains items from "${cart.restaurant?.name ?? cart.restaurantId}".`,
        );
      }

      const prospectiveItems = [
        ...cart.items
          .filter((item) => item.dishId !== dish.id)
          .map((item) => ({
            dish: {
              id: item.dish.originalId,
              name: item.dish.name,
              vegType: item.dish.vegType as VegType,
              jainFriendly: item.dish.jainFriendly,
              allergens: item.dish.allergens,
              price: item.dish.price,
            },
            quantity: item.quantity,
          })),
        {
          dish: {
            id: dish.originalId,
            name: dish.name,
            vegType: dish.vegType as VegType,
            jainFriendly: dish.jainFriendly,
            allergens: dish.allergens,
            price: dish.price,
          },
          quantity: input.quantity,
        },
      ];

      const enforceBudget =
        !options.ignoreProfileBudget ||
        options.constraints?.maxTotalBudgetInr !== undefined;
      const cartPolicy = evaluateCartPolicy(effectiveProfile, prospectiveItems, {
        enforceProfileBudget: enforceBudget,
      });
      if (!cartPolicy.allowed) {
        const message =
          cartPolicy.budgetReason ??
          cartPolicy.itemViolations.flatMap((v) => v.reasons).join(' ');
        throw new AppError(
          cartPolicy.budgetViolation ? 'BUDGET_EXCEEDED' : 'POLICY_VIOLATION',
          422,
          message,
        );
      }

      await tx.cartItem.upsert({
        where: { cartId_dishId: { cartId: cart.id, dishId: dish.id } },
        update: { quantity: input.quantity, unitPrice: dish.price },
        create: {
          cartId: cart.id,
          dishId: dish.id,
          quantity: input.quantity,
          unitPrice: dish.price,
        },
      });
    } else if (existingItem) {
      await tx.cartItem.delete({
        where: { id: existingItem.id },
      });
    }

    const remainingCount = await tx.cartItem.count({ where: { cartId: cart.id } });
    await invalidatePendingConfirmations(tx, auth.userId, cart.id);

    return tx.cart.update({
      where: { id: cart.id },
      data: {
        restaurantId: remainingCount > 0 ? dish.restaurantId : null,
        version: { increment: 1 },
      },
      include: {
        restaurant: true,
        items: {
          include: {
            dish: { include: { restaurant: true } },
          },
        },
      },
    });
  };

  const updated = options.tx ? await runInTx(options.tx) : await prisma.$transaction(runInTx);

  const emit = () => {
    void recordAuditEvent({
      userId: auth.userId,
      action: 'CART_UPDATE_ITEM',
      resourceId: dish.originalId,
      outcome: 'ALLOWED',
      details: { quantity: input.quantity, cartVersion: updated.version },
    });
  };
  if (options.tx && options.afterCommit) {
    options.afterCommit.push(emit);
  } else if (!options.tx) {
    await recordAuditEvent({
      userId: auth.userId,
      action: 'CART_UPDATE_ITEM',
      resourceId: dish.originalId,
      outcome: 'ALLOWED',
      details: { quantity: input.quantity, cartVersion: updated.version },
    });
  }

  return formatCartOutput(auth, updated);
}
