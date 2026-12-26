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
import { prisma, type Prisma } from '@twiggy/database';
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
import { createHash, randomUUID } from 'node:crypto';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { redactUpstreamSecrets } from './providers/error-classifier.js';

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

export function buildOperationId(
  conversationId: string,
  idempotencyKey?: string,
): string {
  if (idempotencyKey && idempotencyKey.trim().length > 0) {
    const digest = createHash('sha256')
      .update(idempotencyKey.trim())
      .digest('hex')
      .slice(0, 24);
    return `op:${conversationId}:${digest}`;
  }
  return `op:${conversationId}:turn:${randomUUID()}`;
}

export function buildToolArgsHash(args: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(args)).digest('hex').slice(0, 24);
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

export interface PersistedToolExecution {
  userId: string;
  operationId: string;
  invocationKey: string;
  toolName: string;
  dishKey: string | null;
  argsHash: string;
  args: Record<string, unknown>;
  status: 'success';
  summary: string;
  result: unknown;
}

export interface ToolExecutionStore {
  listByOperation(userId: string, operationId: string): Promise<PersistedToolExecution[]>;
  save(record: PersistedToolExecution): Promise<void>;
  /**
   * Executes inside the caller's active PostgreSQL transaction so the commerce
   * mutation and execution record commit or roll back atomically (zero dual-write window).
   */
  saveInTransaction?(
    tx: Prisma.TransactionClient,
    record: PersistedToolExecution,
  ): Promise<void>;
}

const TOOL_EXECUTION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Durable PostgreSQL store for idempotent tool execution records scoped strictly
 * by (userId, operationId, invocationKey). Survives provider failover, process
 * restarts, and container replacements.
 */
export class PostgresToolExecutionStore implements ToolExecutionStore {
  public async listByOperation(
    userId: string,
    operationId: string,
  ): Promise<PersistedToolExecution[]> {
    const rows = await prisma.toolExecutionRecord.findMany({
      where: {
        userId,
        operationId,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => ({
      userId: r.userId,
      operationId: r.operationId,
      invocationKey: r.invocationKey,
      toolName: r.toolName,
      dishKey: r.dishKey,
      argsHash: r.argsHash,
      args: (r.argsJson ?? {}) as Record<string, unknown>,
      status: 'success' as const,
      summary: r.summary,
      result: r.resultJson,
    }));
  }

  public async saveInTransaction(
    tx: Prisma.TransactionClient,
    record: PersistedToolExecution,
  ): Promise<void> {
    await tx.toolExecutionRecord.create({
      data: {
        userId: record.userId,
        operationId: record.operationId,
        invocationKey: record.invocationKey,
        toolName: record.toolName,
        dishKey: record.dishKey,
        argsHash: record.argsHash,
        argsJson: record.args as unknown as Prisma.InputJsonValue,
        status: record.status,
        summary: record.summary,
        resultJson: record.result as unknown as Prisma.InputJsonValue,
        expiresAt: new Date(Date.now() + TOOL_EXECUTION_TTL_MS),
      },
    });
  }

  public async save(record: PersistedToolExecution): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${record.operationId}, 0))`;
      const existing = await tx.toolExecutionRecord.findUnique({
        where: {
          operationId_invocationKey: {
            operationId: record.operationId,
            invocationKey: record.invocationKey,
          },
        },
      });
      if (!existing) {
        await this.saveInTransaction(tx, record);
      }
    });
  }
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
  return redactUpstreamSecrets(text);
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

const READ_DEDUP_TOOLS = new Set(['search_restaurants', 'get_menu']);

export function createGenieTools(params: {
  auth: AuthContext;
  canPlaceOrderThisTurn: boolean;
  turnConstraints?: TurnConstraints;
  operationId?: string;
  toolExecutionStore?: ToolExecutionStore;
  isFailoverAttempt?: () => boolean;
  getCartVersion?: () => Promise<number>;
  getNow?: () => Date;
  readQueryCache?: Map<string, { summary: string; result: unknown }>;
  readQueryInflight?: Map<string, Promise<{ summary: string; result: unknown }>>;
  executedLedger?: Map<string, { summary: string; result: unknown; toolCallId: string }>;
  executedDishAdds?: Map<string, { quantity: number; summary: string; result: unknown }>;
  onToolStart?: (trace: ToolExecutionTrace) => void;
  onToolTrace?: (trace: ToolExecutionTrace) => void;
}): ToolSet {
  const {
    auth,
    canPlaceOrderThisTurn,
    turnConstraints,
    operationId,
    toolExecutionStore,
    isFailoverAttempt,
    getCartVersion,
    getNow,
    executedLedger,
    executedDishAdds,
    onToolStart,
    onToolTrace,
  } = params;
  const readQueryCache =
    params.readQueryCache ?? new Map<string, { summary: string; result: unknown }>();
  const readQueryInflight =
    params.readQueryInflight ??
    new Map<string, Promise<{ summary: string; result: unknown }>>();
  const nowFn = getNow ?? (() => new Date());

  async function executeLogged<TArgs extends Record<string, unknown>, TResult>(
    toolName: string,
    toolCallId: string,
    args: TArgs,
    fn: (txCtx?: { tx: Prisma.TransactionClient; afterCommit: Array<() => void> }) => Promise<TResult>,
    summarize: (res: TResult) => string,
  ): Promise<TResult | { ok: false; errorCode: string; message: string }> {
    const start = Date.now();
    const startedAt = new Date(start).toISOString();
    const phase = TOOL_PHASE_LABELS[toolName] ?? 'Running commerce tool';

    const dishKey =
      toolName === 'add_to_cart' && typeof args.dishId === 'string'
        ? args.dishId
        : null;
    const isGuarded = IDEMPOTENT_GUARDED_TOOLS.has(toolName);
    const isReadDedup = READ_DEDUP_TOOLS.has(toolName);
    const readCacheKey = isReadDedup
      ? buildToolInvocationKey(toolName, args)
      : null;

    if (readCacheKey) {
      const cached =
        readQueryCache.get(readCacheKey) ??
        (readQueryInflight.has(readCacheKey)
          ? await readQueryInflight.get(readCacheKey)!.catch(() => undefined)
          : undefined);
      if (cached) {
        const cachedPayload =
          cached.result && typeof cached.result === 'object' && !Array.isArray(cached.result)
            ? ({
                ...(cached.result as Record<string, unknown>),
                deduplicated: true,
                duplicateSearchSkipped: true,
                duplicateSearchNote:
                  'Exact same query was already executed in this turn. Do NOT repeat identical searches — use searchHint / emptyReasonBreakdown or adjust a filter / ask the user one focused question.',
              } as TResult)
            : (cached.result as TResult);
        onToolTrace?.({
          toolCallId,
          toolName,
          args,
          status: 'success',
          phase,
          startedAt,
          durationMs: 0,
          deduplicated: true,
          summary: `${cached.summary} (duplicate read skipped; returned cached turn result)`,
          result: cachedPayload,
        });
        return cachedPayload;
      }
    }

    const useAtomicDbTx = Boolean(isGuarded && operationId && toolExecutionStore);

    // Fast pre-check when running purely in-memory (no DB operationId/store, e.g. unit tests)
    if (isGuarded && !useAtomicDbTx) {
      let keyArgs: Record<string, unknown> = args;
      if (toolName === 'preview_order' && getCartVersion) {
        try {
          const version = await getCartVersion();
          keyArgs = { ...args, _cartVersion: version };
        } catch {
          keyArgs = args;
        }
      }
      const invKey = buildToolInvocationKey(toolName, keyArgs);
      const prior = executedLedger?.get(invKey);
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

      const priorDishAdd = dishKey ? executedDishAdds?.get(dishKey) : undefined;
      if (toolName === 'add_to_cart' && dishKey && priorDishAdd && isFailoverAttempt?.()) {
        const msg = `add_to_cart already succeeded for dish ${dishKey} (quantity ${priorDishAdd.quantity}) in this turn. Skipping changed add_to_cart retry during provider failover to prevent quantity stacking; use update_cart_item only if the user explicitly asked to change the quantity.`;
        onToolTrace?.({
          toolCallId,
          toolName,
          args,
          status: 'blocked',
          phase,
          startedAt,
          durationMs: 0,
          summary: `DUPLICATE_MUTATION_BLOCKED: ${msg}`,
          error: msg,
        });
        return { ok: false, errorCode: 'DUPLICATE_MUTATION_BLOCKED', message: msg };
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
      if (useAtomicDbTx && operationId && toolExecutionStore) {
        const afterCommit: Array<() => void> = [];
        const txOutcome = await prisma.$transaction(
          async (tx) => {
            // Serialize ALL concurrent calls for the same operationId before checking or mutating.
            // Paired with the unique (operation_id, invocation_key) constraint, this eliminates
            // TOCTOU races, P2002 failures, duplicate cart adds, and dual-write crash windows.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${operationId}, 0))`;

            let keyArgs: Record<string, unknown> = args;
            if (toolName === 'preview_order') {
              const activeCart = await tx.cart.findFirst({
                where: { userId: auth.userId, status: 'ACTIVE' },
                select: { version: true },
              });
              if (activeCart) {
                keyArgs = { ...args, _cartVersion: activeCart.version };
              }
            }

            const invKey = buildToolInvocationKey(toolName, keyArgs);
            const argsHash = buildToolArgsHash(keyArgs);

            const existing = await tx.toolExecutionRecord.findUnique({
              where: {
                operationId_invocationKey: {
                  operationId,
                  invocationKey: invKey,
                },
              },
            });
            if (existing && existing.userId === auth.userId && existing.expiresAt > new Date()) {
              return {
                kind: 'reused' as const,
                invKey,
                summary: existing.summary,
                result: existing.resultJson as TResult,
                args: (existing.argsJson ?? args) as Record<string, unknown>,
              };
            }

            if (toolName === 'add_to_cart' && dishKey && isFailoverAttempt?.()) {
              const priorDish = await tx.toolExecutionRecord.findFirst({
                where: {
                  userId: auth.userId,
                  operationId,
                  toolName: 'add_to_cart',
                  dishKey,
                  expiresAt: { gt: new Date() },
                },
                orderBy: { createdAt: 'asc' },
              });
              if (priorDish) {
                const priorArgs = (priorDish.argsJson ?? {}) as Record<string, unknown>;
                const priorQty = typeof priorArgs.quantity === 'number' ? priorArgs.quantity : 1;
                return { kind: 'blocked_dish' as const, priorQty };
              }
            }

            // Execute commerce mutation ON THE EXACT SAME Prisma transaction client `tx`
            // so mutation and execution record commit or roll back together atomically.
            const result = await fn({ tx, afterCommit });
            const summary = summarize(result);
            const record: PersistedToolExecution = {
              userId: auth.userId,
              operationId,
              invocationKey: invKey,
              toolName,
              dishKey,
              argsHash,
              args: keyArgs,
              status: 'success',
              summary,
              result,
            };

            if (toolExecutionStore.saveInTransaction) {
              await toolExecutionStore.saveInTransaction(tx, record);
            } else {
              await tx.toolExecutionRecord.create({
                data: {
                  userId: record.userId,
                  operationId: record.operationId,
                  invocationKey: record.invocationKey,
                  toolName: record.toolName,
                  dishKey: record.dishKey,
                  argsHash: record.argsHash,
                  argsJson: record.args as unknown as Prisma.InputJsonValue,
                  status: record.status,
                  summary: record.summary,
                  resultJson: record.result as unknown as Prisma.InputJsonValue,
                  expiresAt: new Date(Date.now() + TOOL_EXECUTION_TTL_MS),
                },
              });
            }

            return { kind: 'executed' as const, invKey, summary, result };
          },
          { maxWait: 10000, timeout: 15000 },
        );

        if (txOutcome.kind === 'reused') {
          executedLedger?.set(txOutcome.invKey, {
            toolCallId: `persisted_${txOutcome.invKey}`,
            summary: txOutcome.summary,
            result: txOutcome.result,
          });
          if (toolName === 'add_to_cart' && dishKey) {
            const qty = typeof txOutcome.args.quantity === 'number' ? txOutcome.args.quantity : 1;
            executedDishAdds?.set(dishKey, {
              quantity: qty,
              summary: txOutcome.summary,
              result: txOutcome.result,
            });
          }
          onToolTrace?.({
            toolCallId,
            toolName,
            args,
            status: 'success',
            phase,
            startedAt,
            durationMs: 0,
            deduplicated: true,
            summary: `${txOutcome.summary} (reused from earlier step; skipped duplicate execution)`,
            result: txOutcome.result,
          });
          return txOutcome.result;
        }

        if (txOutcome.kind === 'blocked_dish') {
          const msg = `add_to_cart already succeeded for dish ${dishKey} (quantity ${txOutcome.priorQty}) in this turn. Skipping changed add_to_cart retry during provider failover to prevent quantity stacking; use update_cart_item only if the user explicitly asked to change the quantity.`;
          onToolTrace?.({
            toolCallId,
            toolName,
            args,
            status: 'blocked',
            phase,
            startedAt,
            durationMs: 0,
            summary: `DUPLICATE_MUTATION_BLOCKED: ${msg}`,
            error: msg,
          });
          return { ok: false, errorCode: 'DUPLICATE_MUTATION_BLOCKED', message: msg };
        }

        // Flush deferred audit / SSE side effects and in-memory ledgers ONLY AFTER commit succeeded
        for (const cb of afterCommit) {
          try {
            cb();
          } catch {
            // Post-commit observer errors must never fail a committed commerce mutation
          }
        }
        executedLedger?.set(txOutcome.invKey, {
          summary: txOutcome.summary,
          result: txOutcome.result,
          toolCallId,
        });
        if (toolName === 'add_to_cart' && dishKey) {
          const qty = typeof args.quantity === 'number' ? args.quantity : 1;
          executedDishAdds?.set(dishKey, {
            quantity: qty,
            summary: txOutcome.summary,
            result: txOutcome.result,
          });
        }
        onToolTrace?.({
          toolCallId,
          toolName,
          args,
          status: 'success',
          phase,
          startedAt,
          durationMs: Date.now() - start,
          summary: txOutcome.summary,
          result: txOutcome.result,
        });
        return txOutcome.result;
      }

      // Non-guarded read-only tools or purely in-memory unit-test invocations
      let result: TResult;
      let summary: string;
      if (readCacheKey) {
        const inflight = fn().then((res) => {
          const entry = { summary: summarize(res), result: res };
          readQueryCache.set(readCacheKey, entry);
          return entry;
        });
        readQueryInflight.set(readCacheKey, inflight);
        try {
          const entry = await inflight;
          result = entry.result as TResult;
          summary = entry.summary;
        } finally {
          readQueryInflight.delete(readCacheKey);
        }
      } else {
        result = await fn();
        summary = summarize(result);
      }
      if (isGuarded) {
        const invKey = buildToolInvocationKey(toolName, args);
        executedLedger?.set(invKey, { summary, result, toolCallId });
        if (toolName === 'add_to_cart' && dishKey) {
          const qty = typeof args.quantity === 'number' ? args.quantity : 1;
          executedDishAdds?.set(dishKey, { quantity: qty, summary, result });
        }
      }
      onToolTrace?.({
        toolCallId,
        toolName,
        args,
        status: 'success',
        phase,
        startedAt,
        durationMs: Date.now() - start,
        summary,
        result,
      });
      return result;
    } catch (err) {
      const safe = toSafeErrorPayload(err);
      const isBlocked =
        safe.code === 'POLICY_VIOLATION' ||
        safe.code === 'RESTAURANT_CLOSED' ||
        safe.code === 'BUDGET_EXCEEDED' ||
        safe.code === 'HIGH_VALUE_APPROVAL_REQUIRED' ||
        safe.code === 'CONFIRMATION_REQUIRED_FROM_USER';

      onToolTrace?.({
        toolCallId,
        toolName,
        args,
        status: isBlocked ? 'blocked' : 'error',
        phase,
        startedAt,
        durationMs: Date.now() - start,
        summary: `${safe.code}: ${safe.message}`,
        error: safe.message,
      });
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
            const res = await searchRestaurants(auth, args, nowFn(), {
              constraints: turnConstraints,
            });
            return {
              ...res,
              restaurants: res.restaurants.map((r) => ({
                ...r,
                description: wrapUntrustedCatalogText(r.id, r.description),
              })),
            };
          },
          (res) =>
            `Found ${res.totalMatches} restaurant(s) in ${res.city}${res.blockedByPolicyCount > 0 ? ` (${res.blockedByPolicyCount} dish matches blocked by policy)` : ''}${res.totalMatches === 0 && res.emptyReasonBreakdown?.unavailableDishQuery ? ' — dish not found on menu' : res.totalMatches === 0 && res.emptyReasonBreakdown && res.emptyReasonBreakdown.budgetMismatchCount > 0 ? ' — budget mismatch' : res.totalMatches === 0 && res.emptyReasonBreakdown && res.emptyReasonBreakdown.closedRestaurants.length > 0 ? ' — restaurant(s) closed' : ''}`,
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
            const res = await getRestaurantMenu(auth, args, nowFn(), {
              constraints: turnConstraints,
            });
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
            `Loaded ${res.dishes.length} dish(es) from ${res.restaurant.name} (${res.restaurant.availableNow ? 'open' : `closed${res.restaurant.nextOpenTimeIst ? `, next opens ${res.restaurant.nextOpenTimeIst}` : ''}`})`,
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
          (txCtx) =>
            addToCart(auth, args, nowFn(), {
              constraints: turnConstraints,
              ...(txCtx ? { tx: txCtx.tx, afterCommit: txCtx.afterCommit } : {}),
            }),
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
          (txCtx) =>
            updateCartItem(auth, args, nowFn(), {
              constraints: turnConstraints,
              ...(txCtx ? { tx: txCtx.tx, afterCommit: txCtx.afterCommit } : {}),
            }),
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
          (txCtx) =>
            clearCart(
              auth,
              txCtx ? { tx: txCtx.tx, afterCommit: txCtx.afterCommit } : undefined,
            ),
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
          (txCtx) =>
            previewOrder(auth, args, nowFn(), {
              constraints: turnConstraints,
              ...(txCtx ? { tx: txCtx.tx, afterCommit: txCtx.afterCommit } : {}),
            }),
          (preview) =>
            `Preview ready: subtotal ₹${preview.subtotal} + delivery ₹${preview.deliveryFee ?? 0} + GST ₹${preview.taxAmount ?? 0} = ₹${preview.totalPayable ?? preview.subtotal}, ETA ${preview.estimatedEtaMinutes}m`,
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
          async (txCtx) => {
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
              nowFn(),
              {
                constraints: turnConstraints,
                ...(txCtx ? { tx: txCtx.tx, afterCommit: txCtx.afterCommit } : {}),
              },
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
          (txCtx) =>
            cancelOrder(
              auth,
              args,
              nowFn(),
              txCtx ? { tx: txCtx.tx, afterCommit: txCtx.afterCommit } : undefined,
            ),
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
