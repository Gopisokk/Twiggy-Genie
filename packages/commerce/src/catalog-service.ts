import { prisma, type Dish, type Restaurant } from '@twiggy/database';
import {
  ALLERGEN_LIMITATION_NOTICE,
  UNTRUSTED_CATALOG_NOTICE,
  evaluateDishPolicy,
  recordAuditEvent,
  scanForPromptInjection,
} from '@twiggy/security';
import {
  DEFAULT_DELIVERY_SPEED_KMH,
  DEFAULT_DISPATCH_OVERHEAD_MINUTES,
  calculateEtaMinutes,
  checkRestaurantAvailability,
  haversineDistanceKm,
  maxSubtotalForTotalBudget,
  normalizeAllergenList,
  type GetMenuInput,
  type GetMenuOutput,
  type SearchRestaurantsInput,
  type SearchRestaurantsOutput,
  type TurnConstraints,
  type VegType,
} from '@twiggy/shared';
import type { AuthContext } from './auth-service.js';
import { applyTurnConstraintsToProfile } from './cart-service.js';
import { AppError } from './errors.js';

export function getDeliveryModelConfig(): {
  speedKmh: number;
  dispatchOverheadMinutes: number;
} {
  const speed = Number(process.env.DELIVERY_SPEED_KMH ?? DEFAULT_DELIVERY_SPEED_KMH);
  const overhead = Number(
    process.env.DISPATCH_OVERHEAD_MINUTES ?? DEFAULT_DISPATCH_OVERHEAD_MINUTES,
  );
  return {
    speedKmh: Number.isFinite(speed) && speed > 0 ? speed : DEFAULT_DELIVERY_SPEED_KMH,
    dispatchOverheadMinutes:
      Number.isFinite(overhead) && overhead >= 0
        ? overhead
        : DEFAULT_DISPATCH_OVERHEAD_MINUTES,
  };
}

function buildDishSummary(
  auth: AuthContext,
  dish: Dish,
  restaurant: Restaurant,
  extraExcludeAllergens: readonly string[] = [],
  effectiveProfile?: { diet: AuthContext['profile']['diet']; allergens: string[]; defaultBudget: number | null },
) {
  const deliveryCfg = getDeliveryModelConfig();
  const eta = calculateEtaMinutes({
    prepMinutes: dish.prepMinutes,
    restaurantLat: restaurant.latitude,
    restaurantLng: restaurant.longitude,
    deliveryLat: auth.profile.latitude,
    deliveryLng: auth.profile.longitude,
    speedKmh: deliveryCfg.speedKmh,
    dispatchOverheadMinutes: deliveryCfg.dispatchOverheadMinutes,
  });

  const policy = evaluateDishPolicy(
    effectiveProfile ?? auth.profile,
    {
      id: dish.originalId,
      name: dish.name,
      vegType: dish.vegType as VegType,
      jainFriendly: dish.jainFriendly,
      allergens: dish.allergens,
      price: dish.price,
    },
    extraExcludeAllergens,
  );

  return {
    id: dish.originalId,
    restaurantId: restaurant.originalId,
    name: dish.name,
    vegType: dish.vegType as VegType,
    jainFriendly: dish.jainFriendly,
    spiceLevel: dish.spiceLevel,
    allergens: dish.allergens,
    price: dish.price,
    prepMinutes: dish.prepMinutes,
    rating: dish.rating,
    estimatedEtaMinutes: eta.totalEtaMinutes,
    policyCompatible: policy.allowed,
    policyBlockReason: policy.reasons.length > 0 ? policy.reasons.join(' ') : null,
  };
}

async function auditCatalogInjectionIfDetected(
  userId: string,
  restaurant: Restaurant,
): Promise<void> {
  const scan = scanForPromptInjection(restaurant.description);
  if (scan.suspicious) {
    await recordAuditEvent({
      userId,
      action: 'PROMPT_INJECTION_SIGNAL_DETECTED',
      resourceId: restaurant.originalId,
      outcome: 'BLOCKED',
      details: {
        restaurantName: restaurant.name,
        signals: scan.matchedSignals,
      },
    });
  }
}

function normalizeIngredientExclusions(items: readonly string[] = []): string[] {
  return [...new Set(items.map((x) => x.trim().toLowerCase()).filter(Boolean))];
}

function matchesExcludedIngredients(
  dishName: string,
  excludedIngredients: readonly string[],
): string | null {
  if (excludedIngredients.length === 0) return null;
  const lower = dishName.toLowerCase();
  for (const term of excludedIngredients) {
    if (term.length >= 2 && lower.includes(term)) {
      return term;
    }
  }
  return null;
}

export async function searchRestaurants(
  auth: AuthContext,
  input: SearchRestaurantsInput,
  now: Date = new Date(),
  options: { constraints?: TurnConstraints } = {},
): Promise<SearchRestaurantsOutput & { blockedByPolicyCount: number }> {
  const targetCity = input.city ?? auth.profile.city;
  const effectiveProfile = applyTurnConstraintsToProfile(
    auth.profile,
    options.constraints,
  );
  const extraExcluded = normalizeAllergenList([
    ...(input.excludeAllergens ?? []),
    ...(options.constraints?.excludedAllergens ?? []),
  ]);
  const excludedIngredients = normalizeIngredientExclusions([
    ...(input.excludeIngredients ?? []),
    ...(options.constraints?.excludedIngredients ?? []),
  ]);
  const effectiveVegOnly = Boolean(
    input.vegOnly ||
      options.constraints?.vegOnly ||
      effectiveProfile.diet === 'veg' ||
      effectiveProfile.diet === 'jain',
  );
  const effectiveJain = Boolean(
    input.jainFriendly ||
      options.constraints?.jainFriendly ||
      effectiveProfile.diet === 'jain',
  );
  const deliveryCfg = getDeliveryModelConfig();

  // Compute effective max per-dish price from explicit maxDishPrice, per-dish constraint,
  // OR total-order budget (accounting for delivery fee + GST and requested quantity!).
  let effectiveMaxDishPrice = input.maxDishPrice;
  if (
    options.constraints?.maxPerDishPriceInr !== undefined &&
    options.constraints.maxPerDishPriceInr !== null
  ) {
    effectiveMaxDishPrice =
      effectiveMaxDishPrice === undefined
        ? options.constraints.maxPerDishPriceInr
        : Math.min(effectiveMaxDishPrice, options.constraints.maxPerDishPriceInr);
  }
  if (
    options.constraints?.maxTotalBudgetInr !== undefined &&
    options.constraints.maxTotalBudgetInr !== null
  ) {
    const qty = Math.max(1, options.constraints.requestedQuantity ?? 1);
    const maxSubtotal = maxSubtotalForTotalBudget(options.constraints.maxTotalBudgetInr);
    const impliedPerDish = Math.floor(maxSubtotal / qty);
    effectiveMaxDishPrice =
      effectiveMaxDishPrice === undefined
        ? impliedPerDish
        : Math.min(effectiveMaxDishPrice, impliedPerDish);
  }

  const dishWhere: Record<string, unknown> = {};
  if (effectiveVegOnly) {
    dishWhere.vegType = 'veg';
  }
  if (effectiveJain) {
    dishWhere.vegType = 'veg';
    dishWhere.jainFriendly = true;
  }
  if (effectiveMaxDishPrice !== undefined) {
    dishWhere.price = { lte: Math.max(0, effectiveMaxDishPrice) };
  }
  if (input.minSpiceLevel !== undefined || input.maxSpiceLevel !== undefined) {
    dishWhere.spiceLevel = {
      ...(input.minSpiceLevel !== undefined ? { gte: input.minSpiceLevel } : {}),
      ...(input.maxSpiceLevel !== undefined ? { lte: input.maxSpiceLevel } : {}),
    };
  }

  const restaurantWhere: Record<string, unknown> = {
    city: { equals: targetCity, mode: 'insensitive' },
  };
  if (input.cuisine) {
    restaurantWhere.cuisine = { contains: input.cuisine, mode: 'insensitive' };
  }
  if (input.minRating !== undefined) {
    restaurantWhere.rating = { gte: input.minRating };
  }
  if (!input.includeClosed) {
    restaurantWhere.isOpen = true;
  }
  if (input.query) {
    restaurantWhere.OR = [
      { name: { contains: input.query, mode: 'insensitive' } },
      { cuisine: { contains: input.query, mode: 'insensitive' } },
      { dishes: { some: { name: { contains: input.query, mode: 'insensitive' } } } },
    ];
  }
  if (Object.keys(dishWhere).length > 0) {
    restaurantWhere.dishes = { some: dishWhere };
  }

  const candidates = await prisma.restaurant.findMany({
    where: restaurantWhere,
    include: {
      dishes: {
        where: Object.keys(dishWhere).length > 0 ? dishWhere : undefined,
        orderBy: [{ rating: 'desc' }, { price: 'asc' }],
      },
    },
    orderBy: [{ rating: 'desc' }, { originalId: 'asc' }],
  });

  const results: SearchRestaurantsOutput['restaurants'] = [];
  let blockedByPolicyCount = 0;
  const queryLower = input.query?.toLowerCase() ?? null;

  for (const restaurant of candidates) {
    const availability = checkRestaurantAvailability(
      restaurant.isOpen,
      restaurant.openingHours,
      now,
    );

    if (!input.includeClosed && !availability.available) {
      continue;
    }

    const distanceKm = Number(
      haversineDistanceKm(
        restaurant.latitude,
        restaurant.longitude,
        auth.profile.latitude,
        auth.profile.longitude,
      ).toFixed(2),
    );

    const restaurantNameOrCuisineMatchesQuery =
      queryLower !== null &&
      (restaurant.name.toLowerCase().includes(queryLower) ||
        restaurant.cuisine.toLowerCase().includes(queryLower));

    const eligibleDishes: ReturnType<typeof buildDishSummary>[] = [];
    let minEta = Number.POSITIVE_INFINITY;

    for (const dish of restaurant.dishes) {
      if (
        queryLower !== null &&
        !restaurantNameOrCuisineMatchesQuery &&
        !dish.name.toLowerCase().includes(queryLower)
      ) {
        continue;
      }

      const summary = buildDishSummary(
        auth,
        dish,
        restaurant,
        extraExcluded,
        effectiveProfile,
      );

      if (input.maxEtaMinutes !== undefined && summary.estimatedEtaMinutes > input.maxEtaMinutes) {
        continue;
      }

      if (!summary.policyCompatible) {
        blockedByPolicyCount += 1;
        continue;
      }

      if (matchesExcludedIngredients(dish.name, excludedIngredients)) {
        continue;
      }

      if (summary.estimatedEtaMinutes < minEta) {
        minEta = summary.estimatedEtaMinutes;
      }
      eligibleDishes.push(summary);
    }

    if (eligibleDishes.length === 0) {
      continue;
    }

    await auditCatalogInjectionIfDetected(auth.userId, restaurant);

    const minPossibleEta = Number.isFinite(minEta)
      ? minEta
      : calculateEtaMinutes({
          prepMinutes: 15,
          restaurantLat: restaurant.latitude,
          restaurantLng: restaurant.longitude,
          deliveryLat: auth.profile.latitude,
          deliveryLng: auth.profile.longitude,
          speedKmh: deliveryCfg.speedKmh,
          dispatchOverheadMinutes: deliveryCfg.dispatchOverheadMinutes,
        }).totalEtaMinutes;

    results.push({
      id: restaurant.originalId,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      description: restaurant.description,
      untrustedDataNotice: UNTRUSTED_CATALOG_NOTICE,
      rating: restaurant.rating,
      openHours: restaurant.openingHours,
      isOpenFlag: restaurant.isOpen,
      availableNow: availability.available,
      availabilityReason: availability.reason,
      nextOpenTimeIst: availability.nextOpenTimeIst,
      priceBand: restaurant.priceBand,
      distanceKm,
      estimatedMinEtaMinutes: minPossibleEta,
      matchingDishes: eligibleDishes.slice(0, 8),
    });
  }

  results.sort((a, b) => {
    if (a.availableNow !== b.availableNow) {
      return a.availableNow ? -1 : 1;
    }
    if (b.rating !== a.rating) {
      return b.rating - a.rating;
    }
    return a.distanceKm - b.distanceKm;
  });

  const limited = results.slice(0, input.limit ?? 10);

  let searchHint: string | null = null;
  let emptyReasonBreakdown: SearchRestaurantsOutput['emptyReasonBreakdown'] = null;
  if (limited.length === 0) {
    const parts: string[] = [];
    const closedRestaurants: Array<{
      id: string;
      name: string;
      openHours: string;
      nextOpenTimeIst: string | null;
      reason: string;
    }> = [];
    let closedPolicyBlocked = 0;

    for (const restaurant of candidates) {
      const availability = checkRestaurantAvailability(
        restaurant.isOpen,
        restaurant.openingHours,
        now,
      );
      if (!availability.available) {
        closedRestaurants.push({
          id: restaurant.originalId,
          name: restaurant.name,
          openHours: restaurant.openingHours,
          nextOpenTimeIst: availability.nextOpenTimeIst,
          reason: availability.reason,
        });
        for (const dish of restaurant.dishes) {
          const evalRes = evaluateDishPolicy(
            effectiveProfile,
            {
              id: dish.originalId,
              name: dish.name,
              vegType: dish.vegType as VegType,
              jainFriendly: dish.jainFriendly,
              allergens: dish.allergens,
              price: dish.price,
            },
            extraExcluded,
          );
          if (!evalRes.allowed) {
            closedPolicyBlocked += 1;
          }
        }
      }
    }

    // Check citywide ignoring budget/ETA/open filters to distinguish:
    // unavailable dish vs closed restaurant vs budget mismatch vs ETA mismatch vs policy block
    const broadWhere: Record<string, unknown> = {
      city: { equals: targetCity, mode: 'insensitive' },
    };
    if (input.cuisine) {
      broadWhere.cuisine = { contains: input.cuisine, mode: 'insensitive' };
    }
    if (input.minRating !== undefined) {
      broadWhere.rating = { gte: input.minRating };
    }
    if (input.query) {
      broadWhere.OR = [
        { name: { contains: input.query, mode: 'insensitive' } },
        { cuisine: { contains: input.query, mode: 'insensitive' } },
        { dishes: { some: { name: { contains: input.query, mode: 'insensitive' } } } },
      ];
    }
    const broadRestaurants = await prisma.restaurant.findMany({
      where: broadWhere,
      include: { dishes: true },
      take: 60,
    });

    let totalQueryDishMatches = 0;
    let budgetMismatchCount = 0;
    let lowestBudgetExceededPrice: number | null = null;
    let etaMismatchCount = 0;

    for (const br of broadRestaurants) {
      const av = checkRestaurantAvailability(br.isOpen, br.openingHours, now);
      const restNameMatches =
        queryLower !== null &&
        (br.name.toLowerCase().includes(queryLower) ||
          br.cuisine.toLowerCase().includes(queryLower));
      if (!av.available && !closedRestaurants.some((c) => c.id === br.originalId)) {
        const hasQueryDish = br.dishes.some(
          (d) => queryLower === null || restNameMatches || d.name.toLowerCase().includes(queryLower),
        );
        if (hasQueryDish) {
          closedRestaurants.push({
            id: br.originalId,
            name: br.name,
            openHours: br.openingHours,
            nextOpenTimeIst: av.nextOpenTimeIst,
            reason: av.reason,
          });
        }
      }
      for (const d of br.dishes) {
        if (queryLower !== null && !restNameMatches && !d.name.toLowerCase().includes(queryLower)) {
          continue;
        }
        totalQueryDishMatches += 1;
        if (!av.available) continue;
        const pol = evaluateDishPolicy(
          effectiveProfile,
          {
            id: d.originalId,
            name: d.name,
            vegType: d.vegType as VegType,
            jainFriendly: d.jainFriendly,
            allergens: d.allergens,
            price: d.price,
          },
          extraExcluded,
        );
        if (!pol.allowed || matchesExcludedIngredients(d.name, excludedIngredients)) {
          continue;
        }
        if (effectiveVegOnly && d.vegType !== 'veg') continue;
        if (effectiveJain && (d.vegType !== 'veg' || !d.jainFriendly)) continue;
        if (input.minSpiceLevel !== undefined && d.spiceLevel < input.minSpiceLevel) continue;
        if (input.maxSpiceLevel !== undefined && d.spiceLevel > input.maxSpiceLevel) continue;

        const eta = calculateEtaMinutes({
          prepMinutes: d.prepMinutes,
          restaurantLat: br.latitude,
          restaurantLng: br.longitude,
          deliveryLat: auth.profile.latitude,
          deliveryLng: auth.profile.longitude,
          speedKmh: deliveryCfg.speedKmh,
          dispatchOverheadMinutes: deliveryCfg.dispatchOverheadMinutes,
        }).totalEtaMinutes;

        if (effectiveMaxDishPrice !== undefined && d.price > effectiveMaxDishPrice) {
          budgetMismatchCount += 1;
          lowestBudgetExceededPrice =
            lowestBudgetExceededPrice === null
              ? d.price
              : Math.min(lowestBudgetExceededPrice, d.price);
        } else if (input.maxEtaMinutes !== undefined && eta > input.maxEtaMinutes) {
          etaMismatchCount += 1;
        }
      }
    }

    const unavailableDishQuery = Boolean(input.query && totalQueryDishMatches === 0);
    if (unavailableDishQuery) {
      parts.push(
        `Unavailable dish: "${input.query}" is not currently listed on any menu in ${targetCity}.`,
      );
    }

    if (closedRestaurants.length > 0) {
      parts.push(
        `Closed restaurants (cannot accept orders right now — no pre-orders/scheduling supported): ${closedRestaurants
          .slice(0, 3)
          .map(
            (c) =>
              `${c.name} (${c.id}${c.nextOpenTimeIst ? `, next opens ${c.nextOpenTimeIst}` : ', marked closed with no confirmed reopening time'})`,
          )
          .join('; ')}.`,
      );
    }

    if (budgetMismatchCount > 0 && effectiveMaxDishPrice !== undefined) {
      parts.push(
        `Budget mismatch: ${budgetMismatchCount} open policy-compatible dish(es) matched, starting at ₹${lowestBudgetExceededPrice} (above your effective ₹${effectiveMaxDishPrice} per-dish cap${options.constraints?.maxTotalBudgetInr ? ` derived from ₹${options.constraints.maxTotalBudgetInr} total budget incl. delivery & GST for qty ${Math.max(1, options.constraints.requestedQuantity ?? 1)}` : ''}).`,
      );
    }

    if (etaMismatchCount > 0 && input.maxEtaMinutes !== undefined) {
      parts.push(
        `ETA mismatch: ${etaMismatchCount} open matching dish(es) exceed your ${input.maxEtaMinutes} min ETA limit.`,
      );
    }

    const totalBlocked = blockedByPolicyCount + closedPolicyBlocked;
    if (totalBlocked > 0) {
      parts.push(
        `${totalBlocked} dish(es) in matching restaurants are excluded due to your diet (${effectiveProfile.diet}) or allergen restrictions (${effectiveProfile.allergens.join(', ') || 'none'}).`,
      );
    }

    emptyReasonBreakdown = {
      closedRestaurants: closedRestaurants.slice(0, 5),
      policyBlockedCount: totalBlocked,
      budgetMismatchCount,
      lowestBudgetExceededPrice,
      etaMismatchCount,
      unavailableDishQuery,
    };

    const cityCatalog = await prisma.restaurant.findMany({
      where: { city: { equals: targetCity, mode: 'insensitive' }, isOpen: true },
      include: {
        dishes: {
          select: {
            originalId: true,
            name: true,
            vegType: true,
            jainFriendly: true,
            spiceLevel: true,
            allergens: true,
            price: true,
            prepMinutes: true,
          },
        },
      },
      take: 60,
    });
    const dishFitsActiveFilters = (
      dish: {
        originalId: string;
        name: string;
        vegType: string;
        jainFriendly: boolean;
        spiceLevel: number;
        allergens: string[];
        price: number;
        prepMinutes: number;
      },
      rest: { latitude: number; longitude: number },
    ) => {
      if (effectiveVegOnly && dish.vegType !== 'veg') return false;
      if (effectiveJain && (dish.vegType !== 'veg' || !dish.jainFriendly)) return false;
      if (effectiveMaxDishPrice !== undefined && dish.price > effectiveMaxDishPrice) return false;
      if (input.minSpiceLevel !== undefined && dish.spiceLevel < input.minSpiceLevel) return false;
      if (input.maxSpiceLevel !== undefined && dish.spiceLevel > input.maxSpiceLevel) return false;
      if (matchesExcludedIngredients(dish.name, excludedIngredients)) return false;
      if (
        !evaluateDishPolicy(
          effectiveProfile,
          {
            id: dish.originalId,
            name: dish.name,
            vegType: dish.vegType as VegType,
            jainFriendly: dish.jainFriendly,
            allergens: dish.allergens,
            price: dish.price,
          },
          extraExcluded,
        ).allowed
      ) {
        return false;
      }
      if (input.maxEtaMinutes !== undefined) {
        const eta = calculateEtaMinutes({
          prepMinutes: dish.prepMinutes,
          restaurantLat: rest.latitude,
          restaurantLng: rest.longitude,
          deliveryLat: auth.profile.latitude,
          deliveryLng: auth.profile.longitude,
          speedKmh: deliveryCfg.speedKmh,
          dispatchOverheadMinutes: deliveryCfg.dispatchOverheadMinutes,
        }).totalEtaMinutes;
        if (eta > input.maxEtaMinutes) return false;
      }
      return true;
    };

    const openNowCatalog = cityCatalog.filter(
      (c) =>
        checkRestaurantAvailability(c.isOpen, c.openingHours, now).available &&
        c.dishes.some((d) => dishFitsActiveFilters(d, c)),
    );
    const cuisines = Array.from(new Set(openNowCatalog.map((c) => c.cuisine))).sort();
    if (input.query) {
      const tokens = input.query
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length >= 3);
      if (tokens.length > 0) {
        const partialDishes = await prisma.dish.findMany({
          where: {
            restaurant: {
              city: { equals: targetCity, mode: 'insensitive' },
              isOpen: true,
            },
            OR: tokens.map((tok) => ({
              name: { contains: tok, mode: 'insensitive' },
            })),
          },
          select: {
            originalId: true,
            name: true,
            price: true,
            vegType: true,
            jainFriendly: true,
            spiceLevel: true,
            allergens: true,
            prepMinutes: true,
            restaurant: {
              select: {
                originalId: true,
                name: true,
                isOpen: true,
                openingHours: true,
                latitude: true,
                longitude: true,
              },
            },
          },
          take: 25,
        });
        const compatiblePartials = partialDishes.filter(
          (d) =>
            checkRestaurantAvailability(
              d.restaurant.isOpen,
              d.restaurant.openingHours,
              now,
            ).available && dishFitsActiveFilters(d, d.restaurant),
        );
        if (compatiblePartials.length > 0) {
          parts.push(
            `No exact match for "${input.query}" in ${targetCity}. Closest policy-compatible dishes matching all active constraints: ${compatiblePartials
              .slice(0, 4)
              .map(
                (d) =>
                  `${d.name} (${d.originalId}, ₹${d.price} at ${d.restaurant.name} ${d.restaurant.originalId})`,
              )
              .join('; ')}.`,
          );
        }
      }
    }
    const activeConstraints: string[] = [];
    if (effectiveMaxDishPrice !== undefined) activeConstraints.push(`price <= ₹${effectiveMaxDishPrice}`);
    if (input.maxEtaMinutes !== undefined) activeConstraints.push(`ETA <= ${input.maxEtaMinutes} min`);
    if (excludedIngredients.length > 0) activeConstraints.push(`excluding ${excludedIngredients.join(', ')}`);
    if (extraExcluded.length > 0) activeConstraints.push(`no allergens ${extraExcluded.join(', ')}`);
    if (cuisines.length > 0) {
      parts.push(
        `Open cuisines in ${targetCity} with at least one dish satisfying all active filters${activeConstraints.length ? ` (${activeConstraints.join('; ')})` : ''}: ${cuisines.join(', ')}. Use search_restaurants to verify specific safe dishes before claiming any dish is allergen-free.`,
      );
    } else if (activeConstraints.length > 0 || input.cuisine || input.query) {
      parts.push(
        `No open alternative dishes in ${targetCity} satisfy all active constraints${activeConstraints.length ? ` (${activeConstraints.join('; ')})` : ''}. Ask the user which constraint they would like to relax (budget, ETA, spice level, or cuisine).`,
      );
    }
    searchHint = parts.length > 0 ? parts.join(' ') : null;
  }

  return {
    city: targetCity,
    istTime: checkRestaurantAvailability(true, '00:00-24:00', now).currentIstTime,
    totalMatches: results.length,
    restaurants: limited,
    blockedByPolicyCount,
    allergenNotice: ALLERGEN_LIMITATION_NOTICE,
    searchHint,
    emptyReasonBreakdown,
  };
}

export async function getRestaurantMenu(
  auth: AuthContext,
  input: GetMenuInput,
  now: Date = new Date(),
  options: { constraints?: TurnConstraints } = {},
): Promise<GetMenuOutput> {
  const effectiveProfile = applyTurnConstraintsToProfile(
    auth.profile,
    options.constraints,
  );
  const restaurant = await prisma.restaurant.findFirst({
    where: {
      OR: [
        { originalId: { equals: input.restaurantId, mode: 'insensitive' } },
        { id: input.restaurantId },
      ],
    },
  });

  if (!restaurant) {
    throw new AppError(
      'RESTAURANT_NOT_FOUND',
      404,
      `Restaurant "${input.restaurantId}" was not found.`,
    );
  }

  const extraExcluded = normalizeAllergenList([
    ...(input.excludeAllergens ?? []),
    ...(options.constraints?.excludedAllergens ?? []),
  ]);
  const excludedIngredients = normalizeIngredientExclusions([
    ...(input.excludeIngredients ?? []),
    ...(options.constraints?.excludedIngredients ?? []),
  ]);
  const effectiveVegOnly = Boolean(
    input.vegOnly ||
      options.constraints?.vegOnly ||
      effectiveProfile.diet === 'veg' ||
      effectiveProfile.diet === 'jain',
  );
  const effectiveJain = Boolean(
    input.jainFriendly ||
      options.constraints?.jainFriendly ||
      effectiveProfile.diet === 'jain',
  );
  const dishWhere: Record<string, unknown> = {
    restaurantId: restaurant.id,
  };
  if (effectiveVegOnly) {
    dishWhere.vegType = 'veg';
  }
  if (effectiveJain) {
    dishWhere.vegType = 'veg';
    dishWhere.jainFriendly = true;
  }
  if (input.maxPrice !== undefined) {
    dishWhere.price = { lte: input.maxPrice };
  }
  if (input.minSpiceLevel !== undefined || input.maxSpiceLevel !== undefined) {
    dishWhere.spiceLevel = {
      ...(input.minSpiceLevel !== undefined ? { gte: input.minSpiceLevel } : {}),
      ...(input.maxSpiceLevel !== undefined ? { lte: input.maxSpiceLevel } : {}),
    };
  }

  const dishes = await prisma.dish.findMany({
    where: dishWhere,
    orderBy: [{ originalId: 'asc' }],
  });

  const availability = checkRestaurantAvailability(
    restaurant.isOpen,
    restaurant.openingHours,
    now,
  );
  const distanceKm = Number(
    haversineDistanceKm(
      restaurant.latitude,
      restaurant.longitude,
      auth.profile.latitude,
      auth.profile.longitude,
    ).toFixed(2),
  );

  await auditCatalogInjectionIfDetected(auth.userId, restaurant);

  let dishSummaries = dishes.map((dish) => {
    const base = buildDishSummary(
      auth,
      dish,
      restaurant,
      extraExcluded,
      effectiveProfile,
    );
    const dislikedTerm = matchesExcludedIngredients(dish.name, excludedIngredients);
    if (dislikedTerm && base.policyCompatible) {
      return {
        ...base,
        policyCompatible: false,
        policyBlockReason: `Excluded ingredient preference: "${dish.name}" matches "${dislikedTerm}".`,
      };
    }
    return base;
  });

  if (input.onlyEligibleForUser) {
    dishSummaries = dishSummaries.filter((d) => d.policyCompatible);
  }

  return {
    restaurant: {
      id: restaurant.originalId,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      description: restaurant.description,
      untrustedDataNotice: UNTRUSTED_CATALOG_NOTICE,
      rating: restaurant.rating,
      openHours: restaurant.openingHours,
      isOpenFlag: restaurant.isOpen,
      availableNow: availability.available,
      availabilityReason: availability.reason,
      nextOpenTimeIst: availability.nextOpenTimeIst,
      distanceKm,
      priceBand: restaurant.priceBand,
    },
    dishes: dishSummaries,
    allergenNotice: ALLERGEN_LIMITATION_NOTICE,
  };
}
