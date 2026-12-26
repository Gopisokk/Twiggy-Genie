import {
  addGroupCartItem,
  createGroupOrder,
  getGroupOrderByInvitation,
  getGroupOrderViewForActor,
  groupOrderEvents,
  joinGroupOrder,
  moderateGroupParticipant,
  previewGroupOrder,
  resolveGroupActor,
  revokeGroupOrder,
  setGroupOrderLockState,
  updateGroupCartItem,
  type GroupActor,
} from '@twiggy/commerce';
import { prisma } from '@twiggy/database';
import { evaluateDishPolicy } from '@twiggy/security';
import {
  CreateGroupOrderInputSchema,
  GroupAddItemInputSchema,
  GroupModerateParticipantSchema,
  GroupUpdateItemInputSchema,
  JoinGroupOrderInputSchema,
  checkRestaurantAvailability,
  type DietType,
  type VegType,
} from '@twiggy/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { optionalAuth, requireAuth } from '../middleware/auth.js';
import { buildSseHeaders, validateOriginHeader } from '../security/origins.js';

async function authenticateGroupActor(
  request: FastifyRequest,
  groupOrderId: string,
): Promise<GroupActor> {
  const auth = await optionalAuth(request);
  const rawToken = request.headers['x-group-participant-token'];
  const participantToken =
    typeof rawToken === 'string' ? rawToken : undefined;
  return resolveGroupActor({
    groupOrderId,
    auth,
    participantToken,
  });
}

export async function registerGroupOrderRoutes(app: FastifyInstance): Promise<void> {
  // Create shareable group order (organizer only)
  app.post('/api/group-orders', async (request, reply) => {
    const auth = await requireAuth(request);
    const input = CreateGroupOrderInputSchema.parse(request.body ?? {});
    const created = await createGroupOrder(auth, input);
    return reply.status(201).send(created);
  });

  // List authenticated user's organized or joined group orders
  app.get('/api/group-orders', async (request) => {
    const auth = await requireAuth(request);
    const groups = await prisma.groupOrder.findMany({
      where: {
        OR: [
          { organizerId: auth.userId },
          { participants: { some: { userId: auth.userId } } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
      include: {
        restaurant: true,
        participants: { select: { id: true, displayName: true, role: true } },
        _count: { select: { items: true } },
      },
    });
    return {
      groupOrders: groups.map((g) => ({
        id: g.id,
        title: g.title,
        status: g.status,
        restaurantId: g.restaurant?.originalId ?? null,
        restaurantName: g.restaurant?.name ?? null,
        participantCount: g.participants.length,
        itemCount: g._count.items,
        isOrganizer: g.organizerId === auth.userId,
        placedOrderId: g.placedOrderId,
        expiresAt: g.expiresAt.toISOString(),
        createdAt: g.createdAt.toISOString(),
      })),
    };
  });

  // Resolve public metadata of an invite link before joining (no private participant data leaked)
  app.get('/api/group-orders/invite/:token', async (request) => {
    const params = z.object({ token: z.string().min(8) }).parse(request.params);
    return getGroupOrderByInvitation(params.token);
  });

  // Join a group order via invite token (logged-in user OR guest with custom diet/allergens)
  app.post('/api/group-orders/join', async (request) => {
    const auth = await optionalAuth(request);
    const input = JoinGroupOrderInputSchema.parse(request.body ?? {});
    return joinGroupOrder(input, auth);
  });

  // Fetch full group cart view for participant or organizer
  app.get('/api/group-orders/:id', async (request) => {
    const params = z.object({ id: z.string().min(4) }).parse(request.params);
    const actor = await authenticateGroupActor(request, params.id);
    const group = await getGroupOrderViewForActor(actor);
    return { group, actor };
  });

  // Group-scoped menu browser (supports guest link participants filtered against their own diet/allergens)
  app.get('/api/group-orders/:id/catalog', async (request) => {
    const params = z.object({ id: z.string().min(4) }).parse(request.params);
    const actor = await authenticateGroupActor(request, params.id);

    const grp = await prisma.groupOrder.findUniqueOrThrow({
      where: { id: actor.groupOrderId },
      include: {
        organizer: { include: { profile: true } },
        participants: true,
        restaurant: { include: { dishes: true } },
      },
    });

    const participant = grp.participants.find((p) => p.id === actor.participantId)!;
    const city = grp.organizer.profile?.city ?? 'Bengaluru';
    const now = new Date();

    const restaurants = grp.restaurant
      ? [grp.restaurant]
      : await prisma.restaurant.findMany({
          where: { city: { equals: city, mode: 'insensitive' }, isOpen: true },
          include: { dishes: true },
          orderBy: { rating: 'desc' },
          take: 18,
        });

    const formatted = restaurants
      .filter((r) => checkRestaurantAvailability(r.isOpen, r.openingHours, now).available)
      .map((r) => ({
        id: r.originalId,
        name: r.name,
        cuisine: r.cuisine,
        rating: r.rating,
        dishes: r.dishes.map((d) => {
          const check = evaluateDishPolicy(
            { diet: participant.diet as DietType, allergens: participant.allergens },
            {
              id: d.originalId,
              name: d.name,
              vegType: d.vegType as VegType,
              jainFriendly: d.jainFriendly,
              allergens: d.allergens,
              price: d.price,
            },
          );
          return {
            id: d.originalId,
            name: d.name,
            vegType: d.vegType,
            jainFriendly: d.jainFriendly,
            spiceLevel: d.spiceLevel,
            allergens: d.allergens,
            price: d.price,
            policyCompatible: check.allowed,
            policyBlockReason: check.reasons.join(' ') || null,
          };
        }),
      }));

    return { city, restaurants: formatted };
  });

  // Real-time SSE updates for shared group cart
  app.get('/api/group-orders/:id/stream', async (request, reply) => {
    const params = z.object({ id: z.string().min(4) }).parse(request.params);
    const actor = await authenticateGroupActor(request, params.id);
    const initial = await getGroupOrderViewForActor(actor);

    const originCheck = validateOriginHeader(request.headers.origin);
    if (!originCheck.allowed) {
      return reply.status(403).send({
        error: 'ORIGIN_FORBIDDEN',
        message: 'Untrusted Origin header for group order SSE stream.',
      });
    }

    reply.raw.writeHead(200, buildSseHeaders(request.headers.origin));
    reply.hijack();

    let seq = initial.latestEventSeq;
    const writeEvent = (event: string, data: unknown) => {
      if (!reply.raw.writableEnded) {
        seq += 1;
        reply.raw.write(
          `id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
        );
      }
    };

    writeEvent('snapshot', { group: initial });

    const onGroupUpdate = () => {
      void getGroupOrderViewForActor(actor)
        .then((scopedView) => writeEvent('group_update', { group: scopedView }))
        .catch(() => {});
    };
    groupOrderEvents.on(`group:${actor.groupOrderId}`, onGroupUpdate);

    const heartbeat = setInterval(() => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(': keepalive\n\n');
      }
    }, 15000);

    request.raw.on('close', () => {
      clearInterval(heartbeat);
      groupOrderEvents.off(`group:${actor.groupOrderId}`, onGroupUpdate);
    });
  });

  app.post('/api/group-orders/:id/items', async (request) => {
    const params = z.object({ id: z.string().min(4) }).parse(request.params);
    const actor = await authenticateGroupActor(request, params.id);
    const body = GroupAddItemInputSchema.parse(request.body ?? {});
    const group = await addGroupCartItem(actor, body);
    return { group };
  });

  app.patch('/api/group-orders/:id/items/:itemId', async (request) => {
    const params = z
      .object({ id: z.string().min(4), itemId: z.string().min(1) })
      .parse(request.params);
    const actor = await authenticateGroupActor(request, params.id);
    const body = GroupUpdateItemInputSchema.parse(request.body ?? {});
    const group = await updateGroupCartItem(actor, params.itemId, body);
    return { group };
  });

  app.delete('/api/group-orders/:id/items/:itemId', async (request) => {
    const params = z
      .object({ id: z.string().min(4), itemId: z.string().min(1) })
      .parse(request.params);
    const actor = await authenticateGroupActor(request, params.id);
    const group = await updateGroupCartItem(actor, params.itemId, { quantity: 0 });
    return { group };
  });

  app.post('/api/group-orders/:id/lock', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(4) }).parse(request.params);
    const group = await setGroupOrderLockState(auth, params.id, true);
    return { group };
  });

  app.post('/api/group-orders/:id/reopen', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(4) }).parse(request.params);
    const group = await setGroupOrderLockState(auth, params.id, false);
    return { group };
  });

  app.post('/api/group-orders/:id/moderate', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(4) }).parse(request.params);
    const body = GroupModerateParticipantSchema.parse(request.body ?? {});
    const group = await moderateGroupParticipant(auth, params.id, body);
    return { group };
  });

  app.post('/api/group-orders/:id/revoke', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(4) }).parse(request.params);
    const group = await revokeGroupOrder(auth, params.id);
    return { group };
  });

  app.post('/api/group-orders/:id/preview', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(4) }).parse(request.params);
    return previewGroupOrder(auth, params.id);
  });
}
