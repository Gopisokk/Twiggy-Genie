import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import {
  addGroupCartItem,
  addToCart,
  approveHighValueConfirmation,
  authenticateBearerToken,
  createEvalUserToken,
  createGroupOrder,
  getGroupOrderViewForActor,
  joinGroupOrder,
  placeOrder,
  previewOrder,
  registerUser,
  resolveGroupActor,
  searchRestaurants,
  tryGeocodeAddress,
  updateGroupCartItem,
  updateUserProfile,
} from '../../packages/commerce/src/index.js';
import { prisma } from '../../packages/database/src/index.js';
import { RegisterRequestSchema } from '../../packages/shared/src/index.js';

const DAYTIME_IST = new Date('2026-12-26T14:00:00+05:30');

describe('Coordinate Provenance, Dislikes, Filtered searchHint, High-Value Boundaries & Group Privacy', () => {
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

  it('enforces exact ₹2,000 vs ₹2,001 high-value gate boundary and preserves cart on failed placement', async () => {
    const { token } = await createEvalUserToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    // Find an open dish whose exact price divides cleanly into 2000 or combine with a cheap dish
    const openDishes = await prisma.dish.findMany({
      where: {
        vegType: 'veg',
        restaurant: { city: 'Bengaluru', isOpen: true, originalId: 'R001' },
      },
    });
    // Temporarily pick a dish & test exact > 2000 threshold math via a realistic dish quantity
    const baseDish = openDishes.sort((a, b) => a.price - b.price)[0]!;
    const qtyUnderOrEqual2000 = Math.floor(2000 / baseDish.price);
    const qtyOver2000 = qtyUnderOrEqual2000 + 1;
    expect(baseDish.price * qtyUnderOrEqual2000).toBeLessThanOrEqual(2000);
    expect(baseDish.price * qtyOver2000).toBeGreaterThan(2000);

    await addToCart(auth, { dishId: baseDish.originalId, quantity: qtyUnderOrEqual2000 }, DAYTIME_IST);
    const prevStd = await previewOrder(auth, { enforceBudget: false }, DAYTIME_IST);
    expect(prevStd.requiresHighValueApproval).toBe(false);

    // Increase quantity by 1 -> crosses > ₹2,000 boundary -> requires 2nd approval AND invalidates old confId
    await addToCart(auth, { dishId: baseDish.originalId, quantity: 1 }, DAYTIME_IST);
    await expect(
      placeOrder(auth, { confirmationId: prevStd.confirmationId }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED' });

    const prevHv = await previewOrder(auth, { enforceBudget: false }, DAYTIME_IST);
    expect(prevHv.requiresHighValueApproval).toBe(true);
    await expect(
      placeOrder(auth, { confirmationId: prevHv.confirmationId }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'HIGH_VALUE_APPROVAL_REQUIRED' });

    // Cart must remain intact after rejected placement
    const stillItems = await prisma.cartItem.count({
      where: { cart: { userId: auth.userId, status: 'ACTIVE' } },
    });
    expect(stillItems).toBe(1);

    await approveHighValueConfirmation(auth, prevHv.confirmationId, 'EXPLICIT_USER_BUTTON', DAYTIME_IST);
    const placed = await placeOrder(auth, { confirmationId: prevHv.confirmationId }, DAYTIME_IST);
    expect(placed.subtotal).toBe(baseDish.price * qtyOver2000);
  });

  it('minimizes participant dietary/allergen exposure in group orders and rejects invalid consumer IDs', async () => {
    const orgTok = await createEvalUserToken({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
    });
    const orgAuth = await authenticateBearerToken(`Bearer ${orgTok.token}`);
    const { group, invitationToken } = await createGroupOrder(
      orgAuth,
      { title: 'Privacy Group', restaurantId: 'R001', ttlMinutes: 60, maxParticipants: 6 },
      DAYTIME_IST,
    );

    const joinA = await joinGroupOrder(
      { invitationToken, displayName: 'Ananya', diet: 'jain', allergens: ['dairy', 'soy'] },
      null,
      DAYTIME_IST,
    );
    const joinB = await joinGroupOrder(
      { invitationToken, displayName: 'Vikram', diet: 'nonveg', allergens: ['shellfish'] },
      null,
      DAYTIME_IST,
    );

    const actorA = await resolveGroupActor({ groupOrderId: group.id, participantToken: joinA.participantToken! });
    const actorB = await resolveGroupActor({ groupOrderId: group.id, participantToken: joinB.participantToken! });
    const orgActor = await resolveGroupActor({ groupOrderId: group.id, auth: orgAuth });

    // Ananya sees her OWN profile, NOT Vikram's raw allergens/diet
    const viewA = await getGroupOrderViewForActor(actorA, DAYTIME_IST);
    const selfInA = viewA.participants.find((p) => p.id === actorA.participantId)!;
    const vikramInA = viewA.participants.find((p) => p.id === actorB.participantId)!;
    expect(selfInA.diet).toBe('jain');
    expect(selfInA.allergens).toEqual(['dairy', 'soy']);
    expect(vikramInA.diet).toBeNull();
    expect(vikramInA.allergens).toEqual([]);
    expect(vikramInA.restrictionsHidden).toBe(true);
    expect(viewA.confirmationId).toBeNull();

    // Organizer sees full profiles for checkout safety verification
    const viewOrg = await getGroupOrderViewForActor(orgActor, DAYTIME_IST);
    expect(viewOrg.participants.find((p) => p.id === actorB.participantId)?.diet).toBe('nonveg');

    // Invalid/cross-group shared consumer ID rejected
    await expect(
      addGroupCartItem(
        actorB,
        {
          dishId: 'D0001',
          quantity: 1,
          isShared: true,
          sharedWithParticipantIds: ['fake-non-member-id'],
        },
        DAYTIME_IST,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_CONSUMERS' });

    // Vikram adds an eligible dish; Ananya cannot modify Vikram's item
    const added = await addGroupCartItem(
      actorB,
      { dishId: 'D0001', quantity: 1, isShared: false },
      DAYTIME_IST,
    );
    const vikramItemId = added.items[0]!.id;
    await expect(
      updateGroupCartItem(actorA, vikramItemId, { quantity: 0 }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
