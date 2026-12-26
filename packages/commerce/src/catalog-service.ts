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
  normalizeAllergenList,
  type GetMenuInput,
  type GetMenuOutput,
  type SearchRestaurantsInput,
  type SearchRestaurantsOutput,
  type VegType,
} from '@twiggy/shared';
import type { AuthContext } from './auth-service.js';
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
    auth.profile,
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

export async function searchRestaurants(
  auth: AuthContext,
  input: SearchRestaurantsInput,
  now: Date = new Date(),
): Promise<SearchRestaurantsOutput & { blockedByPolicyCount: number }> {
  const targetCity = input.city ?? auth.profile.city;
  const extraExcluded = normalizeAllergenList(input.excludeAllergens ?? []);
  const deliveryCfg = getDeliveryModelConfig();

  const dishWhere: Record<string, unknown> = {};
  if (input.vegOnly) {
    dishWhere.vegType = 'veg';
  }
  if (input.jainFriendly) {
    dishWhere.vegType = 'veg';
    dishWhere.jainFriendly = true;
  }
  if (input.maxDishPrice !== undefined) {
    dishWhere.price = { lte: input.maxDishPrice };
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

      const summary = buildDishSummary(auth, dish, restaurant, extraExcluded);

      if (input.maxEtaMinutes !== undefined && summary.estimatedEtaMinutes > input.maxEtaMinutes) {
        continue;
      }

      if (!summary.policyCompatible) {
        blockedByPolicyCount += 1;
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

  return {
    city: targetCity,
    istTime: checkRestaurantAvailability(true, '00:00-24:00', now).currentIstTime,
    totalMatches: results.length,
    restaurants: limited,
    blockedByPolicyCount,
    allergenNotice: ALLERGEN_LIMITATION_NOTICE,
  };
}

export async function getRestaurantMenu(
  auth: AuthContext,
  input: GetMenuInput,
  now: Date = new Date(),
): Promise<GetMenuOutput> {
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

  const extraExcluded = normalizeAllergenList(input.excludeAllergens ?? []);
  const dishWhere: Record<string, unknown> = {
    restaurantId: restaurant.id,
  };
  if (input.vegOnly) {
    dishWhere.vegType = 'veg';
  }
  if (input.jainFriendly) {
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

  let dishSummaries = dishes.map((dish) =>
    buildDishSummary(auth, dish, restaurant, extraExcluded),
  );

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
      distanceKm,
      priceBand: restaurant.priceBand,
    },
    dishes: dishSummaries,
    allergenNotice: ALLERGEN_LIMITATION_NOTICE,
  };
}
