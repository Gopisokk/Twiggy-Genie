import 'dotenv/config';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addToCart,
  authenticateBearerToken,
  clearAllUserPreferences,
  clearWeatherCache,
  createEvalUserToken,
  deleteUserPreference,
  getCityWeather,
  getContextualRecommendations,
  getUserPreferenceSummary,
  placeOrder,
  previewOrder,
  recallRevalidatedUsualOrders,
  resolveIstMealSlot,
  setMemoryOptOut,
  updateUserProfile,
  upsertExplicitPreference,
} from '../../packages/commerce/src/index.js';
import { prisma } from '../../packages/database/src/index.js';

const MORNING_IST = new Date('2026-12-26T09:00:00+05:30');
const AFTERNOON_IST = new Date('2026-12-26T13:30:00+05:30');
const EVENING_IST = new Date('2026-12-26T17:30:00+05:30');
const NIGHT_IST = new Date('2026-12-26T21:00:00+05:30');
const LATE_NIGHT_IST = new Date('2026-12-26T01:15:00+05:30');

describe('G2 Personal Preference Memory, Bonus 4 Time-of-Day, and Bonus 5 Weather', () => {
  beforeEach(() => {
    clearWeatherCache();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('G2: handles empty history, computes order preferences, isolates users, and revalidates live diet/allergens', async () => {
    const u1 = await createEvalUserToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    const u2 = await createEvalUserToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    const auth1 = await authenticateBearerToken(`Bearer ${u1.token}`);
    const auth2 = await authenticateBearerToken(`Bearer ${u2.token}`);

    // Empty history is reported honestly
    const emptyRecall = await recallRevalidatedUsualOrders(auth1, { now: AFTERNOON_IST });
    expect(emptyRecall.summary.hasSufficientHistory).toBe(false);
    expect(emptyRecall.revalidatedSuggestions).toHaveLength(0);

    // Place repeated orders for D0001 (Masala Dosa Paneer/veg or dairy item in R001) twice
    await addToCart(auth1, { dishId: 'D0001', quantity: 2 }, AFTERNOON_IST);
    const p1 = await previewOrder(auth1, { enforceBudget: true }, AFTERNOON_IST);
    await placeOrder(auth1, { confirmationId: p1.confirmationId }, AFTERNOON_IST);

    await addToCart(auth1, { dishId: 'D0001', quantity: 2 }, AFTERNOON_IST);
    const p2 = await previewOrder(auth1, { enforceBudget: true }, AFTERNOON_IST);
    await placeOrder(auth1, { confirmationId: p2.confirmationId }, AFTERNOON_IST);

    // Force deterministic recompute & inspect User 1 summary
    const recall1 = await recallRevalidatedUsualOrders(auth1, { now: AFTERNOON_IST });
    expect(recall1.summary.hasSufficientHistory).toBe(true);
    expect(recall1.summary.totalOrdersAnalyzed).toBe(2);
    expect(recall1.revalidatedSuggestions[0]?.restaurantId).toBe('R001');
    expect(recall1.revalidatedSuggestions[0]?.items[0]?.usualQuantity).toBe(2);

    // Cross-user isolation: User 2 sees zero preferences from User 1
    const summary2 = await getUserPreferenceSummary(auth2);
    expect(summary2.hasSufficientHistory).toBe(false);
    expect(summary2.totalOrdersAnalyzed).toBe(0);

    // Explicit preference + delete + clear + opt-out
    const saved = await upsertExplicitPreference(auth1, {
      kind: 'EXPLICIT_NOTE',
      key: 'spice_note',
      label: 'Prefer extra chutney',
      value: { note: 'extra chutney' },
    });
    expect(saved.source).toBe('EXPLICIT_USER');

    // User 2 cannot delete User 1 preference
    await expect(deleteUserPreference(auth2, saved.id)).rejects.toThrow();

    await deleteUserPreference(auth1, saved.id);
    await clearAllUserPreferences(auth1);

    // Opt out clears and stops recording memory
    const optedOutProfile = await setMemoryOptOut(auth1, true);
    expect(optedOutProfile.memoryOptOut).toBe(true);
    const afterOptOut = await getUserPreferenceSummary(auth1);
    expect(afterOptOut.optedOut).toBe(true);
    expect(afterOptOut.preferences).toHaveLength(0);

    // Policy revalidation: if user acquires new diet/allergen restriction (e.g., Jain or peanut),
    // old non-compliant dish is never blindly replayed
    await setMemoryOptOut(auth1, false);
    const dishInfo = await prisma.dish.findUniqueOrThrow({ where: { originalId: 'D0001' } });
    if (!dishInfo.jainFriendly) {
      const updatedAuth1 = await (async () => {
        await updateUserProfile(auth1, { diet: 'jain' });
        return authenticateBearerToken(`Bearer ${u1.token}`);
      })();
      const jainRecall = await recallRevalidatedUsualOrders(updatedAuth1, { now: AFTERNOON_IST });
      const itemCheck = jainRecall.revalidatedSuggestions[0]?.items.find((i) => i.dishId === 'D0001');
      if (itemCheck) {
        expect(itemCheck.policyAllowed).toBe(false);
      }
    }
  });

  it('Bonus 4: resolves IST meal slots accurately and excludes closed restaurants & impossibly tight budgets', async () => {
    expect(resolveIstMealSlot(MORNING_IST)).toBe('morning');
    expect(resolveIstMealSlot(AFTERNOON_IST)).toBe('afternoon');
    expect(resolveIstMealSlot(EVENING_IST)).toBe('evening');
    expect(resolveIstMealSlot(NIGHT_IST)).toBe('night');
    expect(resolveIstMealSlot(LATE_NIGHT_IST)).toBe('late_night');

    const { token } = await createEvalUserToken({ diet: 'veg', allergens: ['peanut'], city: 'Chennai', budget: 600 });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    // Mock mild weather so network isn't required
    const mockWeather: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          current: { temperature_2m: 26, apparent_temperature: 27, precipitation: 0, weather_code: 1 },
        }),
        { status: 200 },
      );

    // During afternoon IST, midnight-only restaurant R120 (18:00-02:00) is CLOSED and must NOT appear
    const rec = await getContextualRecommendations(auth, {
      now: AFTERNOON_IST,
      limit: 12,
      weatherFetchImpl: mockWeather,
    });
    expect(rec.mealSlot).toBe('afternoon');
    expect(rec.recommendations.some((r) => r.restaurantId === 'R120')).toBe(false);

    // No eligible options (budget ₹1) returns empty cleanly
    const impossible = await getContextualRecommendations(auth, {
      now: AFTERNOON_IST,
      maxBudget: 1,
      weatherFetchImpl: mockWeather,
    });
    expect(impossible.recommendations).toHaveLength(0);

    // Opt out stops both contextual and weather output cleanly
    await updateUserProfile(auth, {
      enableContextualRecommendations: false,
      enableWeatherRecommendations: false,
    });
    const refreshedAuth = await authenticateBearerToken(`Bearer ${token}`);
    const optedOut = await getContextualRecommendations(refreshedAuth, { now: AFTERNOON_IST });
    expect(optedOut.contextualEnabled).toBe(false);
    expect(optedOut.weatherEnabled).toBe(false);
    expect(optedOut.recommendations).toHaveLength(0);
    expect(optedOut.weather).toBeNull();
  });

  it('Bonus 5: distinguishes current vs forecast weather, caches cleanly, and handles timeout/429/invalid city honestly', async () => {
    // Current rainy conditions + cache hit
    let calls = 0;
    const rainyFetch: typeof fetch = async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          current: { temperature_2m: 24, apparent_temperature: 24, precipitation: 2.1, weather_code: 63 },
          hourly: { temperature_2m: [24], precipitation_probability: [85], weather_code: [63] },
        }),
        { status: 200 },
      );
    };
    const w1 = await getCityWeather('Mumbai', { fetchImpl: rainyFetch });
    expect(w1.available).toBe(true);
    expect(w1.isLive).toBe(true);
    expect(w1.observationType).toBe('current');
    expect(w1.category).toBe('rainy');
    const w1Cached = await getCityWeather('Mumbai', { fetchImpl: rainyFetch });
    expect(w1Cached.cached).toBe(true);
    expect(calls).toBe(1);

    // Forecast only (not live current)
    clearWeatherCache();
    const forecastFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          hourly: { temperature_2m: [35], precipitation_probability: [5], weather_code: [0] },
        }),
        { status: 200 },
      );
    const wForecast = await getCityWeather('Delhi', { fetchImpl: forecastFetch, bypassCache: true });
    expect(wForecast.available).toBe(true);
    expect(wForecast.isLive).toBe(false);
    expect(wForecast.observationType).toBe('forecast');
    expect(wForecast.category).toBe('hot');

    // Rate limit 429 & Timeout failure never fabricate live weather
    const rateLimited = await getCityWeather('Pune', {
      bypassCache: true,
      fetchImpl: async () => new Response('Too Many Requests', { status: 429 }),
    });
    expect(rateLimited.available).toBe(false);
    expect(rateLimited.isLive).toBe(false);
    expect(rateLimited.observationType).toBe('unavailable');

    const timedOut = await getCityWeather('Hyderabad', {
      bypassCache: true,
      fetchImpl: async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
    });
    expect(timedOut.available).toBe(false);
    expect(timedOut.observationType).toBe('unavailable');

    // Invalid location rejected cleanly
    const invalidLoc = await getCityWeather('Atlantis');
    expect(invalidLoc.available).toBe(false);
    expect(invalidLoc.observationType).toBe('unavailable');
  });
});
