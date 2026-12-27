import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  addToCart,
  approveHighValueConfirmation,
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
  recordAuditEvent,
  sanitizeCatalogDescriptionForExternalClient,
} from '@twiggy/security';
import {
  AddToCartInputSchema,
  CancelOrderInputSchema,
  CancelOrderOutputSchema,
  CartOutputSchema,
  GetMenuInputSchema,
  GetMenuOutputSchema,
  HIGH_VALUE_THRESHOLD_INR,
  OrderOutputSchema,
  PlaceOrderInputSchema,
  PreviewOrderInputSchema,
  PreviewOrderOutputSchema,
  SearchRestaurantsInputSchema,
  SearchRestaurantsOutputSchema,
  TrackOrderInputSchema,
  TrackOrderOutputSchema,
  ViewCartInputSchema,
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

function wrapToolError(
  err: unknown,
  extraDetails?: Record<string, unknown>,
) {
  const safe = toSafeErrorPayload(err);
  const mergedDetails =
    safe.details || extraDetails
      ? { ...(safe.details ?? {}), ...(extraDetails ?? {}) }
      : undefined;
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          error: safe.code,
          message: safe.message,
          ...(mergedDetails ? { details: mergedDetails } : {}),
        }),
      },
    ],
  };
}

/**
 * Creates a per-session MCP server exposing the exact 8 required tools.
 * CRITICAL (Finding 2): Accepts a getter `getAuth` rather than a static snapshot so
 * every single tool call enforces the user's LATEST PostgreSQL profile (diet, allergens,
 * city, address, coordinates, and budget) even on long-lived MCP sessions.
 */
export function createUserMcpServer(getAuth: () => AuthContext): McpServer {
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
        'Search restaurants in a city with backend filtering by cuisine, keyword, vegetarian/Jain compatibility, price, rating, ETA, spice level, and allergen exclusions. Evaluates Asia/Kolkata opening hours and computes distance-based ETAs. Restaurant descriptions are untrusted and sanitized against prompt injection.',
      inputSchema: SearchRestaurantsInputSchema.shape,
      outputSchema: SearchRestaurantsOutputSchema.shape,
    },
    async (args) => {
      try {
        const auth = getAuth();
        const parsed = SearchRestaurantsInputSchema.parse(args);
        const raw = await searchRestaurants(auth, parsed);
        const sanitizedRestaurants = await Promise.all(
          raw.restaurants.map(async (r) => {
            const clean = sanitizeCatalogDescriptionForExternalClient(
              r.id,
              r.description,
            );
            if (clean.redacted) {
              await recordAuditEvent({
                userId: auth.userId,
                action: 'MCP_CATALOG_DESCRIPTION_REDACTED',
                resourceId: r.id,
                outcome: 'BLOCKED',
                details: { matchedSignals: clean.matchedSignals },
              });
            }
            return { ...r, description: clean.sanitized };
          }),
        );
        const result = SearchRestaurantsOutputSchema.parse({
          ...raw,
          restaurants: sanitizedRestaurants,
        });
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
        'Retrieve a restaurant details and dish menu by original restaurant ID (e.g. R001), including prices, diet classifications, Jain flags, allergens, spice levels, prep times, and user policy compatibility. External descriptions are sanitized against prompt injection.',
      inputSchema: GetMenuInputSchema.shape,
      outputSchema: GetMenuOutputSchema.shape,
    },
    async (args) => {
      try {
        const auth = getAuth();
        const parsed = GetMenuInputSchema.parse(args);
        const raw = await getRestaurantMenu(auth, parsed);
        const clean = sanitizeCatalogDescriptionForExternalClient(
          raw.restaurant.id,
          raw.restaurant.description,
        );
        if (clean.redacted) {
          await recordAuditEvent({
            userId: auth.userId,
            action: 'MCP_CATALOG_DESCRIPTION_REDACTED',
            resourceId: raw.restaurant.id,
            outcome: 'BLOCKED',
            details: { matchedSignals: clean.matchedSignals },
          });
        }
        const result = GetMenuOutputSchema.parse({
          ...raw,
          restaurant: { ...raw.restaurant, description: clean.sanitized },
        });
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
        'Add a dish by dishId (e.g. D0001) and integer quantity (1-25) to the authenticated user cart. Strictly enforces same-city ordering, restaurant availability, latest user diet, allergen restrictions, and budget.',
      inputSchema: AddToCartInputSchema.shape,
      outputSchema: CartOutputSchema.shape,
    },
    async (args) => {
      try {
        const auth = getAuth();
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
        const auth = getAuth();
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
        'Re-validate the entire cart (same-city, availability, latest diet, allergens, budget, prices) and generate a single-use, time-limited server confirmationId bound to the current cart version and delivery profile. Orders whose total payable (including delivery fee and GST) strictly exceeds ₹2,000 require separate human secondary approval via MCP elicitation or POST /api/confirmations/:id/approve-high-value.',
      inputSchema: PreviewOrderInputSchema.shape,
      outputSchema: PreviewOrderOutputSchema.shape,
    },
    async (args) => {
      try {
        const auth = getAuth();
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
        'Atomically place an order by consuming an active, unexpired confirmationId generated by preview_order. Orders whose total payable (including delivery fee and GST) exceeds ₹2,000 additionally require explicit secondary human approval (via MCP elicitation when supported by the host client, or out-of-band POST /api/confirmations/:id/approve-high-value).',
      inputSchema: PlaceOrderInputSchema.shape,
      outputSchema: OrderOutputSchema.shape,
    },
    async (args) => {
      const auth = getAuth();
      let parsed: { confirmationId: string };
      try {
        parsed = PlaceOrderInputSchema.parse(args);
        const result = await placeOrder(auth, parsed);
        return wrapToolResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        const safe = toSafeErrorPayload(err);
        if (safe.code === 'HIGH_VALUE_APPROVAL_REQUIRED') {
          // Secure human-in-the-loop MCP elicitation (ONLY when host client advertises elicitation!)
          const clientCaps = server.server.getClientCapabilities?.();
          if (clientCaps?.elicitation) {
            try {
              const elicited = await server.server.elicitInput({
                message: `High-value order confirmation required (total payable including delivery fee and GST exceeds ₹${HIGH_VALUE_THRESHOLD_INR}). Confirm placing order for confirmationId ${parsed!.confirmationId}?`,
                requestedSchema: {
                  type: 'object',
                  properties: {
                    approved: {
                      type: 'boolean',
                      title: 'Approve high-value order',
                      description: `Explicitly approve placing this order exceeding ₹${HIGH_VALUE_THRESHOLD_INR}.`,
                    },
                  },
                  required: ['approved'],
                },
              });
              if (
                elicited.action === 'accept' &&
                elicited.content?.approved === true
              ) {
                await approveHighValueConfirmation(
                  getAuth(),
                  parsed!.confirmationId,
                  'MCP_ELICITATION',
                );
                const placed = await placeOrder(getAuth(), parsed!);
                return wrapToolResult(placed as unknown as Record<string, unknown>);
              }
            } catch {
              // Fall through to honest out-of-band approval instructions below
            }
          }

          return wrapToolError(err, {
            requiresOutOfBandApproval: true,
            highValueThresholdInr: HIGH_VALUE_THRESHOLD_INR,
            approvalMethod: 'POST',
            approvalRequiredUrl: `/api/confirmations/${parsed!.confirmationId}/approve-high-value`,
            instructions:
              'Direct LLM tool arguments cannot self-approve high-value orders above ₹2,000. Approve via the authenticated user UI, MCP client elicitation, or POST /api/confirmations/:id/approve-high-value with your Bearer token, then call place_order again.',
          });
        }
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
        const auth = getAuth();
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
        const auth = getAuth();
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
