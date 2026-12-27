import {
  addToCart,
  approveHighValueConfirmation,
  cancelOrder,
  clearCart,
  getLatestPendingConfirmation,
  getMissedOrderEvents,
  getRestaurantMenu,
  orderEvents,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  updateCartItem,
  viewCart,
} from '@twiggy/commerce';
import {
  AddToCartInputSchema,
  CancelOrderInputSchema,
  GetMenuInputSchema,
  PlaceOrderInputSchema,
  PreviewOrderInputSchema,
  SearchRestaurantsInputSchema,
  TERMINAL_ORDER_STATUSES,
  TurnConstraintsSchema,
  UpdateCartItemInputSchema,
  type OrderOutput,
} from '@twiggy/shared';
import { scanForPromptInjection } from '@twiggy/security';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { buildSseHeaders, validateOriginHeader } from '../security/origins.js';

function sanitizeCustomerDescription(description: string): string {
  if (!description) return '';
  return scanForPromptInjection(description).suspicious ? '' : description;
}

const RestaurantQuerySchema = z.object({
  city: z.string().optional(),
  cuisine: z.string().optional(),
  query: z.string().optional(),
  vegOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  jainFriendly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  maxDishPrice: z.coerce.number().int().positive().optional(),
  minRating: z.coerce.number().min(0).max(5).optional(),
  maxEtaMinutes: z.coerce.number().int().positive().optional(),
  excludeAllergens: z
    .string()
    .optional()
    .transform((v) =>
      v
        ? v
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined,
    ),
  minSpiceLevel: z.coerce.number().int().min(0).max(5).optional(),
  maxSpiceLevel: z.coerce.number().int().min(0).max(5).optional(),
  includeClosed: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? false : v === 'true')),
  limit: z.coerce.number().int().min(1).max(30).optional(),
});

export async function registerCommerceRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/restaurants', async (request) => {
    const auth = await requireAuth(request);
    const parsedQuery = RestaurantQuerySchema.parse(request.query);
    const input = SearchRestaurantsInputSchema.parse(parsedQuery);
    const res = await searchRestaurants(auth, input);
    return {
      ...res,
      restaurants: res.restaurants.map((r) => ({
        ...r,
        description: sanitizeCustomerDescription(r.description),
      })),
    };
  });

  app.get('/api/restaurants/:id', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(1) }).parse(request.params);
    const res = await getRestaurantMenu(
      auth,
      GetMenuInputSchema.parse({ restaurantId: params.id }),
    );
    return {
      ...res,
      restaurant: {
        ...res.restaurant,
        description: sanitizeCustomerDescription(res.restaurant.description),
      },
    };
  });

  app.get('/api/restaurants/:id/menu', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(1) }).parse(request.params);
    const q = z
      .object({
        vegOnly: z
          .enum(['true', 'false'])
          .optional()
          .transform((v) => (v === undefined ? undefined : v === 'true')),
        jainFriendly: z
          .enum(['true', 'false'])
          .optional()
          .transform((v) => (v === undefined ? undefined : v === 'true')),
        maxPrice: z.coerce.number().int().positive().optional(),
        minSpiceLevel: z.coerce.number().int().min(0).max(5).optional(),
        maxSpiceLevel: z.coerce.number().int().min(0).max(5).optional(),
        onlyEligibleForUser: z
          .enum(['true', 'false'])
          .optional()
          .transform((v) => (v === undefined ? false : v === 'true')),
      })
      .parse(request.query);

    const res = await getRestaurantMenu(
      auth,
      GetMenuInputSchema.parse({ ...q, restaurantId: params.id }),
    );
    return {
      ...res,
      restaurant: {
        ...res.restaurant,
        description: sanitizeCustomerDescription(res.restaurant.description),
      },
    };
  });

  app.get('/api/cart', async (request) => {
    const auth = await requireAuth(request);
    const [cart, pendingConfirmation] = await Promise.all([
      viewCart(auth),
      getLatestPendingConfirmation(auth),
    ]);
    return { cart, pendingConfirmation };
  });

  app.post('/api/cart/items', async (request) => {
    const auth = await requireAuth(request);
    const body = AddToCartInputSchema.extend({
      replaceRestaurantCart: z.boolean().optional(),
      constraints: TurnConstraintsSchema.optional(),
    }).parse(request.body);
    const cart = await addToCart(
      auth,
      { dishId: body.dishId, quantity: body.quantity },
      new Date(),
      {
        replaceRestaurantCart: body.replaceRestaurantCart,
        constraints: body.constraints,
      },
    );
    return { cart };
  });

  app.patch('/api/cart/items/:dishId', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ dishId: z.string().min(1) }).parse(request.params);
    const body = z
      .object({
        quantity: z.number().int().min(0).max(25),
        constraints: TurnConstraintsSchema.optional(),
      })
      .parse(request.body);
    const cart = await updateCartItem(
      auth,
      UpdateCartItemInputSchema.parse({
        dishId: params.dishId,
        quantity: body.quantity,
      }),
      new Date(),
      { constraints: body.constraints },
    );
    return { cart };
  });

  app.delete('/api/cart/items/:dishId', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ dishId: z.string().min(1) }).parse(request.params);
    const cart = await updateCartItem(auth, { dishId: params.dishId, quantity: 0 });
    return { cart };
  });

  app.delete('/api/cart', async (request) => {
    const auth = await requireAuth(request);
    const cart = await clearCart(auth);
    return { cart };
  });

  app.post('/api/orders/preview', async (request) => {
    const auth = await requireAuth(request);
    const body = PreviewOrderInputSchema.extend({
      constraints: TurnConstraintsSchema.optional(),
    }).parse(request.body ?? {});
    const preview = await previewOrder(
      auth,
      { enforceBudget: body.enforceBudget },
      new Date(),
      { constraints: body.constraints },
    );
    return { preview };
  });

  app.post('/api/confirmations/:id/approve-high-value', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(8) }).parse(request.params);
    const approval = await approveHighValueConfirmation(
      auth,
      params.id,
      'EXPLICIT_USER_BUTTON',
    );
    return { approval };
  });

  app.post('/api/orders', async (request, reply) => {
    const auth = await requireAuth(request);
    const body = PlaceOrderInputSchema.extend({
      constraints: TurnConstraintsSchema.optional(),
    }).parse(request.body);
    const order = await placeOrder(
      auth,
      { confirmationId: body.confirmationId },
      new Date(),
      { constraints: body.constraints },
    );
    return reply.status(201).send({ order });
  });

  app.get('/api/orders', async (request) => {
    const auth = await requireAuth(request);
    return trackOrder(auth, {});
  });

  // SSE Live Order Tracking (G3): authenticated, ownership-verified, sequence-deduped,
  // with Last-Event-ID / sinceSeq missed-event recovery and graceful terminal completion.
  app.get('/api/orders/stream', async (request, reply) => {
    const auth = await requireAuth(request);
    const query = z
      .object({
        orderId: z.string().trim().min(1).optional(),
        sinceSeq: z.coerce.number().int().nonnegative().optional(),
        closeWhenTerminal: z
          .union([z.literal('true'), z.literal('false'), z.boolean()])
          .optional()
          .transform((v) => v === true || v === 'true'),
      })
      .parse(request.query ?? {});

    // Verify order ownership BEFORE establishing subscription when orderId is scoped
    const initial = await trackOrder(
      auth,
      query.orderId ? { orderId: query.orderId } : {},
    );

    const lastEventHeader = request.headers['last-event-id'];
    const parsedHeaderSeq =
      typeof lastEventHeader === 'string' && /^\d+$/.test(lastEventHeader.trim())
        ? Number(lastEventHeader.trim())
        : null;
    const sinceSeq = query.sinceSeq ?? parsedHeaderSeq;

    const latestSeqInOrders = (ordersList: OrderOutput[]) =>
      ordersList.reduce((maxSeq, ord) => {
        const ordMax = ord.history.reduce(
          (m, evt) => Math.max(m, evt.seq ?? 0),
          0,
        );
        return Math.max(maxSeq, ordMax);
      }, 0);

    const originCheck = validateOriginHeader(request.headers.origin);
    if (!originCheck.allowed) {
      return reply.status(403).send({
        error: 'ORIGIN_FORBIDDEN',
        message: 'Untrusted Origin header for order SSE stream.',
      });
    }

    reply.raw.writeHead(200, buildSseHeaders(request.headers.origin));
    reply.hijack();

    const lastSeqByOrder = new Map<string, number>();
    let globalSeq = 0;

    const writeEvent = (event: string, data: unknown, eventId?: number) => {
      if (reply.raw.writableEnded) return;
      const id = eventId ?? ++globalSeq;
      if (id > globalSeq) globalSeq = id;
      reply.raw.write(
        `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
      );
    };

    const recordOrderSnapshotSeq = (ord: OrderOutput) => {
      const seq = ord.history.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
      if (seq > (lastSeqByOrder.get(ord.orderId) ?? 0)) {
        lastSeqByOrder.set(ord.orderId, seq);
      }
      return seq;
    };

    const snapshotSeq = latestSeqInOrders(initial.orders);
    for (const ord of initial.orders) {
      recordOrderSnapshotSeq(ord);
    }
    writeEvent('snapshot', initial, snapshotSeq || undefined);

    // Missed-event recovery if client provided Last-Event-ID or sinceSeq
    if (sinceSeq !== null) {
      const missed = await getMissedOrderEvents(auth, sinceSeq, query.orderId);
      for (const item of missed) {
        const prev = lastSeqByOrder.get(item.order.orderId) ?? 0;
        if (item.seq > prev) {
          lastSeqByOrder.set(item.order.orderId, item.seq);
          writeEvent('order_update', { order: item.order, seq: item.seq }, item.seq);
        }
      }
    }

    const shouldCloseForOrders = (ordersList: OrderOutput[]) => {
      if (query.orderId) {
        const target = ordersList.find((o) => o.orderId === query.orderId);
        return Boolean(target && TERMINAL_ORDER_STATUSES.has(target.status));
      }
      if (query.closeWhenTerminal && ordersList.length > 0) {
        return ordersList.every((o) => TERMINAL_ORDER_STATUSES.has(o.status));
      }
      return false;
    };

    if (shouldCloseForOrders(initial.orders)) {
      writeEvent('complete', {
        reason: 'All tracked orders are in terminal state.',
        orderId: query.orderId ?? null,
      });
      reply.raw.end();
      return;
    }

    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      orderEvents.off(channel, onUpdate);
    };

    const onUpdate = (order: OrderOutput) => {
      if (closed || reply.raw.writableEnded) return;
      if (query.orderId && order.orderId !== query.orderId) return;

      const evtSeq = order.history.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
      const prevSeq = lastSeqByOrder.get(order.orderId) ?? 0;
      if (evtSeq > 0 && evtSeq <= prevSeq) {
        return;
      }
      if (evtSeq > 0) {
        lastSeqByOrder.set(order.orderId, evtSeq);
      }

      writeEvent(
        'order_update',
        { order, seq: evtSeq || undefined },
        evtSeq || undefined,
      );

      if (query.orderId && TERMINAL_ORDER_STATUSES.has(order.status)) {
        writeEvent('complete', {
          reason: `Order ${order.orderId} reached terminal status ${order.status}.`,
          orderId: order.orderId,
          status: order.status,
        });
        cleanup();
        reply.raw.end();
      }
    };

    const channel = `user:${auth.userId}`;
    orderEvents.on(channel, onUpdate);

    heartbeat = setInterval(() => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(': keepalive\n\n');
      }
    }, 15000);

    request.raw.on('close', cleanup);
  });

  app.get('/api/orders/:id', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(1) }).parse(request.params);
    const result = await trackOrder(auth, { orderId: params.id });
    return { order: result.orders[0] };
  });

  app.post('/api/orders/:id/cancel', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(1) }).parse(request.params);
    const body = z
      .object({ reason: z.string().trim().max(240).optional() })
      .parse(request.body ?? {});
    return cancelOrder(
      auth,
      CancelOrderInputSchema.parse({ orderId: params.id, reason: body.reason }),
    );
  });
}
