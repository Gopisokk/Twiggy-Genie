import {
  AppError,
  addToCart,
  cancelOrder,
  clearCart,
  getRestaurantMenu,
  placeOrder,
  previewOrder,
  searchRestaurants,
  toSafeErrorPayload,
  trackOrder,
  updateCartItem,
  viewCart,
  type AuthContext,
} from '@twiggy/commerce';
import { wrapUntrustedCatalogText } from '@twiggy/security';
import {
  AddToCartInputSchema,
  CancelOrderInputSchema,
  GetMenuInputSchema,
  PreviewOrderInputSchema,
  SearchRestaurantsInputSchema,
  TrackOrderInputSchema,
  UpdateCartItemInputSchema,
  ViewCartInputSchema,
} from '@twiggy/shared';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

export interface ToolExecutionTrace {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: 'success' | 'error' | 'blocked';
  durationMs: number;
  summary: string;
  result?: unknown;
  error?: string;
}

export function createGenieTools(params: {
  auth: AuthContext;
  canPlaceOrderThisTurn: boolean;
  onToolTrace?: (trace: ToolExecutionTrace) => void;
}): ToolSet {
  const { auth, canPlaceOrderThisTurn, onToolTrace } = params;

  async function executeLogged<TArgs extends Record<string, unknown>, TResult>(
    toolName: string,
    toolCallId: string,
    args: TArgs,
    fn: () => Promise<TResult>,
    summarize: (res: TResult) => string,
  ): Promise<TResult | { ok: false; errorCode: string; message: string }> {
    const start = Date.now();
    try {
      const result = await fn();
      const trace: ToolExecutionTrace = {
        toolCallId,
        toolName,
        args,
        status: 'success',
        durationMs: Date.now() - start,
        summary: summarize(result),
        result,
      };
      onToolTrace?.(trace);
      return result;
    } catch (err) {
      const safe = toSafeErrorPayload(err);
      const isBlocked =
        safe.code === 'POLICY_VIOLATION' ||
        safe.code === 'RESTAURANT_CLOSED' ||
        safe.code === 'BUDGET_EXCEEDED' ||
        safe.code === 'HIGH_VALUE_APPROVAL_REQUIRED' ||
        safe.code === 'CONFIRMATION_REQUIRED_FROM_USER';

      const trace: ToolExecutionTrace = {
        toolCallId,
        toolName,
        args,
        status: isBlocked ? 'blocked' : 'error',
        durationMs: Date.now() - start,
        summary: `${safe.code}: ${safe.message}`,
        error: safe.message,
      };
      onToolTrace?.(trace);
      return {
        ok: false,
        errorCode: safe.code,
        message: safe.message,
      };
    }
  }

  return {
    search_restaurants: tool({
      description:
        'Search restaurants and eligible dishes by city, cuisine, keyword, veg/jain compatibility, max price, min rating, max ETA, spice level, and excluded allergens.',
      inputSchema: SearchRestaurantsInputSchema,
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'search_restaurants',
          toolCallId,
          args,
          async () => {
            const res = await searchRestaurants(auth, args);
            return {
              ...res,
              restaurants: res.restaurants.map((r) => ({
                ...r,
                description: wrapUntrustedCatalogText(r.id, r.description),
              })),
            };
          },
          (res) =>
            `Found ${res.totalMatches} restaurant(s) in ${res.city}${res.blockedByPolicyCount > 0 ? ` (${res.blockedByPolicyCount} dish matches blocked by policy)` : ''}`,
        ),
    }),

    get_menu: tool({
      description:
        'Retrieve full menu for a restaurant by its original ID (e.g. R001), including prices, diet flags, allergens, spice level, ETA, and user policy compatibility.',
      inputSchema: GetMenuInputSchema,
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'get_menu',
          toolCallId,
          args,
          async () => {
            const res = await getRestaurantMenu(auth, args);
            return {
              ...res,
              restaurant: {
                ...res.restaurant,
                description: wrapUntrustedCatalogText(
                  res.restaurant.id,
                  res.restaurant.description,
                ),
              },
            };
          },
          (res) =>
            `Loaded ${res.dishes.length} dish(es) from ${res.restaurant.name} (${res.restaurant.availableNow ? 'open' : 'closed'})`,
        ),
    }),

    add_to_cart: tool({
      description:
        'Add a dish by dishId (e.g. D0001) and integer quantity (1-25) to the user cart. Enforces restaurant availability, diet, allergens, and budget.',
      inputSchema: AddToCartInputSchema,
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'add_to_cart',
          toolCallId,
          args,
          () => addToCart(auth, args),
          (cart) =>
            `Cart v${cart.version}: ${cart.itemCount} item(s), subtotal ₹${cart.subtotal}`,
        ),
    }),

    update_cart_item: tool({
      description:
        'Change the quantity of an item already in the cart (quantity=0 removes the item). Useful for multi-turn edits like "make it two" or "remove the dosa".',
      inputSchema: UpdateCartItemInputSchema,
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'update_cart_item',
          toolCallId,
          args,
          () => updateCartItem(auth, args),
          (cart) =>
            `Updated cart v${cart.version}: ${cart.itemCount} item(s), subtotal ₹${cart.subtotal}`,
        ),
    }),

    clear_cart: tool({
      description:
        'Clear all items from the current active cart, e.g. when the user wants to switch restaurants.',
      inputSchema: z.object({}),
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'clear_cart',
          toolCallId,
          args,
          () => clearCart(auth),
          (cart) => `Cleared cart (v${cart.version})`,
        ),
    }),

    view_cart: tool({
      description: 'View the authenticated user active cart, subtotal, and estimated ETA.',
      inputSchema: ViewCartInputSchema,
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'view_cart',
          toolCallId,
          args,
          () => viewCart(auth),
          (cart) =>
            cart.items.length === 0
              ? 'Cart is empty'
              : `Cart has ${cart.itemCount} item(s) totaling ₹${cart.subtotal}`,
        ),
    }),

    preview_order: tool({
      description:
        'Validate the cart, calculate authoritative subtotal and ETA, and generate a short-lived server confirmationId before asking the user to confirm.',
      inputSchema: PreviewOrderInputSchema,
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'preview_order',
          toolCallId,
          args,
          () => previewOrder(auth, args),
          (preview) =>
            `Preview ready (${preview.confirmationId}): ₹${preview.subtotal}, ETA ${preview.estimatedEtaMinutes}m`,
        ),
    }),

    place_order: tool({
      description:
        'Place an order using a valid confirmationId from preview_order. Only succeeds after explicit user confirmation (and secondary approval if above ₹2,000).',
      inputSchema: z.object({
        confirmationId: z.string().trim().min(8),
      }),
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'place_order',
          toolCallId,
          args,
          async () => {
            if (!canPlaceOrderThisTurn) {
              throw new AppError(
                'CONFIRMATION_REQUIRED_FROM_USER',
                409,
                'Order placement is blocked until the user explicitly confirms the order preview in their own message or UI button.',
              );
            }
            return placeOrder(auth, { confirmationId: args.confirmationId });
          },
          (order) =>
            `Order ${order.orderId} placed (${order.status}, ₹${order.subtotal})`,
        ),
    }),

    track_order: tool({
      description:
        'Track the authenticated user active or recent orders, including current status and lifecycle history.',
      inputSchema: TrackOrderInputSchema,
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'track_order',
          toolCallId,
          args,
          () => trackOrder(auth, args),
          (res) =>
            res.orders.length === 0
              ? 'No orders found'
              : `Latest order ${res.orders[0]?.orderId}: ${res.orders[0]?.status}`,
        ),
    }),

    cancel_order: tool({
      description:
        'Cancel an authenticated user order if it is still in PLACED or ACCEPTED status.',
      inputSchema: CancelOrderInputSchema,
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'cancel_order',
          toolCallId,
          args,
          () => cancelOrder(auth, args),
          (res) => res.message,
        ),
    }),
  };
}
