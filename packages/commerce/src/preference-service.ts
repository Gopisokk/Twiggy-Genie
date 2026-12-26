import { prisma, type Prisma } from '@twiggy/database';
import { evaluateDishPolicy, recordAuditEvent } from '@twiggy/security';
import {
  calculateEtaMinutes,
  checkRestaurantAvailability,
  getIstTimeInfo,
  type MealSlot,
  type UpsertExplicitPreferenceInput,
  type VegType,
} from '@twiggy/shared';
import type { AuthContext } from './auth-service.js';
import { getDeliveryModelConfig } from './catalog-service.js';
import { AppError } from './errors.js';

export interface PreferenceMemoryEntry {
  id: string;
  kind: string;
  key: string;
  label: string;
  value: Record<string, unknown>;
  source: 'ORDER_DERIVED' | 'EXPLICIT_USER';
  confidence: number;
  orderCount: number;
  lastObservedAt: string;
}

export interface MemoryValidatedSuggestion {
  restaurantId: string;
  restaurantName: string;
  cuisine: string;
  availableNow: boolean;
  availabilityReason: string;
  sourceReason: string;
  items: Array<{
    dishId: string;
    name: string;
    currentPrice: number;
    historicalPrice: number | null;
    usualQuantity: number;
    spiceLevel: number;
    vegType: VegType;
    jainFriendly: boolean;
    allergens: string[];
    policyAllowed: boolean;
    policyBlockReason: string | null;
    estimatedEtaMinutes: number;
  }>;
  estimatedSubtotal: number;
  exceedsProfileBudget: boolean;
}

export interface UserMemorySummary {
  optedOut: boolean;
  hasSufficientHistory: boolean;
  totalOrdersAnalyzed: number;
  favoriteCuisines: Array<{ cuisine: string; count: number }>;
  favoriteRestaurants: Array<{ restaurantId: string; name: string; count: number }>;
  favoriteDishes: Array<{
    dishId: string;
    name: string;
    restaurantId: string;
    restaurantName: string;
    usualQuantity: number;
    count: number;
  }>;
  avoidedRestaurantIds: string[];
  avoidedDishIds: string[];
  preferredSpiceLevel: number | null;
  typicalPriceRange: { min: number; max: number; avg: number } | null;
  timeOfDayPatterns: Partial<Record<MealSlot, { topCuisine: string; topDishName: string }>>;
  preferences: PreferenceMemoryEntry[];
}

export function resolveIstMealSlot(date: Date): MealSlot {
  const { minutesSinceMidnight: mins } = getIstTimeInfo(date);
  if (mins >= 360 && mins < 690) return 'morning'; // 06:00 - 11:29
  if (mins >= 690 && mins < 960) return 'afternoon'; // 11:30 - 15:59
  if (mins >= 960 && mins < 1170) return 'evening'; // 16:00 - 19:29
  if (mins >= 1170 && mins < 1440) return 'night'; // 19:30 - 23:59
  return 'late_night'; // 00:00 - 05:59
}

export async function recomputeOrderDerivedPreferences(
  userId: string,
): Promise<void> {
  const profile = await prisma.userProfile.findUnique({
    where: { userId },
    select: { memoryOptOut: true },
  });
  if (!profile || profile.memoryOptOut) {
    return;
  }

  const orders = await prisma.order.findMany({
    where: {
      userId,
      status: { not: 'CANCELLED' },
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
    include: {
      restaurant: true,
      items: {
        include: { dish: true },
      },
    },
  });

  await prisma.userPreference.deleteMany({
    where: { userId, source: 'ORDER_DERIVED' },
  });

  if (orders.length === 0) {
    return;
  }

  const restStats = new Map<
    string,
    { name: string; cuisine: string; count: number; lastAt: Date; totalSpend: number }
  >();
  const dishStats = new Map<
    string,
    {
      name: string;
      restaurantId: string;
      restaurantName: string;
      count: number;
      qtySum: number;
      lastPrice: number;
      spiceLevel: number;
      lastAt: Date;
    }
  >();
  const cuisineCounts = new Map<string, { count: number; lastAt: Date }>();
  const slotCounters = new Map<
    MealSlot,
    Map<string, { cuisine: string; dishName: string; dishId: string; restaurantId: string; count: number }>
  >();
  const comboStats = new Map<
    string,
    { restaurantId: string; restaurantName: string; dishes: string[]; dishIds: string[]; count: number; lastAt: Date }
  >();

  let spiceSum = 0;
  let spiceWeight = 0;
  let minSubtotal = Number.POSITIVE_INFINITY;
  let maxSubtotal = 0;
  let sumSubtotal = 0;

  for (const order of orders) {
    minSubtotal = Math.min(minSubtotal, order.subtotal);
    maxSubtotal = Math.max(maxSubtotal, order.subtotal);
    sumSubtotal += order.subtotal;

    const rId = order.restaurant.originalId;
    const prevR = restStats.get(rId);
    restStats.set(rId, {
      name: order.restaurant.name,
      cuisine: order.restaurant.cuisine,
      count: (prevR?.count ?? 0) + 1,
      lastAt: prevR && prevR.lastAt > order.createdAt ? prevR.lastAt : order.createdAt,
      totalSpend: (prevR?.totalSpend ?? 0) + order.subtotal,
    });

    const cKey = order.restaurant.cuisine;
    const prevC = cuisineCounts.get(cKey);
    cuisineCounts.set(cKey, {
      count: (prevC?.count ?? 0) + 1,
      lastAt: prevC && prevC.lastAt > order.createdAt ? prevC.lastAt : order.createdAt,
    });

    const slot = resolveIstMealSlot(order.createdAt);
    if (!slotCounters.has(slot)) slotCounters.set(slot, new Map());
    const slotMap = slotCounters.get(slot)!;

    if (order.items.length >= 2) {
      const sortedIds = [...order.items].map((i) => i.dishOriginalId).sort();
      const comboKey = `${rId}:${sortedIds.join('+')}`;
      const prevCombo = comboStats.get(comboKey);
      comboStats.set(comboKey, {
        restaurantId: rId,
        restaurantName: order.restaurant.name,
        dishes: order.items.map((i) => i.dishName),
        dishIds: sortedIds,
        count: (prevCombo?.count ?? 0) + 1,
        lastAt:
          prevCombo && prevCombo.lastAt > order.createdAt ? prevCombo.lastAt : order.createdAt,
      });
    }

    for (const item of order.items) {
      spiceSum += item.dish.spiceLevel * item.quantity;
      spiceWeight += item.quantity;

      const dId = item.dishOriginalId;
      const prevD = dishStats.get(dId);
      dishStats.set(dId, {
        name: item.dishName,
        restaurantId: rId,
        restaurantName: order.restaurant.name,
        count: (prevD?.count ?? 0) + 1,
        qtySum: (prevD?.qtySum ?? 0) + item.quantity,
        lastPrice: item.unitPrice,
        spiceLevel: item.dish.spiceLevel,
        lastAt: prevD && prevD.lastAt > order.createdAt ? prevD.lastAt : order.createdAt,
      });

      const slotEntry = slotMap.get(dId);
      slotMap.set(dId, {
        cuisine: order.restaurant.cuisine,
        dishName: item.dishName,
        dishId: dId,
        restaurantId: rId,
        count: (slotEntry?.count ?? 0) + 1,
      });
    }
  }

  const totalOrders = orders.length;
  const rows: Prisma.UserPreferenceCreateManyInput[] = [];

  for (const [rId, info] of restStats.entries()) {
    rows.push({
      userId,
      kind: 'RESTAURANT',
      key: rId,
      label: info.name,
      valueJson: {
        restaurantId: rId,
        cuisine: info.cuisine,
        avgOrderSubtotal: Math.round(info.totalSpend / info.count),
      },
      source: 'ORDER_DERIVED',
      confidence: Number((info.count / totalOrders).toFixed(3)),
      orderCount: info.count,
      lastObservedAt: info.lastAt,
    });
  }

  for (const [dId, info] of dishStats.entries()) {
    rows.push({
      userId,
      kind: 'DISH',
      key: dId,
      label: info.name,
      valueJson: {
        dishId: dId,
        restaurantId: info.restaurantId,
        restaurantName: info.restaurantName,
        usualQuantity: Math.max(1, Math.round(info.qtySum / info.count)),
        lastPrice: info.lastPrice,
        spiceLevel: info.spiceLevel,
      },
      source: 'ORDER_DERIVED',
      confidence: Number(Math.min(1, info.count / totalOrders).toFixed(3)),
      orderCount: info.count,
      lastObservedAt: info.lastAt,
    });
  }

  for (const [cuisine, info] of cuisineCounts.entries()) {
    rows.push({
      userId,
      kind: 'CUISINE',
      key: cuisine.toLowerCase(),
      label: cuisine,
      valueJson: { cuisine },
      source: 'ORDER_DERIVED',
      confidence: Number((info.count / totalOrders).toFixed(3)),
      orderCount: info.count,
      lastObservedAt: info.lastAt,
    });
  }

  if (spiceWeight > 0) {
    rows.push({
      userId,
      kind: 'SPICE_LEVEL',
      key: 'preferred',
      label: `Spice Level ~${Math.round(spiceSum / spiceWeight)}/5`,
      valueJson: { preferredSpiceLevel: Number((spiceSum / spiceWeight).toFixed(2)) },
      source: 'ORDER_DERIVED',
      confidence: 1,
      orderCount: totalOrders,
      lastObservedAt: orders[0]!.createdAt,
    });
  }

  rows.push({
    userId,
    kind: 'BUDGET_RANGE',
    key: 'typical',
    label: `₹${minSubtotal}–₹${maxSubtotal}`,
    valueJson: {
      min: minSubtotal,
      max: maxSubtotal,
      avg: Math.round(sumSubtotal / totalOrders),
    },
    source: 'ORDER_DERIVED',
    confidence: 1,
    orderCount: totalOrders,
    lastObservedAt: orders[0]!.createdAt,
  });

  for (const [slot, slotMap] of slotCounters.entries()) {
    const top = [...slotMap.values()].sort((a, b) => b.count - a.count)[0];
    if (top) {
      rows.push({
        userId,
        kind: 'TIME_PATTERN',
        key: `slot:${slot}`,
        label: `${slot}: ${top.dishName} (${top.cuisine})`,
        valueJson: {
          mealSlot: slot,
          topCuisine: top.cuisine,
          topDishId: top.dishId,
          topDishName: top.dishName,
          restaurantId: top.restaurantId,
        },
        source: 'ORDER_DERIVED',
        confidence: Number((top.count / totalOrders).toFixed(3)),
        orderCount: top.count,
        lastObservedAt: orders[0]!.createdAt,
      });
    }
  }

  for (const [cKey, combo] of comboStats.entries()) {
    rows.push({
      userId,
      kind: 'COMBO',
      key: cKey,
      label: `${combo.restaurantName}: ${combo.dishes.join(' + ')}`,
      valueJson: {
        restaurantId: combo.restaurantId,
        restaurantName: combo.restaurantName,
        dishIds: combo.dishIds,
        dishes: combo.dishes,
      },
      source: 'ORDER_DERIVED',
      confidence: Number((combo.count / totalOrders).toFixed(3)),
      orderCount: combo.count,
      lastObservedAt: combo.lastAt,
    });
  }

  if (rows.length > 0) {
    await prisma.userPreference.createMany({ data: rows });
  }
}

export async function getUserPreferenceSummary(
  auth: AuthContext,
): Promise<UserMemorySummary> {
  const profile = await prisma.userProfile.findUnique({
    where: { userId: auth.userId },
    select: { memoryOptOut: true },
  });

  if (profile?.memoryOptOut) {
    return {
      optedOut: true,
      hasSufficientHistory: false,
      totalOrdersAnalyzed: 0,
      favoriteCuisines: [],
      favoriteRestaurants: [],
      favoriteDishes: [],
      avoidedRestaurantIds: [],
      avoidedDishIds: [],
      preferredSpiceLevel: null,
      typicalPriceRange: null,
      timeOfDayPatterns: {},
      preferences: [],
    };
  }

  const orderCount = await prisma.order.count({
    where: { userId: auth.userId, status: { not: 'CANCELLED' } },
  });

  const existingDerivedCount = await prisma.userPreference.count({
    where: { userId: auth.userId, source: 'ORDER_DERIVED' },
  });
  if (orderCount > 0 && existingDerivedCount === 0) {
    await recomputeOrderDerivedPreferences(auth.userId);
  }

  const prefs = await prisma.userPreference.findMany({
    where: { userId: auth.userId },
    orderBy: [{ source: 'desc' }, { orderCount: 'desc' }, { lastObservedAt: 'desc' }],
  });

  const mapped: PreferenceMemoryEntry[] = prefs.map((p) => ({
    id: p.id,
    kind: p.kind,
    key: p.key,
    label: p.label,
    value: (p.valueJson ?? {}) as Record<string, unknown>,
    source: p.source as 'ORDER_DERIVED' | 'EXPLICIT_USER',
    confidence: p.confidence,
    orderCount: p.orderCount,
    lastObservedAt: p.lastObservedAt.toISOString(),
  }));

  const favoriteCuisines = mapped
    .filter((p) => p.kind === 'CUISINE')
    .map((p) => ({ cuisine: p.label, count: Math.max(1, p.orderCount) }))
    .slice(0, 5);

  const avoidedRestaurantIds = mapped
    .filter((p) => p.kind === 'AVOID_RESTAURANT')
    .map((p) => String(p.value.restaurantId ?? p.key));

  const avoidedDishIds = mapped
    .filter((p) => p.kind === 'AVOID_DISH')
    .map((p) => String(p.value.dishId ?? p.key));

  const favoriteRestaurants = mapped
    .filter((p) => p.kind === 'RESTAURANT' && !avoidedRestaurantIds.includes(p.key))
    .map((p) => ({
      restaurantId: p.key,
      name: p.label,
      count: Math.max(1, p.orderCount),
    }))
    .slice(0, 5);

  const favoriteDishes = mapped
    .filter((p) => p.kind === 'DISH' && !avoidedDishIds.includes(p.key))
    .map((p) => ({
      dishId: p.key,
      name: p.label,
      restaurantId: String(p.value.restaurantId ?? ''),
      restaurantName: String(p.value.restaurantName ?? ''),
      usualQuantity: Number(p.value.usualQuantity ?? 1),
      count: Math.max(1, p.orderCount),
    }))
    .slice(0, 8);

  const spiceEntry = mapped.find((p) => p.kind === 'SPICE_LEVEL');
  const preferredSpiceLevel = spiceEntry
    ? Number(spiceEntry.value.preferredSpiceLevel ?? 0)
    : null;

  const budgetEntry = mapped.find((p) => p.kind === 'BUDGET_RANGE');
  const typicalPriceRange = budgetEntry
    ? {
        min: Number(budgetEntry.value.min ?? 0),
        max: Number(budgetEntry.value.max ?? 0),
        avg: Number(budgetEntry.value.avg ?? 0),
      }
    : null;

  const timeOfDayPatterns: UserMemorySummary['timeOfDayPatterns'] = {};
  for (const tp of mapped.filter((p) => p.kind === 'TIME_PATTERN')) {
    const slot = tp.value.mealSlot as MealSlot | undefined;
    if (slot) {
      timeOfDayPatterns[slot] = {
        topCuisine: String(tp.value.topCuisine ?? ''),
        topDishName: String(tp.value.topDishName ?? ''),
      };
    }
  }

  return {
    optedOut: false,
    hasSufficientHistory: orderCount > 0 || mapped.some((p) => p.source === 'EXPLICIT_USER'),
    totalOrdersAnalyzed: orderCount,
    favoriteCuisines,
    favoriteRestaurants,
    favoriteDishes,
    avoidedRestaurantIds,
    avoidedDishIds,
    preferredSpiceLevel,
    typicalPriceRange,
    timeOfDayPatterns,
    preferences: mapped,
  };
}

export async function upsertExplicitPreference(
  auth: AuthContext,
  input: UpsertExplicitPreferenceInput,
): Promise<PreferenceMemoryEntry> {
  const profile = await prisma.userProfile.findUnique({
    where: { userId: auth.userId },
    select: { memoryOptOut: true },
  });
  if (profile?.memoryOptOut) {
    throw new AppError(
      'MEMORY_OPTED_OUT',
      403,
      'Personal preference memory is turned off in your privacy settings.',
    );
  }

  const now = new Date();
  const saved = await prisma.userPreference.upsert({
    where: {
      userId_kind_key: {
        userId: auth.userId,
        kind: input.kind,
        key: input.key,
      },
    },
    create: {
      userId: auth.userId,
      kind: input.kind,
      key: input.key,
      label: input.label,
      valueJson: input.value as Prisma.InputJsonValue,
      source: 'EXPLICIT_USER',
      confidence: 1.0,
      orderCount: 1,
      lastObservedAt: now,
    },
    update: {
      label: input.label,
      valueJson: input.value as Prisma.InputJsonValue,
      source: 'EXPLICIT_USER',
      confidence: 1.0,
      lastObservedAt: now,
    },
  });

  await recordAuditEvent({
    userId: auth.userId,
    action: 'PREFERENCE_SAVED',
    resourceId: saved.id,
    outcome: 'ALLOWED',
    details: { kind: saved.kind, key: saved.key },
  });

  return {
    id: saved.id,
    kind: saved.kind,
    key: saved.key,
    label: saved.label,
    value: (saved.valueJson ?? {}) as Record<string, unknown>,
    source: saved.source as 'ORDER_DERIVED' | 'EXPLICIT_USER',
    confidence: saved.confidence,
    orderCount: saved.orderCount,
    lastObservedAt: saved.lastObservedAt.toISOString(),
  };
}

export async function deleteUserPreference(
  auth: AuthContext,
  preferenceId: string,
): Promise<{ deleted: boolean }> {
  const res = await prisma.userPreference.deleteMany({
    where: {
      id: preferenceId,
      userId: auth.userId,
    },
  });
  if (res.count === 0) {
    throw new AppError('PREFERENCE_NOT_FOUND', 404, 'Preference record not found.');
  }
  await recordAuditEvent({
    userId: auth.userId,
    action: 'PREFERENCE_DELETED',
    resourceId: preferenceId,
    outcome: 'ALLOWED',
  });
  return { deleted: true };
}

export async function clearAllUserPreferences(
  auth: AuthContext,
): Promise<{ deletedCount: number }> {
  const res = await prisma.userPreference.deleteMany({
    where: { userId: auth.userId },
  });
  await recordAuditEvent({
    userId: auth.userId,
    action: 'PREFERENCE_MEMORY_CLEARED',
    resourceId: auth.userId,
    outcome: 'ALLOWED',
    details: { deletedCount: res.count },
  });
  return { deletedCount: res.count };
}

export async function setMemoryOptOut(
  auth: AuthContext,
  optOut: boolean,
): Promise<AuthContext['profile']> {
  await prisma.$transaction(async (tx) => {
    await tx.userProfile.update({
      where: { userId: auth.userId },
      data: { memoryOptOut: optOut },
    });
    if (optOut) {
      await tx.userPreference.deleteMany({
        where: { userId: auth.userId },
      });
    } else {
      // Re-enable does not restore deleted records until orders exist
    }
  });

  if (!optOut) {
    await recomputeOrderDerivedPreferences(auth.userId);
  }

  await recordAuditEvent({
    userId: auth.userId,
    action: optOut ? 'MEMORY_OPT_OUT' : 'MEMORY_OPT_IN',
    resourceId: auth.userId,
    outcome: 'ALLOWED',
  });

  const profile = await prisma.userProfile.findUniqueOrThrow({
    where: { userId: auth.userId },
  });
  const coordinateSource: AuthContext['profile']['coordinateSource'] =
    profile.coordinateSource === 'USER_PROVIDED' ||
    profile.coordinateSource === 'GEOCODED'
      ? profile.coordinateSource
      : 'CITY_CENTRE_FALLBACK';
  const etaAccuracy: AuthContext['profile']['etaAccuracy'] =
    coordinateSource === 'USER_PROVIDED'
      ? 'custom_coordinates'
      : coordinateSource === 'GEOCODED'
        ? 'geocoded_address'
        : 'approximate_city_centre';

  return {
    userId: profile.userId,
    name: profile.name,
    address: profile.address,
    city: profile.city,
    latitude: profile.latitude,
    longitude: profile.longitude,
    coordinateSource,
    etaAccuracy,
    diet: profile.diet as AuthContext['profile']['diet'],
    allergens: profile.allergens,
    defaultBudget: profile.defaultBudget,
    isCityCentreFallback: coordinateSource === 'CITY_CENTRE_FALLBACK',
    preferredLanguage: profile.preferredLanguage as AuthContext['profile']['preferredLanguage'],
    memoryOptOut: profile.memoryOptOut,
    enableContextualRecommendations: profile.enableContextualRecommendations,
    enableWeatherRecommendations: profile.enableWeatherRecommendations,
  };
}

/**
 * Retrieves the authenticated user's preferences and revalidates candidate past
 * restaurants/dishes against live DB prices, IST availability, current user diet,
 * current user allergens, and recalculated ETA. Never blindly replays historical orders.
 */
export async function recallRevalidatedUsualOrders(
  auth: AuthContext,
  options: {
    restaurantQuery?: string;
    mealSlot?: MealSlot;
    avoidLastRestaurant?: boolean;
    now?: Date;
  } = {},
): Promise<{
  summary: UserMemorySummary;
  revalidatedSuggestions: MemoryValidatedSuggestion[];
  honestMessage: string;
}> {
  const now = options.now ?? new Date();
  const summary = await getUserPreferenceSummary(auth);

  if (summary.optedOut) {
    return {
      summary,
      revalidatedSuggestions: [],
      honestMessage:
        'Personal preference memory is disabled for your account. Tell me what dish or cuisine you want today!',
    };
  }

  const recentOrders = await prisma.order.findMany({
    where: { userId: auth.userId, status: { not: 'CANCELLED' } },
    orderBy: { createdAt: 'desc' },
    take: 15,
    include: {
      restaurant: true,
      items: { include: { dish: true } },
    },
  });

  if (recentOrders.length === 0) {
    return {
      summary,
      revalidatedSuggestions: [],
      honestMessage:
        'You do not have enough completed order history yet for a "usual" recommendation. What dish or cuisine would you like to try today?',
    };
  }

  const excludedRestIds = new Set(summary.avoidedRestaurantIds);
  if (options.avoidLastRestaurant && recentOrders[0]) {
    excludedRestIds.add(recentOrders[0].restaurant.originalId);
  }

  const deliveryCfg = getDeliveryModelConfig();
  const restQueryLower = options.restaurantQuery?.trim().toLowerCase() ?? null;

  // Group candidate dishes by restaurant in priority order (mealSlot match -> frequency -> recency)
  const restaurantBuckets = new Map<
    string,
    {
      restaurant: (typeof recentOrders)[number]['restaurant'];
      sourceReason: string;
      dishes: Map<
        string,
        { dishId: string; usualQty: number; historicalPrice: number; count: number }
      >;
    }
  >();

  for (const ord of recentOrders) {
    const rId = ord.restaurant.originalId;
    if (excludedRestIds.has(rId)) continue;
    if (
      restQueryLower &&
      !ord.restaurant.name.toLowerCase().includes(restQueryLower) &&
      !ord.restaurant.originalId.toLowerCase().includes(restQueryLower)
    ) {
      continue;
    }

    const slot = resolveIstMealSlot(ord.createdAt);
    const slotMatch = options.mealSlot ? slot === options.mealSlot : false;

    let bucket = restaurantBuckets.get(rId);
    if (!bucket) {
      bucket = {
        restaurant: ord.restaurant,
        sourceReason: slotMatch
          ? `Matches your past ${options.mealSlot} orders from ${ord.restaurant.name}`
          : `Based on your past orders from ${ord.restaurant.name}`,
        dishes: new Map(),
      };
      restaurantBuckets.set(rId, bucket);
    }

    for (const item of ord.items) {
      if (summary.avoidedDishIds.includes(item.dishOriginalId)) continue;
      const existing = bucket.dishes.get(item.dishOriginalId);
      bucket.dishes.set(item.dishOriginalId, {
        dishId: item.dishOriginalId,
        usualQty: existing ? Math.round((existing.usualQty + item.quantity) / 2) : item.quantity,
        historicalPrice: item.unitPrice,
        count: (existing?.count ?? 0) + 1,
      });
    }
  }

  const suggestions: MemoryValidatedSuggestion[] = [];
  for (const bucket of restaurantBuckets.values()) {
    const liveRest = await prisma.restaurant.findUnique({
      where: { originalId: bucket.restaurant.originalId },
      include: { dishes: true },
    });
    if (!liveRest) continue;

    const availability = checkRestaurantAvailability(
      liveRest.isOpen,
      liveRest.openingHours,
      now,
    );

    const validatedItems: MemoryValidatedSuggestion['items'] = [];
    for (const candidate of bucket.dishes.values()) {
      const liveDish = liveRest.dishes.find((d) => d.originalId === candidate.dishId);
      if (!liveDish) continue;

      const policy = evaluateDishPolicy(auth.profile, {
        id: liveDish.originalId,
        name: liveDish.name,
        vegType: liveDish.vegType as VegType,
        jainFriendly: liveDish.jainFriendly,
        allergens: liveDish.allergens,
        price: liveDish.price,
      });

      const eta = calculateEtaMinutes({
        prepMinutes: liveDish.prepMinutes,
        restaurantLat: liveRest.latitude,
        restaurantLng: liveRest.longitude,
        deliveryLat: auth.profile.latitude,
        deliveryLng: auth.profile.longitude,
        speedKmh: deliveryCfg.speedKmh,
        dispatchOverheadMinutes: deliveryCfg.dispatchOverheadMinutes,
      });

      validatedItems.push({
        dishId: liveDish.originalId,
        name: liveDish.name,
        currentPrice: liveDish.price,
        historicalPrice: candidate.historicalPrice,
        usualQuantity: candidate.usualQty,
        spiceLevel: liveDish.spiceLevel,
        vegType: liveDish.vegType as VegType,
        jainFriendly: liveDish.jainFriendly,
        allergens: liveDish.allergens,
        policyAllowed: policy.allowed,
        policyBlockReason: policy.reasons.length > 0 ? policy.reasons.join(' ') : null,
        estimatedEtaMinutes: eta.totalEtaMinutes,
      });
    }

    const allowedSubtotal = validatedItems
      .filter((i) => i.policyAllowed)
      .reduce((s, i) => s + i.currentPrice * i.usualQuantity, 0);

    suggestions.push({
      restaurantId: liveRest.originalId,
      restaurantName: liveRest.name,
      cuisine: liveRest.cuisine,
      availableNow: availability.available,
      availabilityReason: availability.reason,
      sourceReason: bucket.sourceReason,
      items: validatedItems,
      estimatedSubtotal: allowedSubtotal,
      exceedsProfileBudget:
        auth.profile.defaultBudget !== null &&
        allowedSubtotal > auth.profile.defaultBudget,
    });
  }

  const hasSafeOpenSuggestion = suggestions.some(
    (s) => s.availableNow && s.items.some((i) => i.policyAllowed),
  );

  let honestMessage = '';
  if (suggestions.length === 0) {
    honestMessage = restQueryLower
      ? `I couldn't find past orders matching "${options.restaurantQuery}" in your active history.`
      : 'None of your previous orders matched the remaining open restaurants after applying your exclusions.';
  } else if (!hasSafeOpenSuggestion) {
    honestMessage =
      'I checked your usual orders against live availability and your current diet/allergen profile, and none of those items are currently open or compatible. I can suggest safe alternatives instead.';
  } else {
    honestMessage =
      'Loaded your personal preference history and revalidated current prices, IST opening hours, dietary/allergen rules, and live ETAs.';
  }

  return {
    summary,
    revalidatedSuggestions: suggestions,
    honestMessage,
  };
}
