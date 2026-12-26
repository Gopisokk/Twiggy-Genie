import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addToCart,
  advanceOrderLifecycleTick,
  approveHighValueConfirmation,
  authenticateBearerToken,
  cancelOrder,
  clearCart,
  createEvalUserToken,
  getRestaurantMenu,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  updateUserProfile,
} from '../../packages/commerce/src/index.js';
import { prisma } from '../../packages/database/src/index.js';

// Fixed IST daytime timestamp (14:00 IST) so 10:00-23:00 restaurants are open and 18:00-02:00 are closed
const DAYTIME_IST = new Date('2026-12-26T14:00:00+05:30');
// Fixed IST late-night timestamp (23:30 IST) so 18:00-02:00 restaurants are open and 10:00-23:00 are closed
const LATE_NIGHT_IST = new Date('2026-12-26T23:30:00+05:30');

describe('Commerce services, availability, confirmation state machine, and order simulator', () => {
  beforeAll(async () => {
    const count = await prisma.restaurant.count();
    expect(count).toBe(120);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('rejects invalid restaurants, invalid dishes, mixed-restaurant carts, closed restaurants, and outside-hours restaurants', async () => {
    const { token } = await createEvalUserToken({
      diet: 'nonveg',
      allergens: [],
      city: 'Bengaluru',
      budget: 5000,
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    await expect(
      getRestaurantMenu(auth, { restaurantId: 'R999', onlyEligibleForUser: false }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'RESTAURANT_NOT_FOUND' });

    await expect(
      addToCart(auth, { dishId: 'D9999', quantity: 1 }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'DISH_NOT_FOUND' });

    // R013 has is_open=false; its first dish is D0301
    await expect(
      addToCart(auth, { dishId: 'D0301', quantity: 1 }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'RESTAURANT_CLOSED' });

    // Finding 4: Bengaluru user CANNOT add Hyderabad dish D0226 (R010) even during late-night hours
    await expect(
      addToCart(auth, { dishId: 'D0226', quantity: 1 }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'CROSS_CITY_ORDER' });
    await expect(
      addToCart(auth, { dishId: 'D0226', quantity: 1 }, LATE_NIGHT_IST),
    ).rejects.toMatchObject({ code: 'CROSS_CITY_ORDER' });

    // Hyderabad user verifies R010 (18:00-02:00 IST) is closed at 14:00 IST and open at 23:30 IST
    const hydTok = await createEvalUserToken({
      diet: 'nonveg',
      allergens: [],
      city: 'Hyderabad',
      budget: 5000,
    });
    const hydAuth = await authenticateBearerToken(`Bearer ${hydTok.token}`);
    await expect(
      addToCart(hydAuth, { dishId: 'D0226', quantity: 1 }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'RESTAURANT_CLOSED' });

    const lateCart = await addToCart(
      hydAuth,
      { dishId: 'D0226', quantity: 1 },
      LATE_NIGHT_IST,
    );
    expect(lateCart.restaurantId).toBe('R010');

    // Trying to add a Bengaluru dish (D0001) to a Hyderabad user's cart is rejected with CROSS_CITY_ORDER
    await expect(
      addToCart(hydAuth, { dishId: 'D0001', quantity: 1 }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'CROSS_CITY_ORDER' });

    // Trying to add a dish from another Bengaluru restaurant without clearing triggers MIXED_RESTAURANT_CART
    await addToCart(auth, { dishId: 'D0001', quantity: 1 }, DAYTIME_IST);
    const otherBlrDish = await prisma.dish.findFirstOrThrow({
      where: {
        restaurant: {
          city: 'Bengaluru',
          isOpen: true,
          originalId: { not: 'R001' },
        },
      },
    });
    await expect(
      addToCart(auth, { dishId: otherBlrDish.originalId, quantity: 1 }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'MIXED_RESTAURANT_CART' });

    await clearCart(auth);

    // Invalid quantities rejected
    await expect(
      addToCart(auth, { dishId: 'D0001', quantity: 0 }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'INVALID_QUANTITY' });
    await expect(
      addToCart(auth, { dishId: 'D0001', quantity: 26 }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'INVALID_QUANTITY' });

    // Duplicate additions accumulate quantity & bump cart version
    const first = await addToCart(auth, { dishId: 'D0001', quantity: 1 }, DAYTIME_IST);
    const second = await addToCart(auth, { dishId: 'D0001', quantity: 2 }, DAYTIME_IST);
    expect(second.items[0]?.quantity).toBe(3);
    expect(second.version).toBeGreaterThan(first.version);
  });

  it('enforces diet and allergen traps on real dataset items', async () => {
    // Veg + peanut allergy in Bengaluru
    const { token: vegTok } = await createEvalUserToken({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 2000,
    });
    const vegAuth = await authenticateBearerToken(`Bearer ${vegTok}`);

    // D0002 is Chettinad Chicken (nonveg) -> blocked
    await expect(
      addToCart(vegAuth, { dishId: 'D0002', quantity: 1 }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });

    // D0010 is Lemon Rice with peanut -> blocked
    await expect(
      addToCart(vegAuth, { dishId: 'D0010', quantity: 1 }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });

    // D0005 is Idli Sambar (veg, jain_friendly, no allergens) -> allowed
    const okCart = await addToCart(vegAuth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST);
    expect(okCart.items[0]?.dishId).toBe('D0005');

    // Jain user selecting D0001 (Mysore Masala Dosa, jain_friendly=false) -> blocked
    const { token: jainTok } = await createEvalUserToken({
      diet: 'jain',
      allergens: [],
      city: 'Bengaluru',
      budget: 2000,
    });
    const jainAuth = await authenticateBearerToken(`Bearer ${jainTok}`);
    await expect(
      addToCart(jainAuth, { dishId: 'D0001', quantity: 1 }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });
    const jainOk = await addToCart(jainAuth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST);
    expect(jainOk.items[0]?.dishId).toBe('D0005');

    // Backend search filters in Bengaluru for spicy veg under 300 within 30m
    const search = await searchRestaurants(
      vegAuth,
      {
        city: 'Bengaluru',
        vegOnly: true,
        maxDishPrice: 300,
        minSpiceLevel: 3,
        maxEtaMinutes: 30,
        includeClosed: false,
        limit: 10,
      },
      DAYTIME_IST,
    );
    expect(search.totalMatches).toBeGreaterThan(0);
    for (const r of search.restaurants) {
      expect(r.availableNow).toBe(true);
      for (const d of r.matchingDishes) {
        expect(d.vegType).toBe('veg');
        expect(d.price).toBeLessThanOrEqual(300);
        expect(d.spiceLevel).toBeGreaterThanOrEqual(3);
        expect(d.estimatedEtaMinutes).toBeLessThanOrEqual(30);
        expect(d.allergens).not.toContain('peanut');
      }
    }
  });

  it('rejects missing, invalid, expired, reused, cart-modified, profile-modified, and concurrent confirmations, plus enforces > ₹2,000 high-value gate', async () => {
    const { token } = await createEvalUserToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 10000,
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    await addToCart(auth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST);
    const prev1 = await previewOrder(auth, { enforceBudget: true }, DAYTIME_IST);

    // Invalid confirmation ID
    await expect(
      placeOrder(auth, { confirmationId: 'conf_does_not_exist' }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_INVALID' });

    // Expired confirmation fails
    await expect(
      placeOrder(
        auth,
        { confirmationId: prev1.confirmationId },
        new Date(DAYTIME_IST.getTime() + 400_000),
      ),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED' });

    // Modify cart -> invalidates prev1
    await addToCart(auth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST);
    await expect(
      placeOrder(auth, { confirmationId: prev1.confirmationId }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED' });

    // Fresh preview -> then change profile address -> invalidates prev2
    const prev2 = await previewOrder(auth, { enforceBudget: true }, DAYTIME_IST);
    await updateUserProfile(auth, { address: '42 Indiranagar, Bengaluru' });
    const refreshedAuth = await authenticateBearerToken(`Bearer ${token}`);
    await expect(
      placeOrder(refreshedAuth, { confirmationId: prev2.confirmationId }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED' });

    // Fresh preview + concurrent placement race test -> only 1 succeeds
    const prev3 = await previewOrder(refreshedAuth, { enforceBudget: true }, DAYTIME_IST);
    const race = await Promise.allSettled([
      placeOrder(refreshedAuth, { confirmationId: prev3.confirmationId }, DAYTIME_IST),
      placeOrder(refreshedAuth, { confirmationId: prev3.confirmationId }, DAYTIME_IST),
    ]);
    const fulfilled = race.filter((r) => r.status === 'fulfilled');
    const rejected = race.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    // Reused confirmation fails
    await expect(
      placeOrder(refreshedAuth, { confirmationId: prev3.confirmationId }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_ALREADY_USED' });

    // > ₹2,000 High-Value Order Gate: D0001 is ₹343 * 7 = ₹2,401
    await addToCart(refreshedAuth, { dishId: 'D0001', quantity: 7 }, DAYTIME_IST);
    const hvPreview = await previewOrder(
      refreshedAuth,
      { enforceBudget: true },
      DAYTIME_IST,
    );
    expect(hvPreview.subtotal).toBeGreaterThan(2000);
    expect(hvPreview.requiresHighValueApproval).toBe(true);

    // Cannot place without second explicit approval
    await expect(
      placeOrder(refreshedAuth, { confirmationId: hvPreview.confirmationId }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'HIGH_VALUE_APPROVAL_REQUIRED' });

    // Record secondary approval -> placement succeeds
    await approveHighValueConfirmation(
      refreshedAuth,
      hvPreview.confirmationId,
      'EXPLICIT_USER_BUTTON',
      DAYTIME_IST,
    );
    const hvOrder = await placeOrder(
      refreshedAuth,
      { confirmationId: hvPreview.confirmationId },
      DAYTIME_IST,
    );
    expect(hvOrder.subtotal).toBe(hvPreview.subtotal);
    expect(hvOrder.status).toBe('PLACED');
  });

  it('simulates full order lifecycle and enforces cancellation & terminal state rules', async () => {
    const { token } = await createEvalUserToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 2000,
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    // Order 1: test cancellation in PLACED state
    await addToCart(auth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST);
    const p1 = await previewOrder(auth, { enforceBudget: true }, DAYTIME_IST);
    const o1 = await placeOrder(auth, { confirmationId: p1.confirmationId }, DAYTIME_IST);
    const cancelled = await cancelOrder(
      auth,
      { orderId: o1.orderId, reason: 'Changed mind' },
      DAYTIME_IST,
    );
    expect(cancelled.order.status).toBe('CANCELLED');

    // Order 2: advance PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED
    await addToCart(auth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST);
    const p2 = await previewOrder(auth, { enforceBudget: true }, DAYTIME_IST);
    const t0 = new Date('2026-12-26T14:00:00+05:30');
    const o2 = await placeOrder(auth, { confirmationId: p2.confirmationId }, t0);

    // Advance to ACCEPTED (at +20s)
    await advanceOrderLifecycleTick(new Date(t0.getTime() + 20_000));
    let tracked = await trackOrder(auth, { orderId: o2.orderId });
    expect(tracked.orders[0]?.status).toBe('ACCEPTED');

    // Advance to PREPARING -> cancellation must now be rejected
    await advanceOrderLifecycleTick(new Date(t0.getTime() + 40_000));
    tracked = await trackOrder(auth, { orderId: o2.orderId });
    expect(tracked.orders[0]?.status).toBe('PREPARING');
    await expect(
      cancelOrder(auth, { orderId: o2.orderId }, new Date(t0.getTime() + 41_000)),
    ).rejects.toMatchObject({ code: 'ORDER_NOT_CANCELLABLE' });

    // Advance to OUT_FOR_DELIVERY -> DELIVERED
    await advanceOrderLifecycleTick(new Date(t0.getTime() + 60_000));
    await advanceOrderLifecycleTick(new Date(t0.getTime() + 80_000));
    tracked = await trackOrder(auth, { orderId: o2.orderId });
    expect(tracked.orders[0]?.status).toBe('DELIVERED');
    expect(tracked.orders[0]?.history.map((h) => h.status)).toEqual([
      'PLACED',
      'ACCEPTED',
      'PREPARING',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
    ]);

    // Further simulator ticks do not mutate DELIVERED
    await advanceOrderLifecycleTick(new Date(t0.getTime() + 120_000));
    tracked = await trackOrder(auth, { orderId: o2.orderId });
    expect(tracked.orders[0]?.status).toBe('DELIVERED');
  });
});
