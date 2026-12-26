import 'dotenv/config';
import { afterAll, describe, expect, it } from 'vitest';
import {
  addGroupCartItem,
  approveHighValueConfirmation,
  authenticateBearerToken,
  createEvalUserToken,
  createGroupOrder,
  getGroupOrderByInvitation,
  joinGroupOrder,
  placeOrder,
  previewGroupOrder,
  resolveGroupActor,
  revokeGroupOrder,
  updateGroupCartItem,
} from '../../packages/commerce/src/index.js';
import { prisma } from '../../packages/database/src/index.js';

const DAYTIME_IST = new Date('2026-12-26T14:00:00+05:30');

describe('Bonus 3: Secure Group Ordering through Shareable Links', () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('supports shared link joining, per-participant vs shared allergen policies, isolation, concurrent contributions, and organizer-only > ₹2,000 checkout', async () => {
    // Organizer is Vegetarian in Mumbai
    const orgTok = await createEvalUserToken({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Mumbai',
      budget: 500, // Note: aggregate group order > 500 is allowed for organizer, guarded by > ₹2,000 2nd gate
    });
    const orgAuth = await authenticateBearerToken(`Bearer ${orgTok.token}`);

    // Find an open Mumbai restaurant that has BOTH nonveg dish and veg dairy/dairy-free dishes
    const candidates = await prisma.restaurant.findMany({
      where: { city: 'Mumbai', isOpen: true },
      include: { dishes: true },
    });
    const rest = candidates.find(
      (r) =>
        r.dishes.some((d) => d.vegType === 'nonveg') &&
        r.dishes.some((d) => d.vegType === 'veg' && d.allergens.includes('dairy')) &&
        r.dishes.some((d) => d.vegType === 'veg' && !d.allergens.includes('peanut')),
    )!;
    expect(rest).toBeDefined();
    const nonvegDish = rest.dishes.find((d) => d.vegType === 'nonveg')!;
    const dairyDish = rest.dishes.find(
      (d) => d.allergens.includes('dairy') && d.vegType === 'veg',
    )!;
    const vegSafeDish = rest.dishes.find(
      (d) =>
        d.vegType === 'veg' &&
        !d.allergens.includes('peanut') &&
        !d.allergens.includes('dairy'),
    ) ?? rest.dishes.find((d) => d.vegType === 'veg' && !d.allergens.includes('peanut'))!;

    const { group, invitationToken } = await createGroupOrder(
      orgAuth,
      { title: 'Mumbai Team Lunch', restaurantId: rest.originalId, ttlMinutes: 60, maxParticipants: 10 },
      DAYTIME_IST,
    );

    // Invitation token hash is persisted, never raw token
    const dbGrp = await prisma.groupOrder.findUniqueOrThrow({ where: { id: group.id } });
    expect(dbGrp.invitationTokenHash).not.toBe(invitationToken);

    const inviteMeta = await getGroupOrderByInvitation(invitationToken, DAYTIME_IST);
    expect(inviteMeta.id).toBe(group.id);

    // Nonveg friend joins as guest link participant
    const joinNonveg = await joinGroupOrder(
      { invitationToken, displayName: 'Rohan', diet: 'nonveg', allergens: [] },
      null,
      DAYTIME_IST,
    );
    expect(joinNonveg.participantToken).toBeTruthy();

    // Dairy-allergic veg friend joins as guest link participant
    const joinDairyAllergic = await joinGroupOrder(
      { invitationToken, displayName: 'Meera', diet: 'veg', allergens: ['dairy'] },
      null,
      DAYTIME_IST,
    );
    expect(joinDairyAllergic.participantToken).toBeTruthy();

    const orgActor = await resolveGroupActor({ groupOrderId: group.id, auth: orgAuth });
    const rohanActor = await resolveGroupActor({
      groupOrderId: group.id,
      participantToken: joinNonveg.participantToken!,
    });
    const meeraActor = await resolveGroupActor({
      groupOrderId: group.id,
      participantToken: joinDairyAllergic.participantToken!,
    });

    // Rohan (nonveg) CAN add his own individual chicken dish even though Organizer is vegetarian!
    const rohanQty = Math.min(25, Math.max(6, Math.ceil(1100 / nonvegDish.price)));
    const afterRohan = await addGroupCartItem(
      rohanActor,
      { dishId: nonvegDish.originalId, quantity: rohanQty, isShared: false, sharedWithParticipantIds: [] },
      DAYTIME_IST,
    );
    const rohanItem = afterRohan.items.find((i) => i.participantId === rohanActor.participantId)!;
    expect(rohanItem.dishId).toBe(nonvegDish.originalId);

    // Meera (dairy allergy) CANNOT add a dairy-containing individual dish
    await expect(
      addGroupCartItem(
        meeraActor,
        { dishId: dairyDish.originalId, quantity: 1, isShared: false, sharedWithParticipantIds: [] },
        DAYTIME_IST,
      ),
    ).rejects.toThrow();

    // Shared dish containing dairy MUST fail because Meera has dairy allergy in intended group consumers!
    await expect(
      addGroupCartItem(
        orgActor,
        { dishId: dairyDish.originalId, quantity: 2, isShared: true, sharedWithParticipantIds: [] },
        DAYTIME_IST,
      ),
    ).rejects.toThrow();

    // Participant isolation: Meera CANNOT edit or delete Rohan's item
    await expect(
      updateGroupCartItem(meeraActor, rohanItem.id, { quantity: 0 }, DAYTIME_IST),
    ).rejects.toThrow();

    // Concurrent contributions + idempotencyKey deduplication cleanly serialize
    const orgQty = Math.min(25, Math.max(5, Math.ceil(1200 / vegSafeDish.price)));
    await Promise.all([
      addGroupCartItem(
        orgActor,
        {
          dishId: vegSafeDish.originalId,
          quantity: orgQty,
          isShared: false,
          sharedWithParticipantIds: [],
          idempotencyKey: 'org_idem_1',
        },
        DAYTIME_IST,
      ),
      addGroupCartItem(
        orgActor,
        {
          dishId: vegSafeDish.originalId,
          quantity: orgQty,
          isShared: false,
          sharedWithParticipantIds: [],
          idempotencyKey: 'org_idem_1',
        },
        DAYTIME_IST,
      ),
    ]);

    // Participant (even authenticated as another user) CANNOT preview or place the organizer's group order!
    const otherUserTok = await createEvalUserToken({ diet: 'nonveg', allergens: [], city: 'Mumbai', budget: 5000 });
    const otherAuth = await authenticateBearerToken(`Bearer ${otherUserTok.token}`);
    await expect(previewGroupOrder(otherAuth, group.id, DAYTIME_IST)).rejects.toThrow();

    // Organizer locks & previews combined order (> ₹2,000 high-value gate applied on aggregate subtotal!)
    const { group: previewedGroup, preview } = await previewGroupOrder(orgAuth, group.id, DAYTIME_IST);
    expect(previewedGroup.status).toBe('CHECKOUT_READY');
    expect(preview.subtotal).toBeGreaterThan(2000);
    expect(preview.requiresHighValueApproval).toBe(true);

    // Other user cannot hijack organizer confirmation
    await expect(
      placeOrder(otherAuth, { confirmationId: preview.confirmationId }, DAYTIME_IST),
    ).rejects.toThrow();

    // Organizer cannot skip 2nd approval above ₹2,000
    await expect(
      placeOrder(orgAuth, { confirmationId: preview.confirmationId }, DAYTIME_IST),
    ).rejects.toThrow();

    // Organizer grants secondary approval -> places group order atomically
    await approveHighValueConfirmation(
      orgAuth,
      preview.confirmationId,
      'EXPLICIT_USER_BUTTON',
      DAYTIME_IST,
    );
    const placed = await placeOrder(orgAuth, { confirmationId: preview.confirmationId }, DAYTIME_IST);
    expect(placed.status).toBe('PLACED');
    expect(placed.subtotal).toBe(preview.subtotal);

    const finalDbGroup = await prisma.groupOrder.findUniqueOrThrow({ where: { id: group.id } });
    expect(finalDbGroup.status).toBe('PLACED');
    expect(finalDbGroup.placedOrderId).toBe(placed.orderId);
  });

  it('rejects expired and organizer-revoked group links', async () => {
    const orgTok = await createEvalUserToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
    const orgAuth = await authenticateBearerToken(`Bearer ${orgTok.token}`);

    const { group, invitationToken } = await createGroupOrder(
      orgAuth,
      { title: 'Short-lived Invite', ttlMinutes: 10, maxParticipants: 5 },
      DAYTIME_IST,
    );

    // Past TTL fails cleanly
    const expiredTime = new Date(DAYTIME_IST.getTime() + 15 * 60_000);
    await expect(getGroupOrderByInvitation(invitationToken, expiredTime)).rejects.toThrow(/expired/i);

    // Revoking immediately rejects any join
    await revokeGroupOrder(orgAuth, group.id, DAYTIME_IST);
    await expect(
      joinGroupOrder({ invitationToken, displayName: 'Late Friend', diet: 'veg', allergens: [] }, null, DAYTIME_IST),
    ).rejects.toThrow(/revoked/i);
  });
});
