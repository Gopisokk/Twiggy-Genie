import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  addToCart,
  cancelOrder,
  getRestaurantMenu,
  previewOrder,
  placeOrder,
  searchRestaurants,
  toSafeErrorPayload,
  trackOrder,
  viewCart,
  type AuthContext,
} from '@twiggy/commerce';
import {
  AddToCartInputSchema,
  CancelOrderInputSchema,
  CancelOrderOutputSchema,
  GetMenuInputSchema,
  GetMenuOutputSchema,
  PlaceOrderInputSchema,
  OrderOutputSchema,
  PreviewOrderInputSchema,
  PreviewOrderOutputSchema,
  SearchRestaurantsInputSchema,
  SearchRestaurantsOutputSchema,
  TrackOrderInputSchema,
  TrackOrderOutputSchema,
  ViewCartInputSchema,
  CartOutputSchema,
} from '@twiggy/shared';

function wrapToolResult<T extends Record<string, unknown>>(payload: T) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent: payload,
  };
}

function wrapToolError(err: unknown) {
  const safe = toSafeErrorPayload(err);
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          error: safe.code,
          message: safe.message,
          ...(safe.details ? { details: safe.details } : {}),
        }),
      },
    ],
  };
}

export function createUserMcpServer(auth: AuthContext): McpServer {
  const server = new McpServer(
    {
      name: 'twiggy-genie-mcp',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.registerTool(
    'search_restaurants',
    {
      title: 'Search Restaurants & Eligible Dishes',
      description:
        'Search restaurants in a city with backend filtering by cuisine, keyword, vegetarian/Jain compatibility, price, rating, ETA, spice level, and allergen exclusions. Evaluates Asia/Kolkata opening hours and computes distance-based ETAs.',
      inputSchema: SearchRestaurantsInputSchema.shape,
      outputSchema: SearchRestaurantsOutputSchema.shape,
    },
    async (args) => {
      try {
        const parsed = SearchRestaurantsInputSchema.parse(args);
        const result = SearchRestaurantsOutputSchema.parse(
          await searchRestaurants(auth, parsed),
        );
        return wrapToolResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  server.registerTool(
    'get_menu',
    {
      title: 'Get Restaurant Menu',
      description:
        'Retrieve a restaurant details and dish menu by original restaurant ID (e.g. R001), including prices, diet classifications, Jain flags, allergens, spice levels, prep times, and user policy compatibility.',
      inputSchema: GetMenuInputSchema.shape,
      outputSchema: GetMenuOutputSchema.shape,
    },
    async (args) => {
      try {
        const parsed = GetMenuInputSchema.parse(args);
        const result = await getRestaurantMenu(auth, parsed);
        return wrapToolResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  server.registerTool(
    'add_to_cart',
    {
      title: 'Add Dish to Cart',
      description:
        'Add a dish by dishId (e.g. D0001) and integer quantity (1-25) to the authenticated user cart. Strictly enforces restaurant availability, user diet, allergen restrictions, and budget.',
      inputSchema: AddToCartInputSchema.shape,
      outputSchema: CartOutputSchema.shape,
    },
    async (args) => {
      try {
        const parsed = AddToCartInputSchema.parse(args);
        const result = await addToCart(auth, parsed);
        return wrapToolResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  server.registerTool(
    'view_cart',
    {
      title: 'View Current Cart',
      description:
        'View the authenticated user active cart with authoritative database prices, quantities, subtotal, and estimated delivery ETA.',
      inputSchema: ViewCartInputSchema.shape,
      outputSchema: CartOutputSchema.shape,
    },
    async () => {
      try {
        const result = await viewCart(auth);
        return wrapToolResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  server.registerTool(
    'preview_order',
    {
      title: 'Preview Order & Generate Confirmation ID',
      description:
        'Re-validate the entire cart (availability, diet, allergens, budget, prices) and generate a single-use, time-limited server confirmationId bound to the current cart version and delivery profile.',
      inputSchema: PreviewOrderInputSchema.shape,
      outputSchema: PreviewOrderOutputSchema.shape,
    },
    async (args) => {
      try {
        const parsed = PreviewOrderInputSchema.parse(args ?? {});
        const result = await previewOrder(auth, parsed);
        return wrapToolResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  server.registerTool(
    'place_order',
    {
      title: 'Place Confirmed Order',
      description:
        'Atomically place an order by consuming an active, unexpired confirmationId generated by preview_order. Orders above ₹2,000 additionally require explicit secondary user approval.',
      inputSchema: PlaceOrderInputSchema.shape,
      outputSchema: OrderOutputSchema.shape,
    },
    async (args) => {
      try {
        const parsed = PlaceOrderInputSchema.parse(args);
        const result = await placeOrder(auth, parsed);
        return wrapToolResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  server.registerTool(
    'track_order',
    {
      title: 'Track Order Status',
      description:
        'Return the authenticated user order status and full lifecycle timestamp history (PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED or CANCELLED).',
      inputSchema: TrackOrderInputSchema.shape,
      outputSchema: TrackOrderOutputSchema.shape,
    },
    async (args) => {
      try {
        const parsed = TrackOrderInputSchema.parse(args ?? {});
        const result = await trackOrder(auth, parsed);
        return wrapToolResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  server.registerTool(
    'cancel_order',
    {
      title: 'Cancel Order',
      description:
        'Cancel an authenticated user order when permitted by ownership and lifecycle state (PLACED or ACCEPTED only).',
      inputSchema: CancelOrderInputSchema.shape,
      outputSchema: CancelOrderOutputSchema.shape,
    },
    async (args) => {
      try {
        const parsed = CancelOrderInputSchema.parse(args);
        const result = await cancelOrder(auth, parsed);
        return wrapToolResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  return server;
}
