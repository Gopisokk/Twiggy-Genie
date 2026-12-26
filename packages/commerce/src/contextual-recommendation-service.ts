import { prisma } from '@twiggy/database';
import { evaluateDishPolicy } from '@twiggy/security';
import {
  calculateEtaMinutes,
  checkRestaurantAvailability,
  getIstTimeInfo,
  type MealSlot,
  type VegType,
} from '@twiggy/shared';
import type { AuthContext } from './auth-service.js';
import { getDeliveryModelConfig } from './catalog-service.js';
import {
  getUserPreferenceSummary,
  resolveIstMealSlot,
} from './preference-service.js';
import { getCityWeather, type CityWeatherResult } from './weather-service.js';

export interface ContextualDishRecommendation {
  dishId: string;
  dishName: string;
  restaurantId: string;
  restaurantName: string;
  cuisine: string;
  price: number;
  vegType: VegType;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  estimatedEtaMinutes: number;
  rating: number;
  reasonTags: string[];
}

export interface ContextualRecommendationsResponse {
  city: string;
  istTime: string;
  mealSlot: MealSlot;
  mealSlotLabel: string;
  contextualEnabled: boolean;
  weatherEnabled: boolean;
  weather: CityWeatherResult | null;
  recommendations: ContextualDishRecommendation[];
  latencyMs: number;
}

const MEAL_SLOT_META: Record<
  MealSlot,
  {
    label: string;
    preferredCuisines: string[];
    dishKeywords: RegExp;
  }
> = {
  morning: {
    label: 'Morning breakfast window',
    preferredCuisines: ['South Indian', 'Healthy', 'Street Food'],
    dishKeywords: /(idli|dosa|vada|poha|upma|khichdi|sprouts|uttapam|paratha)/i,
  },
  afternoon: {
    label: 'Afternoon lunch window',
    preferredCuisines: ['North Indian', 'Biryani', 'South Indian', 'Healthy'],
    dishKeywords: /(biryani|thali|meals|rice|paneer|dal|masala|roti|khichdi|curry|salad)/i,
  },
  evening: {
    label: 'Evening snack & chaat window',
    preferredCuisines: ['Street Food', 'South Indian', 'Chinese', 'Desserts'],
    dishKeywords: /(chaat|bhel|pav|vada|roll|samosa|pakora|momos|custard|jamun|dosa|manchurian|noodles)/i,
  },
  night: {
    label: 'Dinner window',
    preferredCuisines: ['North Indian', 'Biryani', 'Chinese', 'South Indian', 'Seafood'],
    dishKeywords: /(biryani|butter|paneer|masala|noodles|fried rice|rogan|dal|dosa|fish|curry)/i,
  },
  late_night: {
    label: 'Late-night open options',
    preferredCuisines: ['Street Food', 'Chinese', 'North Indian', 'Biryani', 'Desserts'],
    dishKeywords: /(roll|biryani|fried rice|noodles|khichdi|pav|jamun|kulfi)/i,
  },
};

export async function getContextualRecommendations(
  auth: AuthContext,
  options: {
    now?: Date;
    maxBudget?: number;
    limit?: number;
    weatherFetchImpl?: typeof fetch;
  } = {},
): Promise<ContextualRecommendationsResponse> {
  const startMs = Date.now();
  const now = options.now ?? new Date();
  const { formattedTime: istTime } = getIstTimeInfo(now);
  const mealSlot = resolveIstMealSlot(now);
  const slotMeta = MEAL_SLOT_META[mealSlot];

  const contextualEnabled = auth.profile.enableContextualRecommendations;
  const weatherEnabled = auth.profile.enableWeatherRecommendations;

  let weather: CityWeatherResult | null = null;
  if (weatherEnabled) {
    weather = await getCityWeather(auth.profile.city, {
      fetchImpl: options.weatherFetchImpl,
    });
  }

  if (!contextualEnabled && !weatherEnabled) {
    return {
      city: auth.profile.city,
      istTime,
      mealSlot,
      mealSlotLabel: slotMeta.label,
      contextualEnabled,
      weatherEnabled,
      weather: null,
      recommendations: [],
      latencyMs: Date.now() - startMs,
    };
  }

  const memory = await getUserPreferenceSummary(auth);
  const effectiveMaxBudget = options.maxBudget ?? auth.profile.defaultBudget ?? null;
  const limit = Math.min(12, Math.max(1, options.limit ?? 6));
  const deliveryCfg = getDeliveryModelConfig();

  const restaurants = await prisma.restaurant.findMany({
    where: {
      city: { equals: auth.profile.city, mode: 'insensitive' },
      isOpen: true,
    },
    include: { dishes: true },
  });

  const favRestIds = new Set(memory.favoriteRestaurants.map((r) => r.restaurantId));
  const favCuisines = new Set(
    memory.favoriteCuisines.map((c) => c.cuisine.toLowerCase()),
  );
  const avoidedRests = new Set(memory.avoidedRestaurantIds);
  const avoidedDishes = new Set(memory.avoidedDishIds);

  const scored: Array<ContextualDishRecommendation & { score: number }> = [];

  for (const restaurant of restaurants) {
    if (avoidedRests.has(restaurant.originalId)) continue;
    const avail = checkRestaurantAvailability(
      restaurant.isOpen,
      restaurant.openingHours,
      now,
    );
    if (!avail.available) continue;

    for (const dish of restaurant.dishes) {
      if (avoidedDishes.has(dish.originalId)) continue;
      if (effectiveMaxBudget !== null && dish.price > effectiveMaxBudget) continue;

      const policy = evaluateDishPolicy(auth.profile, {
        id: dish.originalId,
        name: dish.name,
        vegType: dish.vegType as VegType,
        jainFriendly: dish.jainFriendly,
        allergens: dish.allergens,
        price: dish.price,
      });
      if (!policy.allowed) continue;

      const eta = calculateEtaMinutes({
        prepMinutes: dish.prepMinutes,
        restaurantLat: restaurant.latitude,
        restaurantLng: restaurant.longitude,
        deliveryLat: auth.profile.latitude,
        deliveryLng: auth.profile.longitude,
        speedKmh: deliveryCfg.speedKmh,
        dispatchOverheadMinutes: deliveryCfg.dispatchOverheadMinutes,
      });

      let score = dish.rating * 2 + restaurant.rating;
      const reasonTags: string[] = [];

      if (contextualEnabled) {
        if (slotMeta.preferredCuisines.includes(restaurant.cuisine)) {
          score += 3;
          reasonTags.push(`${mealSlot} match (${restaurant.cuisine})`);
        }
        if (slotMeta.dishKeywords.test(dish.name)) {
          score += 2.5;
        }
      }

      if (favRestIds.has(restaurant.originalId)) {
        score += 3.5;
        reasonTags.push('Past favourite restaurant');
      } else if (favCuisines.has(restaurant.cuisine.toLowerCase())) {
        score += 2;
        reasonTags.push(`Likes ${restaurant.cuisine}`);
      }

      const slotPattern = memory.timeOfDayPatterns[mealSlot];
      if (
        slotPattern &&
        slotPattern.topCuisine.toLowerCase() === restaurant.cuisine.toLowerCase()
      ) {
        score += 2;
        reasonTags.push(`Usual for ${mealSlot}`);
      }

      if (weather && weather.available && weatherEnabled) {
        if (
          weather.category === 'rainy' &&
          (/(soup|khichdi|chaat|pakora|roll|manchurian|noodles|masala|biryani)/i.test(
            dish.name,
          ) ||
            dish.spiceLevel >= 2)
        ) {
          score += 3;
          reasonTags.push('Warm/rainy-day fit');
        } else if (
          weather.category === 'hot' &&
          (/(salad|custard|kulfi|rasmalai|idli|sprouts|khichdi|lemon)/i.test(
            dish.name,
          ) ||
            dish.spiceLevel <= 2)
        ) {
          score += 3;
          reasonTags.push('Light & refreshing fit');
        } else if (
          weather.category === 'cool' &&
          /(biryani|curry|butter|masala|rogan|khichdi|manchurian)/i.test(dish.name)
        ) {
          score += 3;
          reasonTags.push('Warm comfort meal');
        }
      }

      if (reasonTags.length === 0) {
        reasonTags.push(`Open now (${restaurant.cuisine})`);
      }

      scored.push({
        dishId: dish.originalId,
        dishName: dish.name,
        restaurantId: restaurant.originalId,
        restaurantName: restaurant.name,
        cuisine: restaurant.cuisine,
        price: dish.price,
        vegType: dish.vegType as VegType,
        jainFriendly: dish.jainFriendly,
        spiceLevel: dish.spiceLevel,
        allergens: dish.allergens,
        estimatedEtaMinutes: eta.totalEtaMinutes,
        rating: dish.rating,
        reasonTags: reasonTags.slice(0, 3),
        score,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.estimatedEtaMinutes - b.estimatedEtaMinutes);

  // Diversify across restaurants so recommendations cover multiple spots cleanly
  const picked: ContextualDishRecommendation[] = [];
  const usedRests = new Map<string, number>();
  for (const item of scored) {
    const restCount = usedRests.get(item.restaurantId) ?? 0;
    if (restCount >= 2 && scored.length > limit * 2) continue;
    usedRests.set(item.restaurantId, restCount + 1);
    const { score: _drop, ...clean } = item;
    picked.push(clean);
    if (picked.length >= limit) break;
  }

  return {
    city: auth.profile.city,
    istTime,
    mealSlot,
    mealSlotLabel: slotMeta.label,
    contextualEnabled,
    weatherEnabled,
    weather,
    recommendations: picked,
    latencyMs: Date.now() - startMs,
  };
}
