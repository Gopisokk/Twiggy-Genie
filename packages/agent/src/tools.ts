import {
  AppError,
  addToCart,
  cancelOrder,
  clearCart,
  createGroupOrder,
  getContextualRecommendations,
  getGroupOrderViewForActor,
  getRestaurantMenu,
  getUserPreferenceSummary,
  placeOrder,
  previewOrder,
  recallRevalidatedUsualOrders,
  resolveGroupActor,
  searchRestaurants,
  toSafeErrorPayload,
  trackOrder,
  updateCartItem,
  upsertExplicitPreference,
  viewCart,
  type AuthContext,
} from '@twiggy/commerce';
import { wrapUntrustedCatalogText } from '@twiggy/security';
import {
  AddToCartInputSchema,
  CancelOrderInputSchema,
  CreateGroupOrderInputSchema,
  GetMenuInputSchema,
  MealSlotSchema,
  PreviewOrderInputSchema,
  SearchRestaurantsInputSchema,
  TrackOrderInputSchema,
  UpdateCartItemInputSchema,
  UpsertExplicitPreferenceSchema,
  ViewCartInputSchema,
  type TurnConstraints,
} from '@twiggy/shared';
import { createHash } from 'node:crypto';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';

function canonicalJson(val: unknown): string {
  if (val === null || val === undefined || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map(canonicalJson).join(',')}]`;
  }
  const entries = Object.entries(val as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function buildToolInvocationKey(
  toolName: string,
  args: Record<string, unknown>,
): string {
  const digest = createHash('sha256')
    .update(`${toolName}:${canonicalJson(args)}`)
    .digest('hex')
    .slice(0, 16);
  return `${toolName}:${digest}`;
}

const IDEMPOTENT_GUARDED_TOOLS = new Set([
  'add_to_cart',
  'update_cart_item',
  'clear_cart',
  'preview_order',
  'place_order',
  'cancel_order',
  'create_group_order',
  'update_user_preferences',
]);

export interface ToolExecutionTrace {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: 'running' | 'success' | 'error' | 'blocked';
  phase?: string;
  startedAt?: string;
  durationMs: number;
  summary: string;
  deduplicated?: boolean;
  result?: unknown;
  error?: string;
}

const TOOL_PHASE_LABELS: Record<string, string> = {
  search_restaurants: 'Searching catalog & checking dietary policies',
  get_menu: 'Inspecting restaurant menu & allergens',
  add_to_cart: 'Validating & adding item to cart',
  update_cart_item: 'Updating cart quantities',
  clear_cart: 'Clearing cart',
  view_cart: 'Checking active cart',
  preview_order: 'Validating policies & preparing order preview',
  place_order: 'Confirming & placing order',
  track_order: 'Checking live order status',
  cancel_order: 'Cancelling order',
  get_user_preferences: 'Recalling personal food preferences',
  update_user_preferences: 'Saving personal preference',
  create_group_order: 'Creating shareable group order',
  get_group_order: 'Checking group cart & participant restrictions',
};

const SENSITIVE_KEYS = new Set([
  'confirmationId',
  'password',
  'passwordHash',
  'token',
  'tokenHash',
  'invitationToken',
  'invitationTokenHash',
  'guestSessionToken',
  'guestSessionTokenHash',
  'deliveryAddress',
  'address',
  'authorization',
]);

function redactStringSecrets(text: string): string {
  return text
    .replace(/conf_[A-Za-z0-9_-]{8,}/g, '[REDACTED_CONFIRMATION]')
    .replace(/twg_[A-Za-z0-9_-]{8,}/g, '[REDACTED_TOKEN]')
    .replace(/Bearer\s+[A-Za-z0-9_.-]+/gi, 'Bearer [REDACTED]');
}

function redactValueDeep(val: unknown, depth = 0): unknown {
  if (depth > 5 || val === null || val === undefined) return val;
  if (typeof val === 'string') return redactStringSecrets(val);
  if (typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => redactValueDeep(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (SENSITIVE_KEYS.has(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactValueDeep(v, depth + 1);
    }
  }
  return out;
}

export function sanitizeToolTraceForClient(
  trace: ToolExecutionTrace,
): ToolExecutionTrace {
  return {
    toolCallId: trace.toolCallId,
    toolName: trace.toolName,
    args: (redactValueDeep(trace.args) ?? {}) as Record<string, unknown>,
    status: trace.status,
    ...(trace.phase ? { phase: trace.phase } : {}),
    ...(trace.startedAt ? { startedAt: trace.startedAt } : {}),
    durationMs: trace.durationMs,
    summary: redactStringSecrets(trace.summary),
    ...(trace.deduplicated ? { deduplicated: true } : {}),
    ...(trace.error ? { error: redactStringSecrets(trace.error) } : {}),
  };
}

export function createGenieTools(params: {
  auth: AuthContext;
  canPlaceOrderThisTurn: boolean;
  turnConstraints?: TurnConstraints;
  executedLedger?: Map<string, { summary: string; result: unknown; toolCallId: string }>;
  onToolStart?: (trace: ToolExecutionTrace) => void;
  onToolTrace?: (trace: ToolExecutionTrace) => void;
}): ToolSet {
  const {
    auth,
    canPlaceOrderThisTurn,
    turnConstraints,
    executedLedger,
    onToolStart,
    onToolTrace,
  } = params;

  async function executeLogged<TArgs extends Record<string, unknown>, TResult>(
    toolName: string,
    toolCallId: string,
    args: TArgs,
    fn: () => Promise<TResult>,
    summarize: (res: TResult) => string,
  ): Promise<TResult | { ok: false; errorCode: string; message: string }> {
    const start = Date.now();
    const startedAt = new Date(start).toISOString();
    const phase = TOOL_PHASE_LABELS[toolName] ?? 'Running commerce tool';

    // CRITICAL FAILOVER IDEMPOTENCY: Never execute a side-effecting tool twice
    // for identical arguments within the same turn (e.g. after mid-turn LLM failover).
    const invKey = buildToolInvocationKey(toolName, args);
    if (executedLedger && IDEMPOTENT_GUARDED_TOOLS.has(toolName)) {
      const prior = executedLedger.get(invKey);
      if (prior) {
        const dedupTrace: ToolExecutionTrace = {
          toolCallId,
          toolName,
          args,
          status: 'success',
          phase,
          startedAt,
          durationMs: 0,
          deduplicated: true,
          summary: `${prior.summary} (reused from earlier step; skipped duplicate execution)`,
          result: prior.result,
        };
        onToolTrace?.(dedupTrace);
        return prior.result as TResult;
      }
    }

    onToolStart?.(
      sanitizeToolTraceForClient({
        toolCallId,
        toolName,
        args,
        status: 'running',
        phase,
        startedAt,
        durationMs: 0,
        summary: phase,
      }),
    );

    try {
      const result = await fn();
      const summary = summarize(result);
      if (executedLedger && IDEMPOTENT_GUARDED_TOOLS.has(toolName)) {
        executedLedger.set(invKey, { summary, result, toolCallId });
      }
      const trace: ToolExecutionTrace = {
        toolCallId,
        toolName,
        args,
        status: 'success',
        phase,
        startedAt,
        durationMs: Date.now() - start,
        summary,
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
        phase,
        startedAt,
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
          () => addToCart(auth, args, new Date(), { constraints: turnConstraints }),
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
          () => updateCartItem(auth, args, new Date(), { constraints: turnConstraints }),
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
          () => previewOrder(auth, args, new Date(), { constraints: turnConstraints }),
          (preview) =>
            `Preview ready: ₹${preview.subtotal}, ETA ${preview.estimatedEtaMinutes}m`,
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
            return placeOrder(
              auth,
              { confirmationId: args.confirmationId },
              new Date(),
              { constraints: turnConstraints },
            );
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

    get_user_preferences: tool({
      description:
        'Retrieve this user personal food preference memory (past favourites, spice level, time patterns, avoided restaurants) and revalidate usual items against live open hours, current prices, diet, allergens, and ETA.',
      inputSchema: z.object({
        restaurantQuery: z.string().trim().min(1).optional(),
        mealSlot: MealSlotSchema.optional(),
        avoidLastRestaurant: z.boolean().optional(),
      }),
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'get_user_preferences',
          toolCallId,
          args,
          () => recallRevalidatedUsualOrders(auth, args),
          (res) => res.honestMessage,
        ),
    }),

    update_user_preferences: tool({
      description:
        'Save an explicit user preference or avoidance rule (for example AVOID_RESTAURANT, AVOID_DISH, CUISINE, SPICE_LEVEL, EXPLICIT_NOTE) scoped strictly to this authenticated user.',
      inputSchema: UpsertExplicitPreferenceSchema,
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'update_user_preferences',
          toolCallId,
          args,
          () => upsertExplicitPreference(auth, args),
          (saved) => `Saved preference ${saved.kind}: ${saved.label}`,
        ),
    }),

    get_contextual_recommendations: tool({
      description:
        'Get time-of-day (Asia/Kolkata) and live weather-aware dish recommendations strictly filtered by open restaurants, diet, allergens, and budget. ONLY call when user explicitly asks for time-based (morning breakfast, evening snacks, late night) or weather-based suggestions — do not use for vague requests like "something nice".',
      inputSchema: z.object({
        maxBudget: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(10).optional().default(5),
      }),
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'get_contextual_recommendations',
          toolCallId,
          args,
          () => getContextualRecommendations(auth, args),
          (res) =>
            `Contextual recommendations (${res.mealSlot} IST${res.weather?.available ? `, ${res.weather.conditionLabel}` : ''}): ${res.recommendations.length} option(s)`,
        ),
    }),

    create_group_order: tool({
      description:
        'Create a new group order with a shareable invitation link so friends can add their own dishes while respecting per-participant and shared dietary/allergen rules.',
      inputSchema: CreateGroupOrderInputSchema,
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'create_group_order',
          toolCallId,
          args,
          () => createGroupOrder(auth, args),
          (res) =>
            `Created group order "${res.group.title}" (${res.group.id}) with shareable link ${res.invitationUrlPath}`,
        ),
    }),

    get_group_order: tool({
      description:
        'Inspect a group order live cart, participants, dietary conflict warnings, and aggregate subtotal.',
      inputSchema: z.object({
        groupOrderId: z.string().trim().min(4),
      }),
      execute: async (args, { toolCallId }) =>
        executeLogged(
          'get_group_order',
          toolCallId,
          args,
          async () => {
            const actor = await resolveGroupActor({
              groupOrderId: args.groupOrderId,
              auth,
            });
            return getGroupOrderViewForActor(actor);
          },
          (grp) =>
            `Group "${grp.title}" (${grp.status}): ${grp.participants.length} participant(s), ${grp.items.length} item(s), subtotal ₹${grp.subtotal}`,
        ),
    }),
  };
}
