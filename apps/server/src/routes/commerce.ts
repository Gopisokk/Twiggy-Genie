import {
  addToCart,
  approveHighValueConfirmation,
  cancelOrder,
  clearCart,
  getLatestPendingConfirmation,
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
  UpdateCartItemInputSchema,
  type OrderOutput,
} from '@twiggy/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';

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
    return searchRestaurants(auth, input);
  });

  app.get('/api/restaurants/:id', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(1) }).parse(request.params);
    return getRestaurantMenu(
      auth,
      GetMenuInputSchema.parse({ restaurantId: params.id }),
    );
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

    return getRestaurantMenu(
      auth,
      GetMenuInputSchema.parse({ ...q, restaurantId: params.id }),
    );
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
    }).parse(request.body);
    const cart = await addToCart(
      auth,
      { dishId: body.dishId, quantity: body.quantity },
      new Date(),
      { replaceRestaurantCart: body.replaceRestaurantCart },
    );
    return { cart };
  });

  app.patch('/api/cart/items/:dishId', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ dishId: z.string().min(1) }).parse(request.params);
    const body = z
      .object({ quantity: z.number().int().min(0).max(25) })
      .parse(request.body);
    const cart = await updateCartItem(
      auth,
      UpdateCartItemInputSchema.parse({
        dishId: params.dishId,
        quantity: body.quantity,
      }),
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
    const input = PreviewOrderInputSchema.parse(request.body ?? {});
    const preview = await previewOrder(auth, input);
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
    const input = PlaceOrderInputSchema.parse(request.body);
    const order = await placeOrder(auth, input);
    return reply.status(201).send({ order });
  });

  app.get('/api/orders', async (request) => {
    const auth = await requireAuth(request);
    return trackOrder(auth, {});
  });

  // SSE Live Order Tracking (G3)
  app.get('/api/orders/stream', async (request, reply) => {
    const auth = await requireAuth(request);

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': request.headers.origin ?? '*',
    });
    reply.hijack();

    const writeEvent = (event: string, data: unknown) => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    const initial = await trackOrder(auth, {});
    writeEvent('snapshot', initial);

    const onUpdate = (order: OrderOutput) => {
      writeEvent('order_update', { order });
    };

    const channel = `user:${auth.userId}`;
    orderEvents.on(channel, onUpdate);

    const heartbeat = setInterval(() => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(': keepalive\n\n');
      }
    }, 15000);

    request.raw.on('close', () => {
      clearInterval(heartbeat);
      orderEvents.off(channel, onUpdate);
    });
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
