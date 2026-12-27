import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { ensureHighValueThresholdNotice } from '../../packages/agent/src/index.js';
import {
  addToCart,
  approveHighValueConfirmation,
  authenticateBearerToken,
  clearCart,
  createEvalUserToken,
  placeOrder,
  previewOrder,
  registerUser,
  searchRestaurants,
  tryGeocodeAddress,
  updateUserProfile,
} from '../../packages/commerce/src/index.js';
import { prisma } from '../../packages/database/src/index.js';
import { RegisterRequestSchema } from '../../packages/shared/src/index.js';

const DAYTIME_IST = new Date('2026-12-26T14:00:00+05:30');

describe('Coordinate Provenance, Dislikes, Filtered searchHint & High-Value totalPayable Boundaries', () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('tracks coordinate provenance honestly (never claiming city-centre fallback as street-level) and invalidates confirmations on location edit', async () => {
    const email1 = `loc-fallback-${randomUUID()}@test.local`;
    const regFallback = await registerUser({
      email: email1,
      password: 'Password123!',
      name: 'Fallback User',
      city: 'Bengaluru',
      address: '100 Indiranagar 100ft Rd',
      diet: 'veg',
      allergens: [],
    });
    expect(regFallback.profile.address).toBe('100 Indiranagar 100ft Rd');
    expect(regFallback.profile.coordinateSource).toBe('CITY_CENTRE_FALLBACK');
    expect(regFallback.profile.isCityCentreFallback).toBe(true);
    expect(regFallback.profile.etaAccuracy).toBe('approximate_city_centre');

    const email2 = `loc-custom-${randomUUID()}@test.local`;
    const regCustom = await registerUser({
      email: email2,
      password: 'Password123!',
      name: 'Custom Coords User',
      city: 'Bengaluru',
      address: 'MG Road Metro',
      latitude: 12.9756,
      longitude: 77.6066,
      diet: 'veg',
      allergens: [],
    });
    expect(regCustom.profile.coordinateSource).toBe('USER_PROVIDED');
    expect(regCustom.profile.isCityCentreFallback).toBe(false);
    expect(regCustom.profile.etaAccuracy).toBe('custom_coordinates');

    // Reject single half-coordinate and out-of-bounds coordinates
    expect(() =>
      RegisterRequestSchema.parse({
        email: `bad-${randomUUID()}@test.local`,
        password: 'Password123!',
        name: 'Bad',
        city: 'Bengaluru',
        latitude: 12.97,
        diet: 'veg',
        allergens: [],
      }),
    ).toThrow();
    expect(() =>
      RegisterRequestSchema.parse({
        email: `oob-${randomUUID()}@test.local`,
        password: 'Password123!',
        name: 'OOB',
        city: 'Bengaluru',
        latitude: 99,
        longitude: 77.59,
        diet: 'veg',
        allergens: [],
      }),
    ).toThrow();

    // Geocoder validation: rejects cross-city (> 80km) responses and accepts consistent responses
    process.env.GEOCODER_API_URL = 'https://geocoder.test/search';
    const crossCity = await tryGeocodeAddress('MG Road', 'Bengaluru', {
      fetchImpl: async () =>
        new Response(JSON.stringify([{ lat: '28.6139', lon: '77.2090' }]), {
          status: 200,
        }),
    });
    expect(crossCity).toBeNull();

    const validGeo = await tryGeocodeAddress('MG Road', 'Bengaluru', {
      fetchImpl: async () =>
        new Response(JSON.stringify([{ lat: '12.9756', lon: '77.6066' }]), {
          status: 200,
        }),
    });
    expect(validGeo).toEqual({ lat: 12.9756, lng: 77.6066 });
    delete process.env.GEOCODER_API_URL;

    // Changing address invalidates pending confirmation
    const auth = await authenticateBearerToken(`Bearer ${regCustom.token}`);
    await addToCart(auth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST);
    const prev = await previewOrder(auth, { enforceBudget: true }, DAYTIME_IST);
    expect(prev.deliveryCoordinates.coordinateSource).toBe('USER_PROVIDED');
    await updateUserProfile(auth, { address: 'Koramangala 4th Block' });
    await expect(
      placeOrder(auth, { confirmationId: prev.confirmationId }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED' });
  });

  it('excludes disliked ingredients without modifying allergies and filters searchHint by active maxDishPrice', async () => {
    const { token } = await createEvalUserToken({
      diet: 'eggetarian',
      allergens: [],
      city: 'Bengaluru',
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);
    const filtered = await searchRestaurants(
      auth,
      { excludeIngredients: ['chicken'], includeClosed: false, limit: 10 },
      DAYTIME_IST,
    );
    for (const r of filtered.restaurants) {
      for (const d of r.matchingDishes) {
        expect(d.name.toLowerCase()).not.toContain('chicken');
      }
    }
    expect(auth.profile.allergens).toEqual([]);

    // Hyderabad veg tree_nut-free has NO dishes <= ₹150 -> searchHint must NOT suggest cuisines under ₹150!
    const hydTok = await createEvalUserToken({
      diet: 'veg',
      allergens: ['tree_nut'],
      city: 'Hyderabad',
    });
    const hydAuth = await authenticateBearerToken(`Bearer ${hydTok.token}`);
    const hydRes = await searchRestaurants(
      hydAuth,
      { cuisine: 'Desserts', maxDishPrice: 150, includeClosed: false },
      DAYTIME_IST,
    );
    expect(hydRes.totalMatches).toBe(0);
    expect(hydRes.searchHint).toContain('No open alternative dishes in Hyderabad satisfy all active constraints');
    expect(hydRes.searchHint).not.toMatch(/Open cuisines in Hyderabad.*South Indian/);
  });

  it('enforces exact ₹1,999, ₹2,000, and ₹2,001 high-value gate boundaries and guarantees ₹2,000 threshold messaging', async () => {
    const r001 = await prisma.restaurant.findUniqueOrThrow({ where: { originalId: 'R001' } });
    const tempIds = ['DT1999', 'DT2000', 'DT2001'];
    let testUserId: string | null = null;
    await prisma.orderItem.deleteMany({ where: { dishOriginalId: { in: tempIds } } });
    await prisma.dish.deleteMany({ where: { originalId: { in: tempIds } } });
    try {
      await prisma.dish.createMany({
        data: [
          {
            originalId: 'DT1999',
            restaurantId: r001.id,
            name: 'Temp Exact 1999 Platter',
            vegType: 'veg',
            jainFriendly: true,
            spiceLevel: 1,
            allergens: [],
            price: 1999,
            prepMinutes: 15,
            rating: 4.5,
          },
          {
            originalId: 'DT1875',
            restaurantId: r001.id,
            name: 'Temp Total 1999 Platter',
            vegType: 'veg',
            jainFriendly: true,
            spiceLevel: 1,
            allergens: [],
            price: 1875,
            prepMinutes: 15,
            rating: 4.5,
          },
          {
            originalId: 'DT1876',
            restaurantId: r001.id,
            name: 'Temp Total 2000 Platter',
            vegType: 'veg',
            jainFriendly: true,
            spiceLevel: 1,
            allergens: [],
            price: 1876,
            prepMinutes: 15,
            rating: 4.5,
          },
          {
            originalId: 'DT1877',
            restaurantId: r001.id,
            name: 'Temp Total 2001 Platter',
            vegType: 'veg',
            jainFriendly: true,
            spiceLevel: 1,
            allergens: [],
            price: 1877,
            prepMinutes: 15,
            rating: 4.5,
          },
          {
            originalId: 'DT1950',
            restaurantId: r001.id,
            name: 'Temp Total 2078 Platter',
            vegType: 'veg',
            jainFriendly: true,
            spiceLevel: 1,
            allergens: [],
            price: 1950,
            prepMinutes: 15,
            rating: 4.5,
          },
        ],
      });

      const { token } = await createEvalUserToken({
        diet: 'veg',
        allergens: [],
        city: 'Bengaluru',
      });
      const auth = await authenticateBearerToken(`Bearer ${token}`);
      testUserId = auth.userId;

      // totalPayable = 1875 + 30 + 94 = ₹1,999 -> STANDARD (no secondary approval required)
      await addToCart(auth, { dishId: 'DT1875', quantity: 1 }, DAYTIME_IST);
      const prev1999 = await previewOrder(auth, { enforceBudget: false }, DAYTIME_IST);
      expect(prev1999.subtotal).toBe(1875);
      expect(prev1999.totalPayable).toBe(1999);
      expect(prev1999.requiresHighValueApproval).toBe(false);

      // totalPayable = 1876 + 30 + 94 = ₹2,000 -> STANDARD (strictly greater than ₹2,000 triggers 2nd approval)
      await clearCart(auth);
      await addToCart(auth, { dishId: 'DT1876', quantity: 1 }, DAYTIME_IST);
      const prev2000 = await previewOrder(auth, { enforceBudget: false }, DAYTIME_IST);
      expect(prev2000.subtotal).toBe(1876);
      expect(prev2000.totalPayable).toBe(2000);
      expect(prev2000.requiresHighValueApproval).toBe(false);

      // Invalidated when cart changes to ₹1,877 subtotal (₹2,001 total payable)
      await clearCart(auth);
      await addToCart(auth, { dishId: 'DT1877', quantity: 1 }, DAYTIME_IST);
      await expect(
        placeOrder(auth, { confirmationId: prev2000.confirmationId }, DAYTIME_IST),
      ).rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED' });

      // totalPayable = 1877 + 30 + 94 = ₹2,001 -> HIGH_VALUE_REQUIRED; rejected without 2nd approval; cart stays intact
      const prev2001 = await previewOrder(auth, { enforceBudget: false }, DAYTIME_IST);
      expect(prev2001.subtotal).toBe(1877);
      expect(prev2001.totalPayable).toBe(2001);
      expect(prev2001.requiresHighValueApproval).toBe(true);
      await expect(
        placeOrder(auth, { confirmationId: prev2001.confirmationId }, DAYTIME_IST),
      ).rejects.toMatchObject({ code: 'HIGH_VALUE_APPROVAL_REQUIRED' });
      expect(
        await prisma.cartItem.count({
          where: { cart: { userId: auth.userId, status: 'ACTIVE' } },
        }),
      ).toBe(1);

      // Subtotal ₹1,950 (<= ₹2,000) WITH delivery+GST = ₹2,078 (> ₹2,000) MUST trigger secondary approval
      await clearCart(auth);
      await addToCart(auth, { dishId: 'DT1950', quantity: 1 }, DAYTIME_IST);
      const prev2078 = await previewOrder(auth, { enforceBudget: false }, DAYTIME_IST);
      expect(prev2078.subtotal).toBe(1950);
      expect(prev2078.totalPayable).toBe(2078);
      expect(prev2078.requiresHighValueApproval).toBe(true);
      await expect(
        placeOrder(auth, { confirmationId: prev2078.confirmationId }, DAYTIME_IST),
      ).rejects.toMatchObject({ code: 'HIGH_VALUE_APPROVAL_REQUIRED' });

      // Deterministic ₹2,000 notice guard catches replies missing literal threshold (e.g. bulk estimate > ₹2,000 total payable)
      const guardedBulk = ensureHighValueThresholdNotice({
        replyText: 'That comes to ₹2,860 for 10 Paneer Butter Masala portions. Do you want to approve?',
        requiresHighValuePreview: false,
        cartSubtotal: 0,
        requestedQuantity: 10,
        toolTraces: [
          {
            toolCallId: 'tc_hv_bulk',
            toolName: 'search_restaurants',
            args: { query: 'paneer' },
            status: 'success',
            durationMs: 10,
            summary: 'Found 1 restaurant',
            result: { restaurants: [{ matchingDishes: [{ price: 286 }] }] },
          },
        ],
      });
      expect(guardedBulk.text).toContain('₹2,000');
      expect(guardedBulk.appendedNotice).not.toBeNull();

      // Does not duplicate when reply already mentions ₹2,000
      const alreadyMentioned = ensureHighValueThresholdNotice({
        replyText: 'Total payable ₹2,078 exceeds ₹2,000; secondary approval required.',
        requiresHighValuePreview: true,
        cartSubtotal: 1950,
        requestedQuantity: 1,
        toolTraces: [],
      });
      expect(alreadyMentioned.appendedNotice).toBeNull();

      // Explicit secondary approval allows exact ₹2,078 total payable order placement
      await approveHighValueConfirmation(
        auth,
        prev2078.confirmationId,
        'EXPLICIT_USER_BUTTON',
        DAYTIME_IST,
      );
      const placed = await placeOrder(
        auth,
        { confirmationId: prev2078.confirmationId },
        DAYTIME_IST,
      );
      expect(placed.subtotal).toBe(1950);
      expect(placed.totalPayable).toBe(2078);
    } finally {
      if (testUserId) {
        await prisma.order.deleteMany({ where: { userId: testUserId } });
      }
      await prisma.orderItem.deleteMany({ where: { dishOriginalId: { in: tempIds } } });
      await prisma.dish.deleteMany({ where: { originalId: { in: tempIds } } });
    }
  });
});
