import { Prisma, prisma } from '@twiggy/database';
import {
  ALLERGEN_LIMITATION_NOTICE,
  computeCartHash,
  evaluateDishPolicy,
  generateConfirmationId,
  generateOpaqueToken,
  hashToken,
  recordAuditEvent,
} from '@twiggy/security';
import {
  DEFAULT_CONFIRMATION_TTL_SECONDS,
  HIGH_VALUE_THRESHOLD_INR,
  calculateEtaMinutes,
  checkRestaurantAvailability,
  normalizeAllergenList,
  type CreateGroupOrderInput,
  type DietType,
  type GroupAddItemInput,
  type GroupModerateParticipantInput,
  type GroupOrderStatus,
  type GroupUpdateItemInput,
  type JoinGroupOrderInput,
  type PreviewOrderOutput,
  type VegType,
} from '@twiggy/shared';
import type { AuthContext } from './auth-service.js';
import { getDeliveryModelConfig } from './catalog-service.js';
import { AppError } from './errors.js';
import { groupOrderEvents } from './order-events.js';

export interface GroupActor {
  participantId: string;
  groupOrderId: string;
  role: 'ORGANIZER' | 'PARTICIPANT';
  userId: string | null;
  displayName: string;
}

export interface GroupOrderView {
  id: string;
  title: string;
  organizerId: string;
  restaurantId: string | null;
  restaurantName: string | null;
  status: GroupOrderStatus;
  version: number;
  maxParticipants: number;
  expiresAt: string;
  revokedAt: string | null;
  confirmationId: string | null;
  placedOrderId: string | null;
  subtotal: number;
  requiresHighValueApproval: boolean;
  highValueThresholdInr: number;
  participants: Array<{
    id: string;
    displayName: string;
    diet: DietType | null;
    allergens: string[];
    restrictionsHidden?: boolean;
    role: 'ORGANIZER' | 'PARTICIPANT';
    joinedAt: string;
  }>;
  items: Array<{
    id: string;
    participantId: string;
    participantName: string;
    dishId: string;
    dishName: string;
    vegType: VegType;
    jainFriendly: boolean;
    allergens: string[];
    quantity: number;
    unitPrice: number;
    lineTotal: number;
    isShared: boolean;
    sharedWithParticipantIds: string[];
    policyCompliant: boolean;
    policyWarnings: string[];
  }>;
  dietaryWarnings: string[];
  latestEventSeq: number;
  createdAt: string;
}

type FullGroupOrder = Prisma.GroupOrderGetPayload<{
  include: {
    restaurant: true;
    participants: true;
    items: {
      include: {
        dish: { include: { restaurant: true } };
        participant: true;
      };
    };
    events: { orderBy: { seq: 'asc' } };
  };
}>;

const GROUP_INCLUDE = {
  restaurant: true,
  participants: { orderBy: { joinedAt: 'asc' as const } },
  items: {
    include: {
      dish: { include: { restaurant: true } },
      participant: true,
    },
    orderBy: { createdAt: 'asc' as const },
  },
  events: { orderBy: { seq: 'asc' as const } },
} satisfies Prisma.GroupOrderInclude;

export interface GroupOrderViewer {
  participantId?: string;
  isOrganizer?: boolean;
}

export function redactGroupOrderViewForBroadcast(view: GroupOrderView): GroupOrderView {
  return {
    ...view,
    confirmationId: null,
    participants: view.participants.map((p) => ({
      ...p,
      diet: null,
      allergens: [],
      restrictionsHidden: true,
    })),
    items: view.items.map((item) => ({
      ...item,
      policyWarnings: item.policyCompliant
        ? []
        : [`Policy conflict detected on ${item.dishName} (${item.isShared ? 'shared' : 'individual'}).`],
    })),
    dietaryWarnings:
      view.dietaryWarnings.length > 0
        ? [`${view.dietaryWarnings.length} dietary/allergen conflict(s) require organizer review.`]
        : [],
  };
}

export function formatGroupOrderView(
  group: FullGroupOrder,
  viewer: GroupOrderViewer = { isOrganizer: true },
): GroupOrderView {
  const showAllProfiles = viewer.isOrganizer === true;
  const dietaryWarnings: string[] = [];
  let subtotal = 0;

  const formattedItems = group.items.map((item) => {
    const unitPrice = item.dish.price;
    const lineTotal = unitPrice * item.quantity;
    subtotal += lineTotal;

    const consumers = item.isShared
      ? item.sharedWithParticipantIds.length > 0
        ? group.participants.filter((p) =>
            item.sharedWithParticipantIds.includes(p.id),
          )
        : group.participants
      : [item.participant];

    const itemWarnings: string[] = [];
    for (const consumer of consumers) {
      const check = evaluateDishPolicy(
        {
          diet: consumer.diet as DietType,
          allergens: consumer.allergens,
        },
        {
          id: item.dish.originalId,
          name: item.dish.name,
          vegType: item.dish.vegType as VegType,
          jainFriendly: item.dish.jainFriendly,
          allergens: item.dish.allergens,
          price: unitPrice,
        },
      );
      if (!check.allowed) {
        const canSeeRawProfile =
          showAllProfiles || consumer.id === viewer.participantId;
        itemWarnings.push(
          canSeeRawProfile
            ? `${item.dish.name} (${item.isShared ? 'shared' : 'individual'}): ${consumer.displayName} (${consumer.diet}${consumer.allergens.length ? `, no ${consumer.allergens.join('/')}` : ''}) -> ${check.reasons.join(' ')}`
            : `${item.dish.name} (${item.isShared ? 'shared' : 'individual'}): conflicts with a participant's dietary/allergen restriction.`,
        );
      }
    }

    dietaryWarnings.push(...itemWarnings);

    return {
      id: item.id,
      participantId: item.participantId,
      participantName: item.participant.displayName,
      dishId: item.dish.originalId,
      dishName: item.dish.name,
      vegType: item.dish.vegType as VegType,
      jainFriendly: item.dish.jainFriendly,
      allergens: item.dish.allergens,
      quantity: item.quantity,
      unitPrice,
      lineTotal,
      isShared: item.isShared,
      sharedWithParticipantIds: item.sharedWithParticipantIds,
      policyCompliant: itemWarnings.length === 0,
      policyWarnings: itemWarnings,
    };
  });

  const latestEventSeq = group.events.reduce(
    (max, evt) => Math.max(max, evt.seq),
    0,
  );

  return {
    id: group.id,
    title: group.title,
    organizerId: group.organizerId,
    restaurantId: group.restaurant?.originalId ?? null,
    restaurantName: group.restaurant?.name ?? null,
    status: group.status as GroupOrderStatus,
    version: group.version,
    maxParticipants: group.maxParticipants,
    expiresAt: group.expiresAt.toISOString(),
    revokedAt: group.revokedAt ? group.revokedAt.toISOString() : null,
    confirmationId: showAllProfiles ? group.confirmationId : null,
    placedOrderId: group.placedOrderId,
    subtotal,
    requiresHighValueApproval: subtotal > HIGH_VALUE_THRESHOLD_INR,
    highValueThresholdInr: HIGH_VALUE_THRESHOLD_INR,
    participants: group.participants.map((p) => {
      const canSeeProfile = showAllProfiles || p.id === viewer.participantId;
      return {
        id: p.id,
        displayName: p.displayName,
        diet: canSeeProfile ? (p.diet as DietType) : null,
        allergens: canSeeProfile ? p.allergens : [],
        restrictionsHidden: !canSeeProfile,
        role: p.role as 'ORGANIZER' | 'PARTICIPANT',
        joinedAt: p.joinedAt.toISOString(),
      };
    }),
    items: formattedItems,
    dietaryWarnings,
    latestEventSeq,
    createdAt: group.createdAt.toISOString(),
  };
}

export async function resolveGroupActor(params: {
  groupOrderId: string;
  auth?: AuthContext | null;
  participantToken?: string | null;
}): Promise<GroupActor> {
  const { groupOrderId, auth, participantToken } = params;

  if (auth) {
    const group = await prisma.groupOrder.findUnique({
      where: { id: groupOrderId },
      include: { participants: true },
    });
    if (!group) {
      throw new AppError('GROUP_NOT_FOUND', 404, 'Group order not found.');
    }
    if (group.organizerId === auth.userId) {
      const orgPart = group.participants.find((p) => p.userId === auth.userId);
      if (orgPart) {
        return {
          participantId: orgPart.id,
          groupOrderId,
          role: 'ORGANIZER',
          userId: auth.userId,
          displayName: orgPart.displayName,
        };
      }
    }
    const existing = group.participants.find((p) => p.userId === auth.userId);
    if (existing) {
      return {
        participantId: existing.id,
        groupOrderId,
        role: existing.role as 'ORGANIZER' | 'PARTICIPANT',
        userId: auth.userId,
        displayName: existing.displayName,
      };
    }
  }

  if (participantToken && participantToken.trim().length > 0) {
    const hash = hashToken(participantToken.trim());
    const participant = await prisma.groupParticipant.findFirst({
      where: {
        groupOrderId,
        guestSessionTokenHash: hash,
      },
    });
    if (participant) {
      return {
        participantId: participant.id,
        groupOrderId,
        role: participant.role as 'ORGANIZER' | 'PARTICIPANT',
        userId: participant.userId,
        displayName: participant.displayName,
      };
    }
  }

  throw new AppError(
    'GROUP_UNAUTHORIZED',
    401,
    'Valid group participant token or organizer authentication is required.',
  );
}

export async function createGroupOrder(
  auth: AuthContext,
  input: CreateGroupOrderInput,
  now: Date = new Date(),
): Promise<{ group: GroupOrderView; invitationToken: string; invitationUrlPath: string }> {
  let restaurantDbId: string | null = null;
  if (input.restaurantId) {
    const rest = await prisma.restaurant.findUnique({
      where: { originalId: input.restaurantId },
    });
    if (!rest) {
      throw new AppError('RESTAURANT_NOT_FOUND', 404, `Restaurant "${input.restaurantId}" not found.`);
    }
    if (rest.city.toLowerCase() !== auth.profile.city.toLowerCase()) {
      throw new AppError(
        'CITY_MISMATCH',
        409,
        `Restaurant "${rest.name}" is in ${rest.city}, outside your profile city (${auth.profile.city}).`,
      );
    }
    const avail = checkRestaurantAvailability(rest.isOpen, rest.openingHours, now);
    if (!avail.available) {
      throw new AppError('RESTAURANT_CLOSED', 409, avail.reason);
    }
    restaurantDbId = rest.id;
  }

  const invitationToken = generateOpaqueToken('grp_inv');
  const invitationTokenHash = hashToken(invitationToken);
  const groupId = generateOpaqueToken('grp').slice(0, 20);
  const expiresAt = new Date(now.getTime() + input.ttlMinutes * 60_000);

  const created = await prisma.$transaction(async (tx) => {
    const grp = await tx.groupOrder.create({
      data: {
        id: groupId,
        organizerId: auth.userId,
        title: input.title,
        invitationTokenHash,
        restaurantId: restaurantDbId,
        status: 'OPEN',
        maxParticipants: input.maxParticipants,
        expiresAt,
        participants: {
          create: {
            userId: auth.userId,
            displayName: auth.profile.name,
            diet: auth.profile.diet,
            allergens: auth.profile.allergens,
            role: 'ORGANIZER',
          },
        },
        events: {
          create: {
            actorId: auth.userId,
            eventType: 'CREATED',
            metadata: { title: input.title, maxParticipants: input.maxParticipants },
          },
        },
      },
      include: GROUP_INCLUDE,
    });
    return grp;
  });

  await recordAuditEvent({
    userId: auth.userId,
    action: 'GROUP_ORDER_CREATED',
    resourceId: created.id,
    outcome: 'ALLOWED',
  });

  const view = formatGroupOrderView(created);
  groupOrderEvents.emitGroupUpdate(created.id, redactGroupOrderViewForBroadcast(view));

  return {
    group: view,
    invitationToken,
    invitationUrlPath: `/group/${encodeURIComponent(invitationToken)}`,
  };
}

export async function getGroupOrderByInvitation(
  invitationToken: string,
  now: Date = new Date(),
): Promise<{
  id: string;
  title: string;
  status: GroupOrderStatus;
  restaurantId: string | null;
  restaurantName: string | null;
  participantCount: number;
  maxParticipants: number;
  expiresAt: string;
}> {
  const tokenHash = hashToken(invitationToken.trim());
  const grp = await prisma.groupOrder.findUnique({
    where: { invitationTokenHash: tokenHash },
    include: { restaurant: true, participants: { select: { id: true } } },
  });

  if (!grp) {
    throw new AppError('GROUP_INVITE_INVALID', 404, 'Group invitation link is invalid.');
  }
  if (grp.revokedAt !== null || grp.status === 'CANCELLED') {
    throw new AppError('GROUP_INVITE_REVOKED', 403, 'Group order invitation was revoked.');
  }
  if (grp.expiresAt.getTime() <= now.getTime()) {
    throw new AppError('GROUP_INVITE_EXPIRED', 410, 'Group order invitation link has expired.');
  }

  return {
    id: grp.id,
    title: grp.title,
    status: grp.status as GroupOrderStatus,
    restaurantId: grp.restaurant?.originalId ?? null,
    restaurantName: grp.restaurant?.name ?? null,
    participantCount: grp.participants.length,
    maxParticipants: grp.maxParticipants,
    expiresAt: grp.expiresAt.toISOString(),
  };
}

export async function joinGroupOrder(
  input: JoinGroupOrderInput,
  maybeAuth?: AuthContext | null,
  now: Date = new Date(),
): Promise<{
  group: GroupOrderView;
  participant: GroupOrderView['participants'][number];
  participantToken: string | null;
}> {
  const tokenHash = hashToken(input.invitationToken.trim());

  const joined = await prisma.$transaction(async (tx) => {
    const locked = await tx.groupOrder.findUnique({
      where: { invitationTokenHash: tokenHash },
    });
    if (!locked) {
      throw new AppError('GROUP_INVITE_INVALID', 404, 'Group invitation link is invalid.');
    }

    await tx.$queryRaw`SELECT id FROM group_orders WHERE id = ${locked.id} FOR UPDATE`;
    const group = await tx.groupOrder.findUniqueOrThrow({
      where: { id: locked.id },
      include: { participants: true },
    });

    if (group.revokedAt !== null || group.status === 'CANCELLED') {
      throw new AppError('GROUP_INVITE_REVOKED', 403, 'Group order invitation has been revoked.');
    }
    if (group.expiresAt.getTime() <= now.getTime()) {
      throw new AppError('GROUP_INVITE_EXPIRED', 410, 'Group order invitation has expired.');
    }
    if (group.status !== 'OPEN') {
      throw new AppError(
        'GROUP_ORDER_LOCKED',
        409,
        `Group order is ${group.status} and is no longer accepting new participants.`,
      );
    }

    if (maybeAuth) {
      const existing = group.participants.find((p) => p.userId === maybeAuth.userId);
      if (existing) {
        const refreshed = await tx.groupOrder.findUniqueOrThrow({
          where: { id: group.id },
          include: GROUP_INCLUDE,
        });
        return {
          group: refreshed,
          participantId: existing.id,
          participantToken: null,
        };
      }
    }

    if (group.participants.length >= group.maxParticipants) {
      throw new AppError(
        'GROUP_FULL',
        409,
        `Group order reached its limit of ${group.maxParticipants} participants.`,
      );
    }

    const guestToken = maybeAuth ? null : generateOpaqueToken('grp_gst');
    const guestHash = guestToken ? hashToken(guestToken) : null;
    const effectiveDiet = maybeAuth ? maybeAuth.profile.diet : input.diet;
    const effectiveAllergens = maybeAuth
      ? maybeAuth.profile.allergens
      : normalizeAllergenList(input.allergens);

    const participant = await tx.groupParticipant.create({
      data: {
        groupOrderId: group.id,
        userId: maybeAuth?.userId ?? null,
        guestSessionTokenHash: guestHash,
        displayName: input.displayName,
        diet: effectiveDiet,
        allergens: effectiveAllergens,
        role: 'PARTICIPANT',
      },
    });

    await tx.groupOrder.update({
      where: { id: group.id },
      data: { version: { increment: 1 } },
    });

    await tx.groupOrderEvent.create({
      data: {
        groupOrderId: group.id,
        actorId: participant.id,
        eventType: 'JOINED',
        metadata: { displayName: participant.displayName, diet: effectiveDiet },
      },
    });

    const full = await tx.groupOrder.findUniqueOrThrow({
      where: { id: group.id },
      include: GROUP_INCLUDE,
    });
    return {
      group: full,
      participantId: participant.id,
      participantToken: guestToken,
    };
  });

  const view = formatGroupOrderView(joined.group, {
    participantId: joined.participantId,
    isOrganizer: false,
  });
  const participant = view.participants.find((p) => p.id === joined.participantId)!;
  groupOrderEvents.emitGroupUpdate(view.id, redactGroupOrderViewForBroadcast(view));

  return {
    group: view,
    participant,
    participantToken: joined.participantToken,
  };
}

export async function getGroupOrderViewForActor(
  actor: GroupActor,
  now: Date = new Date(),
): Promise<GroupOrderView> {
  const grp = await prisma.groupOrder.findUnique({
    where: { id: actor.groupOrderId },
    include: GROUP_INCLUDE,
  });
  if (!grp) {
    throw new AppError('GROUP_NOT_FOUND', 404, 'Group order not found.');
  }
  if (grp.expiresAt.getTime() <= now.getTime() && grp.status === 'OPEN') {
    await prisma.groupOrder.update({
      where: { id: grp.id },
      data: { status: 'EXPIRED' },
    });
    grp.status = 'EXPIRED';
  }
  return formatGroupOrderView(grp, {
    participantId: actor.participantId,
    isOrganizer: actor.role === 'ORGANIZER',
  });
}

export async function addGroupCartItem(
  actor: GroupActor,
  input: GroupAddItemInput,
  now: Date = new Date(),
): Promise<GroupOrderView> {
  const dish = await prisma.dish.findUnique({
    where: { originalId: input.dishId },
    include: { restaurant: true },
  });
  if (!dish) {
    throw new AppError('DISH_NOT_FOUND', 404, `Dish "${input.dishId}" was not found.`);
  }

  const availability = checkRestaurantAvailability(
    dish.restaurant.isOpen,
    dish.restaurant.openingHours,
    now,
  );
  if (!availability.available) {
    throw new AppError('RESTAURANT_CLOSED', 409, availability.reason);
  }

  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM group_orders WHERE id = ${actor.groupOrderId} FOR UPDATE`;
    const group = await tx.groupOrder.findUniqueOrThrow({
      where: { id: actor.groupOrderId },
      include: {
        organizer: { include: { profile: true } },
        participants: true,
        items: true,
      },
    });

    if (group.revokedAt !== null || group.status === 'CANCELLED') {
      throw new AppError('GROUP_REVOKED', 403, 'Group order was revoked.');
    }
    if (group.expiresAt.getTime() <= now.getTime()) {
      throw new AppError('GROUP_EXPIRED', 410, 'Group order has expired.');
    }
    if (group.status !== 'OPEN') {
      throw new AppError(
        'GROUP_ORDER_LOCKED',
        409,
        `Group cart is currently ${group.status}. Organizer must reopen it to edit items.`,
      );
    }

    const organizerCity = group.organizer.profile?.city;
    if (
      organizerCity &&
      dish.restaurant.city.toLowerCase() !== organizerCity.toLowerCase()
    ) {
      throw new AppError(
        'CITY_MISMATCH',
        409,
        `Dish restaurant "${dish.restaurant.name}" is in ${dish.restaurant.city}, outside group city (${organizerCity}).`,
      );
    }

    if (input.idempotencyKey) {
      const dup = await tx.groupCartItem.findUnique({
        where: {
          groupOrderId_participantId_idempotencyKey: {
            groupOrderId: group.id,
            participantId: actor.participantId,
            idempotencyKey: input.idempotencyKey,
          },
        },
      });
      if (dup) {
        return tx.groupOrder.findUniqueOrThrow({
          where: { id: group.id },
          include: GROUP_INCLUDE,
        });
      }
    }

    if (group.restaurantId && group.restaurantId !== dish.restaurantId) {
      throw new AppError(
        'MIXED_RESTAURANT_GROUP_CART',
        409,
        'All items in a group order must come from the same restaurant.',
      );
    }

    const me = group.participants.find((p) => p.id === actor.participantId);
    if (!me) {
      throw new AppError('PARTICIPANT_NOT_FOUND', 403, 'You are not part of this group.');
    }

    // Validate individual packaged vs shared dish diet/allergen constraints deterministically
    const intendedConsumers = input.isShared
      ? input.sharedWithParticipantIds.length > 0
        ? group.participants.filter((p) =>
            input.sharedWithParticipantIds.includes(p.id),
          )
        : group.participants
      : [me];

    if (input.isShared && intendedConsumers.length === 0) {
      throw new AppError(
        'INVALID_CONSUMERS',
        400,
        'Specified shared consumers do not belong to this group.',
      );
    }

    if (
      input.isShared &&
      input.sharedWithParticipantIds.length > 0 &&
      intendedConsumers.length !== new Set(input.sharedWithParticipantIds).size
    ) {
      throw new AppError(
        'INVALID_CONSUMERS',
        400,
        'One or more specified shared consumers do not belong to this group.',
      );
    }

    for (const consumer of intendedConsumers) {
      const policy = evaluateDishPolicy(
        {
          diet: consumer.diet as DietType,
          allergens: consumer.allergens,
        },
        {
          id: dish.originalId,
          name: dish.name,
          vegType: dish.vegType as VegType,
          jainFriendly: dish.jainFriendly,
          allergens: dish.allergens,
          price: dish.price,
        },
      );
      if (!policy.allowed) {
        const canSeeConsumer =
          actor.role === 'ORGANIZER' || consumer.id === actor.participantId;
        throw new AppError(
          input.isShared ? 'GROUP_SHARED_POLICY_VIOLATION' : 'POLICY_VIOLATION',
          422,
          input.isShared
            ? canSeeConsumer
              ? `Shared dish "${dish.name}" conflicts with ${consumer.displayName}'s profile: ${policy.reasons.join(' ')}`
              : `Shared dish "${dish.name}" conflicts with a group participant's dietary or allergen restriction.`
            : policy.reasons.join(' '),
        );
      }
    }

    const existingItem = await tx.groupCartItem.findUnique({
      where: {
        groupOrderId_participantId_dishId_isShared: {
          groupOrderId: group.id,
          participantId: actor.participantId,
          dishId: dish.id,
          isShared: input.isShared,
        },
      },
    });

    const nextQty = (existingItem?.quantity ?? 0) + input.quantity;
    if (nextQty > 25) {
      throw new AppError('INVALID_QUANTITY', 400, 'Maximum 25 units per line item.');
    }

    if (existingItem) {
      await tx.groupCartItem.update({
        where: { id: existingItem.id },
        data: {
          quantity: nextQty,
          unitPriceSnapshot: dish.price,
          sharedWithParticipantIds: input.sharedWithParticipantIds,
          idempotencyKey: input.idempotencyKey ?? existingItem.idempotencyKey,
        },
      });
    } else {
      await tx.groupCartItem.create({
        data: {
          groupOrderId: group.id,
          participantId: actor.participantId,
          dishId: dish.id,
          quantity: input.quantity,
          unitPriceSnapshot: dish.price,
          isShared: input.isShared,
          sharedWithParticipantIds: input.sharedWithParticipantIds,
          idempotencyKey: input.idempotencyKey,
        },
      });
    }

    if (group.confirmationId) {
      await tx.orderConfirmation.updateMany({
        where: { id: group.confirmationId, consumedAt: null },
        data: { expiresAt: new Date(0) },
      });
    }

    await tx.groupOrder.update({
      where: { id: group.id },
      data: {
        restaurantId: group.restaurantId ?? dish.restaurantId,
        version: { increment: 1 },
        confirmationId: null,
      },
    });

    await tx.groupOrderEvent.create({
      data: {
        groupOrderId: group.id,
        actorId: actor.participantId,
        eventType: 'ITEM_ADDED',
        metadata: {
          dishId: dish.originalId,
          dishName: dish.name,
          quantity: input.quantity,
          isShared: input.isShared,
        },
      },
    });

    return tx.groupOrder.findUniqueOrThrow({
      where: { id: group.id },
      include: GROUP_INCLUDE,
    });
  });

  const view = formatGroupOrderView(result, {
    participantId: actor.participantId,
    isOrganizer: actor.role === 'ORGANIZER',
  });
  groupOrderEvents.emitGroupUpdate(view.id, redactGroupOrderViewForBroadcast(view));
  return view;
}

export async function updateGroupCartItem(
  actor: GroupActor,
  itemId: string,
  input: GroupUpdateItemInput,
  now: Date = new Date(),
): Promise<GroupOrderView> {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM group_orders WHERE id = ${actor.groupOrderId} FOR UPDATE`;
    const group = await tx.groupOrder.findUniqueOrThrow({
      where: { id: actor.groupOrderId },
      include: { participants: true },
    });

    if (group.revokedAt !== null || group.status === 'CANCELLED') {
      throw new AppError('GROUP_REVOKED', 403, 'Group order was revoked.');
    }
    if (group.expiresAt.getTime() <= now.getTime()) {
      throw new AppError('GROUP_EXPIRED', 410, 'Group order has expired.');
    }
    if (group.status !== 'OPEN') {
      throw new AppError('GROUP_ORDER_LOCKED', 409, `Group order is ${group.status}.`);
    }

    const item = await tx.groupCartItem.findFirst({
      where: { id: itemId, groupOrderId: group.id },
      include: { dish: true, participant: true },
    });
    if (!item) {
      throw new AppError('ITEM_NOT_FOUND', 404, 'Group cart item not found.');
    }

    if (item.participantId !== actor.participantId && actor.role !== 'ORGANIZER') {
      throw new AppError(
        'FORBIDDEN',
        403,
        'Participants can only modify or remove their own items.',
      );
    }

    if (input.quantity === 0) {
      await tx.groupCartItem.delete({ where: { id: item.id } });
    } else {
      const nextShared = input.isShared ?? item.isShared;
      const nextSharedIds = input.sharedWithParticipantIds ?? item.sharedWithParticipantIds;
      const consumers = nextShared
        ? nextSharedIds.length > 0
          ? group.participants.filter((p) => nextSharedIds.includes(p.id))
          : group.participants
        : [item.participant];

      if (
        nextShared &&
        nextSharedIds.length > 0 &&
        consumers.length !== new Set(nextSharedIds).size
      ) {
        throw new AppError(
          'INVALID_CONSUMERS',
          400,
          'One or more specified consumers do not belong to this group.',
        );
      }

      for (const consumer of consumers) {
        const policy = evaluateDishPolicy(
          { diet: consumer.diet as DietType, allergens: consumer.allergens },
          {
            id: item.dish.originalId,
            name: item.dish.name,
            vegType: item.dish.vegType as VegType,
            jainFriendly: item.dish.jainFriendly,
            allergens: item.dish.allergens,
            price: item.dish.price,
          },
        );
        if (!policy.allowed) {
          const canSeeConsumer =
            actor.role === 'ORGANIZER' || consumer.id === actor.participantId;
          throw new AppError(
            nextShared ? 'GROUP_SHARED_POLICY_VIOLATION' : 'POLICY_VIOLATION',
            422,
            canSeeConsumer
              ? `${item.dish.name} conflicts with ${consumer.displayName}'s profile: ${policy.reasons.join(' ')}`
              : `${item.dish.name} conflicts with a selected group participant's dietary or allergen restriction.`,
          );
        }
      }

      await tx.groupCartItem.update({
        where: { id: item.id },
        data: {
          quantity: input.quantity,
          isShared: nextShared,
          sharedWithParticipantIds: nextSharedIds,
          unitPriceSnapshot: item.dish.price,
        },
      });
    }

    const remainingCount = await tx.groupCartItem.count({
      where: { groupOrderId: group.id },
    });

    await tx.groupOrder.update({
      where: { id: group.id },
      data: {
        restaurantId: remainingCount === 0 ? null : group.restaurantId,
        version: { increment: 1 },
        confirmationId: null,
      },
    });

    await tx.groupOrderEvent.create({
      data: {
        groupOrderId: group.id,
        actorId: actor.participantId,
        eventType: input.quantity === 0 ? 'ITEM_REMOVED' : 'ITEM_UPDATED',
        metadata: { itemId: item.id, quantity: input.quantity },
      },
    });

    return tx.groupOrder.findUniqueOrThrow({
      where: { id: group.id },
      include: GROUP_INCLUDE,
    });
  });

  const view = formatGroupOrderView(result, {
    participantId: actor.participantId,
    isOrganizer: actor.role === 'ORGANIZER',
  });
  groupOrderEvents.emitGroupUpdate(view.id, redactGroupOrderViewForBroadcast(view));
  return view;
}

export async function moderateGroupParticipant(
  auth: AuthContext,
  groupOrderId: string,
  input: GroupModerateParticipantInput,
): Promise<GroupOrderView> {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM group_orders WHERE id = ${groupOrderId} FOR UPDATE`;
    const group = await tx.groupOrder.findUniqueOrThrow({
      where: { id: groupOrderId },
      include: { participants: true },
    });

    if (group.organizerId !== auth.userId) {
      throw new AppError('FORBIDDEN', 403, 'Only the organizer can moderate participants.');
    }

    const target = group.participants.find((p) => p.id === input.participantId);
    if (!target) {
      throw new AppError('PARTICIPANT_NOT_FOUND', 404, 'Participant not found.');
    }
    if (target.role === 'ORGANIZER') {
      throw new AppError('FORBIDDEN', 400, 'Organizer cannot remove themselves.');
    }

    await tx.groupCartItem.deleteMany({
      where: { groupOrderId: group.id, participantId: target.id },
    });
    if (input.action === 'REMOVE_PARTICIPANT') {
      await tx.groupParticipant.delete({ where: { id: target.id } });
    }

    const remainingCount = await tx.groupCartItem.count({
      where: { groupOrderId: group.id },
    });

    await tx.groupOrder.update({
      where: { id: group.id },
      data: {
        restaurantId: remainingCount === 0 ? null : group.restaurantId,
        version: { increment: 1 },
        confirmationId: null,
      },
    });

    await tx.groupOrderEvent.create({
      data: {
        groupOrderId: group.id,
        actorId: auth.userId,
        eventType: input.action,
        metadata: { targetParticipantId: target.id, displayName: target.displayName },
      },
    });

    return tx.groupOrder.findUniqueOrThrow({
      where: { id: group.id },
      include: GROUP_INCLUDE,
    });
  });

  const view = formatGroupOrderView(result);
  groupOrderEvents.emitGroupUpdate(view.id, redactGroupOrderViewForBroadcast(view));
  return view;
}

export async function setGroupOrderLockState(
  auth: AuthContext,
  groupOrderId: string,
  lock: boolean,
): Promise<GroupOrderView> {
  const updated = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM group_orders WHERE id = ${groupOrderId} FOR UPDATE`;
    const group = await tx.groupOrder.findUnique({ where: { id: groupOrderId } });
    if (!group) {
      throw new AppError('GROUP_NOT_FOUND', 404, 'Group order not found.');
    }
    if (group.organizerId !== auth.userId) {
      throw new AppError('FORBIDDEN', 403, 'Only the organizer can lock or reopen the group cart.');
    }
    if (group.status === 'PLACED' || group.status === 'CANCELLED') {
      throw new AppError('GROUP_TERMINAL', 409, `Cannot change lock on ${group.status} group.`);
    }

    const nextStatus = lock ? 'LOCKED' : 'OPEN';
    await tx.groupOrder.update({
      where: { id: group.id },
      data: {
        status: nextStatus,
        version: { increment: 1 },
        confirmationId: lock ? group.confirmationId : null,
      },
    });
    await tx.groupOrderEvent.create({
      data: {
        groupOrderId: group.id,
        actorId: auth.userId,
        eventType: lock ? 'LOCKED' : 'REOPENED',
      },
    });

    return tx.groupOrder.findUniqueOrThrow({
      where: { id: group.id },
      include: GROUP_INCLUDE,
    });
  });

  const view = formatGroupOrderView(updated);
  groupOrderEvents.emitGroupUpdate(view.id, redactGroupOrderViewForBroadcast(view));
  return view;
}

export async function revokeGroupOrder(
  auth: AuthContext,
  groupOrderId: string,
  now: Date = new Date(),
): Promise<GroupOrderView> {
  const updated = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM group_orders WHERE id = ${groupOrderId} FOR UPDATE`;
    const group = await tx.groupOrder.findUnique({ where: { id: groupOrderId } });
    if (!group) {
      throw new AppError('GROUP_NOT_FOUND', 404, 'Group order not found.');
    }
    if (group.organizerId !== auth.userId) {
      throw new AppError('FORBIDDEN', 403, 'Only the organizer can revoke the group order.');
    }

    if (group.confirmationId) {
      await tx.orderConfirmation.updateMany({
        where: { id: group.confirmationId, consumedAt: null },
        data: { expiresAt: new Date(0) },
      });
    }

    await tx.groupOrder.update({
      where: { id: group.id },
      data: {
        status: 'CANCELLED',
        revokedAt: now,
        confirmationId: null,
        version: { increment: 1 },
      },
    });

    await tx.groupOrderEvent.create({
      data: {
        groupOrderId: group.id,
        actorId: auth.userId,
        eventType: 'REVOKED',
      },
    });

    return tx.groupOrder.findUniqueOrThrow({
      where: { id: group.id },
      include: GROUP_INCLUDE,
    });
  });

  const view = formatGroupOrderView(updated);
  groupOrderEvents.emitGroupUpdate(view.id, redactGroupOrderViewForBroadcast(view));
  return view;
}

/**
 * Organizer-only checkout preview: locks group cart, validates every participant's
 * individual vs shared dietary/allergen compliance, aggregates into a dedicated
 * GROUP_CHECKOUT cart, and issues an expiring single-use OrderConfirmation
 * enforcing the ₹2,000 high-value 2-stage gate on aggregate total.
 */
export async function previewGroupOrder(
  organizerAuth: AuthContext,
  groupOrderId: string,
  now: Date = new Date(),
): Promise<{ group: GroupOrderView; preview: PreviewOrderOutput }> {
  const deliveryCfg = getDeliveryModelConfig();
  const ttlSec = Number(
    process.env.CONFIRMATION_TTL_SECONDS ?? DEFAULT_CONFIRMATION_TTL_SECONDS,
  );
  const safeTtlMs =
    (Number.isFinite(ttlSec) && ttlSec > 0 ? ttlSec : DEFAULT_CONFIRMATION_TTL_SECONDS) *
    1000;

  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM group_orders WHERE id = ${groupOrderId} FOR UPDATE`;
    const group = await tx.groupOrder.findUnique({
      where: { id: groupOrderId },
      include: GROUP_INCLUDE,
    });

    if (!group) {
      throw new AppError('GROUP_NOT_FOUND', 404, 'Group order not found.');
    }
    if (group.organizerId !== organizerAuth.userId) {
      throw new AppError(
        'FORBIDDEN',
        403,
        'Only the authenticated group organizer can preview and checkout the group order.',
      );
    }
    if (group.revokedAt !== null || group.status === 'CANCELLED') {
      throw new AppError('GROUP_REVOKED', 403, 'Group order was revoked.');
    }
    if (group.expiresAt.getTime() <= now.getTime()) {
      throw new AppError('GROUP_EXPIRED', 410, 'Group order expired.');
    }
    if (group.status === 'PLACED') {
      throw new AppError('GROUP_ALREADY_PLACED', 409, 'Group order was already placed.');
    }
    if (group.items.length === 0 || !group.restaurant) {
      throw new AppError('EMPTY_CART', 400, 'Group cart is empty.');
    }

    const avail = checkRestaurantAvailability(
      group.restaurant.isOpen,
      group.restaurant.openingHours,
      now,
    );
    if (!avail.available) {
      throw new AppError('RESTAURANT_CLOSED', 409, avail.reason);
    }

    const viewBefore = formatGroupOrderView(group);
    if (viewBefore.dietaryWarnings.length > 0) {
      throw new AppError(
        'GROUP_POLICY_CONFLICT',
        422,
        `Resolve group dietary conflicts before checkout: ${viewBefore.dietaryWarnings.join('; ')}`,
      );
    }

    // Aggregate quantities per dishId for authoritative OrderItem checkout
    const aggregatedMap = new Map<
      string,
      {
        dishDbId: string;
        dishOriginalId: string;
        dishName: string;
        vegType: VegType;
        jainFriendly: boolean;
        spiceLevel: number;
        allergens: string[];
        unitPrice: number;
        prepMinutes: number;
        quantity: number;
      }
    >();

    let maxPrep = 0;
    for (const item of group.items) {
      maxPrep = Math.max(maxPrep, item.dish.prepMinutes);
      const prev = aggregatedMap.get(item.dishId);
      if (prev) {
        prev.quantity += item.quantity;
      } else {
        aggregatedMap.set(item.dishId, {
          dishDbId: item.dishId,
          dishOriginalId: item.dish.originalId,
          dishName: item.dish.name,
          vegType: item.dish.vegType as VegType,
          jainFriendly: item.dish.jainFriendly,
          spiceLevel: item.dish.spiceLevel,
          allergens: item.dish.allergens,
          unitPrice: item.dish.price,
          prepMinutes: item.dish.prepMinutes,
          quantity: item.quantity,
        });
      }
    }

    const aggregated = [...aggregatedMap.values()].sort((a, b) =>
      a.dishOriginalId.localeCompare(b.dishOriginalId),
    );
    const subtotal = aggregated.reduce((s, d) => s + d.unitPrice * d.quantity, 0);
    const eta = calculateEtaMinutes({
      prepMinutes: maxPrep,
      restaurantLat: group.restaurant.latitude,
      restaurantLng: group.restaurant.longitude,
      deliveryLat: organizerAuth.profile.latitude,
      deliveryLng: organizerAuth.profile.longitude,
      speedKmh: deliveryCfg.speedKmh,
      dispatchOverheadMinutes: deliveryCfg.dispatchOverheadMinutes,
    });

    // Sync into dedicated GROUP_CHECKOUT Cart owned by organizer (never touches personal ACTIVE cart)
    let cartId = group.cartId;
    let nextCartVersion = 1;
    if (cartId) {
      await tx.cartItem.deleteMany({ where: { cartId } });
      const updatedCart = await tx.cart.update({
        where: { id: cartId },
        data: {
          restaurantId: group.restaurant.id,
          status: 'GROUP_CHECKOUT',
          version: { increment: 1 },
        },
      });
      nextCartVersion = updatedCart.version;
    } else {
      const createdCart = await tx.cart.create({
        data: {
          userId: organizerAuth.userId,
          restaurantId: group.restaurant.id,
          status: 'GROUP_CHECKOUT',
          version: 1,
        },
      });
      cartId = createdCart.id;
    }

    await tx.cartItem.createMany({
      data: aggregated.map((d) => ({
        cartId: cartId!,
        dishId: d.dishDbId,
        quantity: d.quantity,
        unitPrice: d.unitPrice,
      })),
    });

    const previewItems: PreviewOrderOutput['items'] = aggregated.map((d) => ({
      dishId: d.dishOriginalId,
      dishName: d.dishName,
      restaurantId: group.restaurant!.originalId,
      restaurantName: group.restaurant!.name,
      vegType: d.vegType,
      jainFriendly: d.jainFriendly,
      spiceLevel: d.spiceLevel,
      allergens: d.allergens,
      unitPrice: d.unitPrice,
      quantity: d.quantity,
      lineTotal: d.unitPrice * d.quantity,
      prepMinutes: d.prepMinutes,
    }));

    const cartHash = computeCartHash({
      userId: organizerAuth.userId,
      cartId: cartId!,
      cartVersion: nextCartVersion,
      restaurantId: group.restaurant.originalId,
      subtotal,
      deliveryCity: organizerAuth.profile.city,
      deliveryAddress: organizerAuth.profile.address,
      deliveryLat: organizerAuth.profile.latitude,
      deliveryLng: organizerAuth.profile.longitude,
      items: aggregated.map((d) => ({
        dishId: d.dishOriginalId,
        quantity: d.quantity,
        unitPrice: d.unitPrice,
      })),
    });

    const requiresHighValueApproval = subtotal > HIGH_VALUE_THRESHOLD_INR;
    const confirmationId = generateConfirmationId();
    const expiresAt = new Date(now.getTime() + safeTtlMs);

    await tx.orderConfirmation.create({
      data: {
        id: confirmationId,
        userId: organizerAuth.userId,
        cartId: cartId!,
        cartVersion: nextCartVersion,
        cartHash,
        subtotal,
        estimatedEtaMinutes: eta.totalEtaMinutes,
        approvalLevel: requiresHighValueApproval ? 'HIGH_VALUE_REQUIRED' : 'STANDARD',
        expiresAt,
        orderSnapshot: {
          restaurantId: group.restaurant.originalId,
          restaurantName: group.restaurant.name,
          items: previewItems,
          subtotal,
          estimatedEtaMinutes: eta.totalEtaMinutes,
          deliveryCity: organizerAuth.profile.city,
          deliveryAddress: organizerAuth.profile.address,
          groupOrderId: group.id,
        },
      },
    });

    await tx.groupOrder.update({
      where: { id: group.id },
      data: {
        cartId: cartId!,
        confirmationId,
        status: 'CHECKOUT_READY',
        version: { increment: 1 },
      },
    });

    await tx.groupOrderEvent.create({
      data: {
        groupOrderId: group.id,
        actorId: organizerAuth.userId,
        eventType: 'PREVIEWED',
        metadata: {
          subtotal,
          requiresHighValueApproval,
          participantCount: group.participants.length,
        },
      },
    });

    const finalGroup = await tx.groupOrder.findUniqueOrThrow({
      where: { id: group.id },
      include: GROUP_INCLUDE,
    });

    const preview: PreviewOrderOutput = {
      confirmationId,
      cartId: cartId!,
      cartVersion: nextCartVersion,
      restaurantId: group.restaurant.originalId,
      restaurantName: group.restaurant.name,
      items: previewItems,
      subtotal,
      estimatedEtaMinutes: eta.totalEtaMinutes,
      deliveryCity: organizerAuth.profile.city,
      deliveryAddress: organizerAuth.profile.address,
      deliveryCoordinates: {
        lat: organizerAuth.profile.latitude,
        lng: organizerAuth.profile.longitude,
        isCityCentreFallback: organizerAuth.profile.isCityCentreFallback,
        coordinateSource: organizerAuth.profile.coordinateSource,
        etaAccuracy: organizerAuth.profile.etaAccuracy,
      },
      requiresHighValueApproval,
      highValueThresholdInr: HIGH_VALUE_THRESHOLD_INR,
      highValueApproved: false,
      expiresAt: expiresAt.toISOString(),
      message: requiresHighValueApproval
        ? `Group order subtotal ₹${subtotal} exceeds ₹${HIGH_VALUE_THRESHOLD_INR}. Explicit secondary organizer approval is required before placing.`
        : 'Group order preview ready. Organizer confirmation required to place.',
      allergenNotice: ALLERGEN_LIMITATION_NOTICE,
    };

    return { group: formatGroupOrderView(finalGroup), preview };
  });

  groupOrderEvents.emitGroupUpdate(
    outcome.group.id,
    redactGroupOrderViewForBroadcast(outcome.group),
  );
  return outcome;
}
