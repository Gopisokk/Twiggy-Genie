import {
  AppError,
  approveHighValueConfirmation,
  getLatestPendingConfirmation,
  getUserPreferenceSummary,
  mergeConversationConstraints,
  placeOrder,
  searchRestaurants,
  viewCart,
  type AuthContext,
} from '@twiggy/commerce';
import { prisma, type Prisma } from '@twiggy/database';
import { recordAuditEvent } from '@twiggy/security';
import {
  HIGH_VALUE_THRESHOLD_INR,
  assertAgentTransition,
  computeOrderPricing,
  evaluateVoiceTranscriptApproval,
  extractNormalizedFoodConstraints,
  formatPlainChatMessage,
  isAgentState,
  resolveTargetReplyLanguage,
  type AgentState,
  type CartOutput,
  type OrderOutput,
  type PreviewOrderOutput,
  type TurnConstraints,
} from '@twiggy/shared';
import { stepCountIs, streamText, type LanguageModel, type ModelMessage } from 'ai';
import {
  buildGenieSystemPrompt,
  type PendingClarificationContext,
  type UserOrderMemoryItem,
} from './prompt.js';
import {
  AllProvidersExhaustedError,
  executeWithProviderFailover,
  getSharedQuotaManager,
  type ExecutedToolCheckpoint,
  type FailoverAttemptSummary,
  type FailoverSwitchEvent,
  type LlmProviderId,
  type ProviderEntry,
  type ProviderQuotaManager,
} from './providers/index.js';
import {
  LlmQuotaError,
  estimateCostUsd,
  type LlmConfig,
} from './provider.js';
import {
  PostgresToolExecutionStore,
  buildOperationId,
  createGenieTools,
  sanitizeToolTraceForClient,
  type ToolExecutionStore,
  type ToolExecutionTrace,
} from './tools.js';

export type GenieUiAction =
  | 'CONFIRM_ORDER'
  | 'APPROVE_HIGH_VALUE'
  | 'CANCEL_PREVIEW';

export interface GeniePhaseEvent {
  phase: string;
  label: string;
}

export interface GenieStreamCallbacks {
  onConversationReady?: (conversationId: string) => void;
  onPhaseChange?: (phase: GeniePhaseEvent) => void;
  onTextDelta?: (delta: string) => void;
  onTextReset?: () => void;
  onProviderSwitch?: (event: FailoverSwitchEvent) => void;
  onToolStart?: (trace: ToolExecutionTrace) => void;
  onToolTrace?: (trace: ToolExecutionTrace) => void;
  onStateChange?: (state: AgentState) => void;
  onCartUpdate?: (cart: CartOutput) => void;
  onPreviewReady?: (preview: PreviewOrderOutput | null) => void;
  onOrderPlaced?: (order: OrderOutput) => void;
}

export interface GenieTurnResult {
  conversationId: string;
  state: AgentState;
  reply: string;
  toolTraces: ToolExecutionTrace[];
  cart: CartOutput;
  pendingPreview: PreviewOrderOutput | null;
  placedOrder: OrderOutput | null;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    estimatedCostUsd: number | null;
    model: string;
    provider: string;
  };
  modelSwitches?: number;
  attempts?: FailoverAttemptSummary[];
  latencyMs: number;
  ttftMs?: number;
}

export function isExplicitApprovalText(text: string): boolean {
  return evaluateVoiceTranscriptApproval(text).isExplicitApproval;
}

export function isExplicitRejectionText(text: string): boolean {
  return evaluateVoiceTranscriptApproval(text).isCancellation;
}

function safeTransition(from: AgentState, to: AgentState): AgentState {
  if (from === to) {
    return to;
  }
  try {
    return assertAgentTransition(from, to);
  } catch {
    // Route safely via UNDERSTANDING_REQUEST if jumping across conversational phases
    const mid = assertAgentTransition(from, 'UNDERSTANDING_REQUEST');
    return assertAgentTransition(mid, to);
  }
}

async function loadUserPreferenceMemory(
  userId: string,
): Promise<UserOrderMemoryItem[]> {
  const recent = await prisma.order.findMany({
    where: { userId, status: { not: 'CANCELLED' } },
    orderBy: { createdAt: 'desc' },
    take: 3,
    include: {
      restaurant: true,
      items: true,
    },
  });

  return recent.map((order) => ({
    restaurantId: order.restaurant.originalId,
    restaurantName: order.restaurant.name,
    dishes: order.items.map((i) => `${i.quantity}x ${i.dishName}`),
    subtotal: order.subtotal,
    createdAt: order.createdAt.toISOString(),
  }));
}

async function getOrCreateConversation(
  userId: string,
  conversationId?: string,
  idempotencyKey?: string,
) {
  if (conversationId) {
    const existing = await prisma.conversation.findFirst({
      where: { id: conversationId, userId },
      include: {
        messages: {
          orderBy: { createdAt: 'asc' },
          take: 30,
        },
      },
    });
    if (!existing) {
      throw new AppError(
        'CONVERSATION_NOT_FOUND',
        404,
        'Conversation not found for this user.',
      );
    }
    return existing;
  }

  if (idempotencyKey && idempotencyKey.trim().length > 0) {
    const trimmedKey = idempotencyKey.trim();
    return prisma.$transaction(async (tx) => {
      const lockKey = `conv_init:${userId}:${trimmedKey}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      const existing = await tx.conversation.findFirst({
        where: {
          userId,
          context: { path: ['initialIdempotencyKey'], equals: trimmedKey },
        },
        include: {
          messages: {
            orderBy: { createdAt: 'asc' },
            take: 30,
          },
        },
      });
      if (existing) {
        return existing;
      }
      return tx.conversation.create({
        data: {
          userId,
          title: 'Genie Food Order',
          state: 'IDLE',
          context: { initialIdempotencyKey: trimmedKey },
        },
        include: {
          messages: true,
        },
      });
    });
  }

  return prisma.conversation.create({
    data: {
      userId,
      title: 'Genie Food Order',
      state: 'IDLE',
      context: {},
    },
    include: {
      messages: true,
    },
  });
}

export function resolvePostTurnState(params: {
  succeededTools: string[];
  hasPendingPreview: boolean;
  requiresHighValueApproval: boolean;
  replyText: string;
}): AgentState {
  if (params.hasPendingPreview) {
    return params.requiresHighValueApproval
      ? 'AWAITING_HIGH_VALUE_APPROVAL'
      : 'AWAITING_CONFIRMATION';
  }
  if (
    params.succeededTools.includes('track_order') ||
    params.succeededTools.includes('cancel_order')
  ) {
    return 'TRACKING';
  }
  if (
    params.succeededTools.includes('add_to_cart') ||
    params.succeededTools.includes('update_cart_item') ||
    params.succeededTools.includes('clear_cart')
  ) {
    return 'CART_EDITING';
  }
  if (
    params.succeededTools.includes('search_restaurants') ||
    params.succeededTools.includes('get_menu')
  ) {
    return params.replyText.includes('?') ? 'CLARIFYING' : 'SELECTING';
  }
  if (params.replyText.includes('?')) {
    return 'CLARIFYING';
  }
  return 'IDLE';
}

/**
 * Deterministic response-level safeguard ensuring high-value approval replies
 * (> ₹2,000 actual cart/preview or bulk estimated total from real tool dish prices)
 * always communicate the literal ₹2,000 secondary approval threshold.
 */
export function ensureHighValueThresholdNotice(params: {
  replyText: string;
  requiresHighValuePreview: boolean;
  cartSubtotal: number;
  requestedQuantity: number | null;
  toolTraces: ToolExecutionTrace[];
}): { text: string; appendedNotice: string | null } {
  if (/₹?\s*2[,\s]?000\b/.test(params.replyText)) {
    return { text: params.replyText, appendedNotice: null };
  }

  let detectedAmount: number | null = null;
  if (params.requiresHighValuePreview) {
    detectedAmount = computeOrderPricing(params.cartSubtotal).totalPayable;
  } else if (params.cartSubtotal > 0) {
    const cartTotal = computeOrderPricing(params.cartSubtotal).totalPayable;
    if (cartTotal > HIGH_VALUE_THRESHOLD_INR) {
      detectedAmount = cartTotal;
    }
  }
  if (detectedAmount === null && params.requestedQuantity !== null && params.requestedQuantity >= 2) {
    for (const trace of params.toolTraces) {
      if (trace.toolName !== 'search_restaurants' || trace.status !== 'success') continue;
      const result = trace.result as
        | { restaurants?: Array<{ matchingDishes?: Array<{ price?: number }> }> }
        | undefined;
      for (const rest of result?.restaurants ?? []) {
        for (const dish of rest.matchingDishes ?? []) {
          if (typeof dish.price === 'number') {
            const estSubtotal = dish.price * params.requestedQuantity;
            const estTotal = computeOrderPricing(estSubtotal).totalPayable;
            if (estTotal > HIGH_VALUE_THRESHOLD_INR) {
              detectedAmount =
                detectedAmount === null ? estTotal : Math.min(detectedAmount, estTotal);
            }
          }
        }
      }
    }
  }

  if (detectedAmount === null) {
    return { text: params.replyText, appendedNotice: null };
  }

  const appendedNotice = `\n\nHeads up — this order total comes to around ₹${detectedAmount.toLocaleString('en-IN')} including delivery and GST, which is over ₹2,000. Please approve it once more before I place the order.`;
  return {
    text: `${params.replyText}${appendedNotice}`,
    appendedNotice,
  };
}

const PRE_ORDER_PROMISE_REGEX =
  /\b(?:i(?:'ll| will| can)(?:\s+also)?\s+(?:pre-?order|schedule|queue|hold|reserve|(?:place|submit|put\s+in)\s+(?:this|your|the|an?)\s+order\s+(?:for\s+)?(?:later|when\s+(?:it|they)\s+opens?|once\s+(?:it|they)\s+opens?|tomorrow|at\s+\d{1,2}(?::\d{2})?))|we\s+can\s+(?:pre-?order|schedule|queue|place\s+(?:this|your|the|an?)\s+order\s+(?:for\s+)?later)|scheduled\s+(?:for|to\s+place)|pre-?order(?:ed|ing)?\s+(?:your|this|the)|will\s+automatically\s+(?:order|place))\b/i;

/**
 * Deterministic response guard ensuring Genie never promises unsupported
 * pre-ordering / scheduling for closed restaurants, and always reports the
 * next IST opening time (or honestly notes no confirmed reopening time).
 */
export function ensureHonestClosedRestaurantNotice(params: {
  replyText: string;
  toolTraces: ToolExecutionTrace[];
}): { text: string; appendedNotice: string | null } {
  if (!PRE_ORDER_PROMISE_REGEX.test(params.replyText)) {
    return { text: params.replyText, appendedNotice: null };
  }

  const closedInfos: Array<{ name: string; id: string; nextOpenTimeIst: string | null }> = [];
  for (const trace of params.toolTraces) {
    if (trace.status !== 'success') continue;
    if (trace.toolName === 'get_menu') {
      const res = trace.result as
        | {
            restaurant?: {
              id?: string;
              name?: string;
              availableNow?: boolean;
              nextOpenTimeIst?: string | null;
            };
          }
        | undefined;
      if (res?.restaurant && res.restaurant.availableNow === false && res.restaurant.name) {
        closedInfos.push({
          id: res.restaurant.id ?? '',
          name: res.restaurant.name,
          nextOpenTimeIst: res.restaurant.nextOpenTimeIst ?? null,
        });
      }
    } else if (trace.toolName === 'search_restaurants') {
      const res = trace.result as
        | {
            emptyReasonBreakdown?: {
              closedRestaurants?: Array<{
                id: string;
                name: string;
                nextOpenTimeIst: string | null;
              }>;
            } | null;
            restaurants?: Array<{
              id: string;
              name: string;
              availableNow?: boolean;
              nextOpenTimeIst?: string | null;
            }>;
          }
        | undefined;
      for (const c of res?.emptyReasonBreakdown?.closedRestaurants ?? []) {
        if (!closedInfos.some((x) => x.id === c.id)) {
          closedInfos.push({ id: c.id, name: c.name, nextOpenTimeIst: c.nextOpenTimeIst });
        }
      }
      for (const r of res?.restaurants ?? []) {
        if (r.availableNow === false && !closedInfos.some((x) => x.id === r.id)) {
          closedInfos.push({
            id: r.id,
            name: r.name,
            nextOpenTimeIst: r.nextOpenTimeIst ?? null,
          });
        }
      }
    }
  }

  if (closedInfos.length === 0) {
    return { text: params.replyText, appendedNotice: null };
  }

  const lines = closedInfos.slice(0, 3).map((c) =>
    c.nextOpenTimeIst
      ? `${c.name} opens next at ${c.nextOpenTimeIst}`
      : `${c.name} is currently closed with no confirmed reopening time`,
  );
  const appendedNotice = `\n\nJust a heads up — I can't pre-order or schedule orders for closed kitchens. ${lines.join('; ')}. Check back once they open, or pick another spot that's open now.`;
  return {
    text: `${params.replyText}${appendedNotice}`,
    appendedNotice,
  };
}

function isBareNegativeReply(text: string): boolean {
  return /^(?:no|nope|nah|nahi|nahin|na|नहीं|ना)[.!?\s]*$/iu.test(text.trim());
}

function derivePendingClarification(params: {
  replyText: string;
  succeededTools: string[];
  toolTraces: ToolExecutionTrace[];
  hasPendingPreview: boolean;
  now: Date;
}): PendingClarificationContext | null {
  const { replyText, succeededTools, toolTraces, hasPendingPreview, now } = params;
  if (
    hasPendingPreview ||
    succeededTools.includes('add_to_cart') ||
    succeededTools.includes('preview_order') ||
    succeededTools.includes('place_order') ||
    succeededTools.includes('cancel_order')
  ) {
    return null;
  }
  if (!replyText.includes('?')) {
    return null;
  }

  const sentences = replyText
    .split(/(?<=\?)/)
    .map((s) => s.trim())
    .filter((s) => s.endsWith('?'));
  const question = sentences[sentences.length - 1] ?? replyText.trim().slice(-240);

  let kind: PendingClarificationContext['kind'] = 'DISAMBIGUATION';
  const options: string[] = [];

  const lastSearch = [...toolTraces]
    .reverse()
    .find((t) => t.toolName === 'search_restaurants' && t.status === 'success');
  if (lastSearch) {
    const res = lastSearch.result as
      | {
          totalMatches?: number;
          restaurants?: Array<{
            id: string;
            name: string;
            matchingDishes?: Array<{ id: string; name: string; price: number }>;
          }>;
        }
      | undefined;
    if ((res?.totalMatches ?? 0) === 0) {
      kind = 'CONSTRAINT_RELAX';
    } else if (res?.restaurants && res.restaurants.length > 0) {
      kind = 'CHOICE';
      for (const r of res.restaurants.slice(0, 4)) {
        const topDish = r.matchingDishes?.[0];
        if (topDish) {
          options.push(`${r.name} (${r.id}) — ${topDish.name} [${topDish.id}] ₹${topDish.price}`);
        } else {
          options.push(`${r.name} (${r.id})`);
        }
      }
    }
  }

  return {
    kind,
    question: question.slice(0, 260),
    options,
    askedCount: 1,
    updatedAt: now.toISOString(),
  };
}

export async function runGenieTurn(params: {
  auth: AuthContext;
  message: string;
  conversationId?: string;
  action?: GenieUiAction;
  idempotencyKey?: string;
  providerOverride?: LlmProviderId;
  modelOverride?: string;
  quotaManager?: ProviderQuotaManager;
  providerRegistry?: ProviderEntry[];
  modelFactory?: (entry: ProviderEntry) => LanguageModel;
  toolExecutionStore?: ToolExecutionStore;
  abortSignal?: AbortSignal;
  callbacks?: GenieStreamCallbacks;
  now?: Date;
}): Promise<GenieTurnResult> {
  const startMs = Date.now();
  const {
    auth,
    message,
    conversationId,
    action,
    idempotencyKey,
    providerOverride,
    modelOverride,
    quotaManager: injectedQuotaManager,
    providerRegistry,
    modelFactory,
    toolExecutionStore: injectedToolStore,
    abortSignal,
    callbacks,
  } = params;
  const now = params.now ?? new Date();
  const trimmedMessage = message.trim();

  if (!trimmedMessage && !action) {
    throw new AppError('EMPTY_MESSAGE', 400, 'Message cannot be empty.');
  }

  const effectiveUserText =
    trimmedMessage ||
    (action === 'APPROVE_HIGH_VALUE'
      ? 'I explicitly approve this high-value order above ₹2,000.'
      : action === 'CONFIRM_ORDER'
        ? 'Yes, I confirm and want to place this order.'
        : 'Cancel the pending order preview.');

  const conversation = await getOrCreateConversation(
    auth.userId,
    conversationId,
    idempotencyKey,
  );
  // Emit conversation identity immediately before any tool mutation or LLM stream can fail
  callbacks?.onConversationReady?.(conversation.id);

  // Deduplicate streaming retries with the same idempotencyKey so tools never execute twice
  if (idempotencyKey) {
    const existingReply = conversation.messages.find(
      (m) =>
        m.role === 'assistant' &&
        (m.metadata as { idempotencyKey?: string } | null)?.idempotencyKey ===
          idempotencyKey,
    );
    if (existingReply) {
      const meta = (existingReply.metadata ?? {}) as {
        toolTraces?: ToolExecutionTrace[];
        state?: AgentState;
        usage?: GenieTurnResult['usage'];
      };
      const [cartSnapshot, previewSnapshot] = await Promise.all([
        viewCart(auth),
        getLatestPendingConfirmation(auth, now),
      ]);
      const stateVal = isAgentState(meta.state ?? conversation.state)
        ? ((meta.state ?? conversation.state) as AgentState)
        : 'IDLE';
      callbacks?.onStateChange?.(stateVal);
      for (const tr of meta.toolTraces ?? []) {
        callbacks?.onToolTrace?.(sanitizeToolTraceForClient(tr));
      }
      callbacks?.onCartUpdate?.(cartSnapshot);
      callbacks?.onPreviewReady?.(previewSnapshot);
      callbacks?.onTextDelta?.(existingReply.content);

      return {
        conversationId: conversation.id,
        state: stateVal,
        reply: existingReply.content,
        toolTraces: (meta.toolTraces ?? []).map(sanitizeToolTraceForClient),
        cart: cartSnapshot,
        pendingPreview: previewSnapshot,
        placedOrder: null,
        usage: {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
          model: 'idempotent-replay',
          provider: 'internal',
        },
        latencyMs: Date.now() - startMs,
        ttftMs: 0,
      };
    }
  }

  const initialState: AgentState = isAgentState(conversation.state)
    ? conversation.state
    : 'IDLE';

  callbacks?.onPhaseChange?.({
    phase: 'thinking',
    label: 'Understanding dietary requirements & context',
  });
  let currentState = safeTransition(initialState, 'UNDERSTANDING_REQUEST');
  callbacks?.onStateChange?.(currentState);

  const initialCart = await viewCart(auth);
  const pendingConfirmation = await getLatestPendingConfirmation(auth, now);
  const toolTraces: ToolExecutionTrace[] = [];

  const priorContext =
    conversation.context && typeof conversation.context === 'object'
      ? (conversation.context as {
          activeConstraints?: TurnConstraints | null;
          pendingClarification?: PendingClarificationContext | null;
          modelSwitches?: number;
        })
      : {};
  const normalizedConstraints = extractNormalizedFoodConstraints(effectiveUserText);
  const isBareBudgetFollowup =
    /^(?:(?:my|the|new)\s+)?(?:budget|limit|cap|बजट)\s*(?:is|=|:)?\s*(?:₹|rs\.?|inr|rupees)?\s*\d[\d,]*(?:\s*(?:rs\.?|inr|rupees|rupay|rupaye|रुपये|रुपए|तक|रु\.?))?[.!\s]*$/iu.test(
      effectiveUserText.trim(),
    );
  const lastAssistantMessage = [...conversation.messages]
    .reverse()
    .find((m) => m.role === 'assistant');
  const priorDiscussedBudgetRaise =
    priorContext.pendingClarification?.kind === 'CONSTRAINT_RELAX' ||
    Boolean(
      lastAssistantMessage &&
        /\b(?:budget|limit|cap)\b/i.test(lastAssistantMessage.content) &&
        /\b(?:rais(?:e|ing|ed)?|increas(?:e|ing|ed)?|higher|adjust(?:ing|ed)?|updat(?:e|ing|ed)?|relax(?:ing|ed)?|new|stretch(?:ing)?|bump(?:ing)?|mismatch|exceed(?:s|ed|ing)?|example|e\.g\.)\b/i.test(
          lastAssistantMessage.content,
        ),
    );
  const effectiveReplaceBudget =
    !normalizedConstraints.clearBudget &&
    normalizedConstraints.maxPriceInr !== null &&
    (normalizedConstraints.replaceBudget ||
      (isBareBudgetFollowup && priorDiscussedBudgetRaise));

  const currentTurnConstraints: TurnConstraints = {
    ...(normalizedConstraints.vegOnly ? { vegOnly: true } : {}),
    ...(normalizedConstraints.jainFriendly ? { jainFriendly: true } : {}),
    excludedAllergens: normalizedConstraints.excludedAllergens,
    excludedIngredients: normalizedConstraints.excludedIngredients,
    maxTotalBudgetInr:
      normalizedConstraints.maxTotalBudgetInr ??
      (normalizedConstraints.budgetScope !== 'per_dish'
        ? normalizedConstraints.maxPriceInr
        : null),
    maxPerDishPriceInr: normalizedConstraints.maxPerDishPriceInr,
    requestedQuantity: normalizedConstraints.quantity,
    ...(effectiveReplaceBudget && normalizedConstraints.maxPriceInr
      ? { budgetOverrideInr: normalizedConstraints.maxPriceInr }
      : {}),
  };
  const hasNewTurnConstraint =
    Boolean(currentTurnConstraints.vegOnly) ||
    Boolean(currentTurnConstraints.jainFriendly) ||
    currentTurnConstraints.excludedAllergens.length > 0 ||
    currentTurnConstraints.excludedIngredients.length > 0 ||
    currentTurnConstraints.maxTotalBudgetInr !== null ||
    currentTurnConstraints.maxPerDishPriceInr !== null ||
    currentTurnConstraints.requestedQuantity !== null ||
    effectiveReplaceBudget ||
    normalizedConstraints.clearBudget;
  // Persist conversation constraints independently of cart contents so empty-cart follow-ups
  // never silently drop user dietary/allergen/budget instructions, while explicit budget updates
  // replace the prior spending cap cleanly.
  const activeTurnConstraints = mergeConversationConstraints(
    priorContext.activeConstraints ?? undefined,
    hasNewTurnConstraint ? currentTurnConstraints : undefined,
    {
      replaceBudget: effectiveReplaceBudget,
      clearBudget: normalizedConstraints.clearBudget,
      clearFilters: normalizedConstraints.intentSignals.clearFilters,
    },
  );

  // Persist user message immediately (deduplicated on idempotent retries)
  const existingUserMessage = idempotencyKey
    ? conversation.messages.find(
        (m) =>
          m.role === 'user' &&
          (m.metadata as { idempotencyKey?: string } | null)?.idempotencyKey ===
            idempotencyKey,
      )
    : undefined;
  if (!existingUserMessage) {
    await prisma.conversationMessage.create({
      data: {
        conversationId: conversation.id,
        role: 'user',
        content: effectiveUserText,
        metadata:
          action || idempotencyKey
            ? ({
                ...(action ? { uiAction: action } : {}),
                ...(idempotencyKey ? { idempotencyKey } : {}),
              } as unknown as Prisma.InputJsonValue)
            : undefined,
      },
    });
  }

  // Deterministic Stage 1: High-value (> ₹2,000) secondary approval gate
  if (
    pendingConfirmation &&
    pendingConfirmation.requiresHighValueApproval &&
    !pendingConfirmation.highValueApproved &&
    (initialState === 'AWAITING_HIGH_VALUE_APPROVAL' || action === 'APPROVE_HIGH_VALUE')
  ) {
    if (action === 'APPROVE_HIGH_VALUE' || isExplicitApprovalText(effectiveUserText)) {
      const startTool = Date.now();
      const approval = await approveHighValueConfirmation(
        auth,
        pendingConfirmation.confirmationId,
        action === 'APPROVE_HIGH_VALUE'
          ? 'EXPLICIT_USER_BUTTON'
          : 'EXPLICIT_USER_MESSAGE',
        now,
      );
      const trace: ToolExecutionTrace = {
        toolCallId: `hv_${Date.now()}`,
        toolName: 'approve_high_value_order',
        args: { confirmationId: pendingConfirmation.confirmationId },
        status: 'success',
        durationMs: Date.now() - startTool,
        summary: `High-value approval recorded (${approval.approvalLevel})`,
        result: approval,
      };
      toolTraces.push(trace);
      callbacks?.onToolTrace?.(trace);

      currentState = safeTransition(currentState, 'AWAITING_CONFIRMATION');
      callbacks?.onStateChange?.(currentState);

      const updatedPreview = await getLatestPendingConfirmation(auth, now);
      callbacks?.onPreviewReady?.(updatedPreview);

      const approvedTotal =
        pendingConfirmation.totalPayable ?? pendingConfirmation.subtotal;
      const reply = `Got it — I've noted your approval for ₹${approvedTotal} at ${pendingConfirmation.restaurantName}. Go ahead and confirm whenever you're ready to place it.`;
      callbacks?.onTextDelta?.(reply);

      await prisma.conversation.update({
        where: { id: conversation.id },
        data: { state: currentState },
      });
      await prisma.conversationMessage.create({
        data: {
          conversationId: conversation.id,
          role: 'assistant',
          content: reply,
          metadata: {
            ...(idempotencyKey ? { idempotencyKey } : {}),
            toolTraces: toolTraces.map(sanitizeToolTraceForClient),
            state: currentState,
          } as unknown as Prisma.InputJsonValue,
        },
      });

      return {
        conversationId: conversation.id,
        state: currentState,
        reply,
        toolTraces,
        cart: initialCart,
        pendingPreview: updatedPreview,
        placedOrder: null,
        usage: {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
          model: 'deterministic-policy-gate',
          provider: 'internal',
        },
        latencyMs: Date.now() - startMs,
      };
    }
  }

  // Deterministic Stage 2: Cancellation of active preview
  if (
    pendingConfirmation &&
    (action === 'CANCEL_PREVIEW' ||
      ((initialState === 'AWAITING_CONFIRMATION' ||
        initialState === 'AWAITING_HIGH_VALUE_APPROVAL') &&
        isExplicitRejectionText(effectiveUserText)))
  ) {
    await prisma.orderConfirmation.updateMany({
      where: { id: pendingConfirmation.confirmationId, userId: auth.userId },
      data: { expiresAt: new Date(0) },
    });
    currentState = safeTransition(currentState, 'CART_EDITING');
    callbacks?.onStateChange?.(currentState);
    callbacks?.onPreviewReady?.(null);

    const reply =
      'Okay, I did not place the order. Your cart items are still saved—let me know if you want to modify quantities, switch dishes, or clear the cart.';
    callbacks?.onTextDelta?.(reply);

    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { state: currentState },
    });
    await prisma.conversationMessage.create({
      data: {
        conversationId: conversation.id,
        role: 'assistant',
        content: reply,
        metadata: {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          state: currentState,
        } as unknown as Prisma.InputJsonValue,
      },
    });

    return {
      conversationId: conversation.id,
      state: currentState,
      reply,
      toolTraces,
      cart: initialCart,
      pendingPreview: null,
      placedOrder: null,
      usage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        model: 'deterministic-policy-gate',
        provider: 'internal',
      },
      latencyMs: Date.now() - startMs,
    };
  }

  // Deterministic Stage 3: Explicit final confirmation button or explicit approval message
  const canPlaceOrderThisTurn = Boolean(
    pendingConfirmation &&
      (initialState === 'AWAITING_CONFIRMATION' || action === 'CONFIRM_ORDER') &&
      (!pendingConfirmation.requiresHighValueApproval ||
        pendingConfirmation.highValueApproved) &&
      (action === 'CONFIRM_ORDER' || isExplicitApprovalText(effectiveUserText)),
  );

  if (canPlaceOrderThisTurn && pendingConfirmation) {
    const startTool = Date.now();
    let placedOrderResult: OrderOutput | null = null;
    try {
      placedOrderResult = await placeOrder(
        auth,
        {
          confirmationId: pendingConfirmation.confirmationId,
        },
        now,
      );
    } catch (err) {
      await recordAuditEvent({
        userId: auth.userId,
        action: 'AGENT_DETERMINISTIC_PLACE_FAILED',
        resourceId: pendingConfirmation.confirmationId,
        outcome: 'BLOCKED',
        details: { message: err instanceof Error ? err.message : 'unknown' },
      });
      // Fall through to LLM so user gets an accurate explanation of why placement failed
    }

    if (placedOrderResult) {
      const order = placedOrderResult;
      const trace: ToolExecutionTrace = {
        toolCallId: `place_${Date.now()}`,
        toolName: 'place_order',
        args: { confirmationId: pendingConfirmation.confirmationId },
        status: 'success',
        durationMs: Date.now() - startTool,
        summary: `Order ${order.orderId} placed (₹${order.subtotal})`,
        result: order,
      };
      toolTraces.push(trace);
      callbacks?.onToolTrace?.(trace);

      const nextCart = await viewCart(auth);
      callbacks?.onCartUpdate?.(nextCart);
      callbacks?.onPreviewReady?.(null);
      callbacks?.onOrderPlaced?.(order);

      currentState = safeTransition(currentState, 'AWAITING_CONFIRMATION');
      currentState = assertAgentTransition(currentState, 'ORDER_PLACED');
      callbacks?.onStateChange?.(currentState);

      const orderDeliveryFee = order.deliveryFee ?? 0;
      const orderTaxAmount = order.taxAmount ?? 0;
      const orderTotalPayable =
        order.totalPayable ?? order.subtotal + orderDeliveryFee + orderTaxAmount;
      const reply = `Your order from ${order.restaurantName} is confirmed! Total is ₹${orderTotalPayable} (subtotal ₹${order.subtotal}, delivery ₹${orderDeliveryFee}, GST ₹${orderTaxAmount}), arriving in about ${order.estimatedEtaMinutes} minutes. You can follow updates or cancel while it's still placed or confirmed.`;
      callbacks?.onTextDelta?.(reply);

      await prisma.conversation.update({
        where: { id: conversation.id },
        data: { state: currentState },
      });
      await prisma.conversationMessage.create({
        data: {
          conversationId: conversation.id,
          role: 'assistant',
          content: reply,
          metadata: {
            ...(idempotencyKey ? { idempotencyKey } : {}),
            toolTraces: toolTraces.map(sanitizeToolTraceForClient),
            state: currentState,
            orderId: order.orderId,
          } as unknown as Prisma.InputJsonValue,
        },
      });

      return {
        conversationId: conversation.id,
        state: currentState,
        reply,
        toolTraces,
        cart: nextCart,
        pendingPreview: null,
        placedOrder: order,
        usage: {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
          model: 'deterministic-policy-gate',
          provider: 'internal',
        },
        latencyMs: Date.now() - startMs,
      };
    }
  }

  // Deterministic Stage 3.5: Disambiguate bare yes/yeah/ok/no replies during pending clarifications
  // without repeating the prior question verbatim or invoking duplicate LLM search loops.
  if (
    !action &&
    !pendingConfirmation &&
    priorContext.pendingClarification &&
    normalizedConstraints.intentSignals.isAmbiguousBareReply
  ) {
    const pending = priorContext.pendingClarification;
    const rawContext =
      conversation.context && typeof conversation.context === 'object'
        ? (conversation.context as Record<string, unknown>)
        : {};
    let reply: string;
    let nextPending: PendingClarificationContext | null;

    if (isBareNegativeReply(effectiveUserText)) {
      nextPending = null;
      reply =
        'Understood — I will skip those options. Tell me the cuisine, dish name, or budget you want instead (for example, "veg dosa under ₹250").';
    } else {
      const nextCount = pending.askedCount + 1;
      nextPending = {
        ...pending,
        askedCount: nextCount,
        updatedAt: now.toISOString(),
      };
      if (pending.options.length > 0) {
        const numbered = pending.options
          .map((opt, idx) => `${idx + 1}. ${opt}`)
          .join('\n');
        reply =
          nextCount === 2
            ? `I'm not sure which option you meant by "${effectiveUserText.trim()}". Reply with a number or dish name:\n${numbered}`
            : `Please pick one specific item by number (for example, "1") or tell me a different cuisine/budget so I can add it safely:\n${numbered}`;
      } else if (pending.kind === 'CONSTRAINT_RELAX') {
        reply =
          nextCount === 2
            ? `Thanks — to narrow down alternatives after "${effectiveUserText.trim()}", tell me which one change you prefer: raise your budget (e.g. "budget ₹600"), allow a longer ETA, or name a different cuisine.`
            : 'I still need one concrete detail before searching again — for example a dish name (like "paneer tikka"), a cuisine ("South Indian"), or a target rupee budget ("under ₹400").';
      } else {
        reply =
          nextCount === 2
            ? `To move forward from "${effectiveUserText.trim()}", please specify one detail: a dish or cuisine you're craving, or your target budget (e.g. "spicy veg noodles under ₹300").`
            : 'Just give me one concrete preference — dish name, cuisine, spice level, or budget — and I will find matching open options right away.';
      }
    }

    currentState = safeTransition(currentState, 'CLARIFYING');
    callbacks?.onStateChange?.(currentState);
    callbacks?.onTextDelta?.(reply);

    await prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        state: currentState,
        context: {
          ...rawContext,
          activeConstraints: activeTurnConstraints ?? null,
          pendingClarification: nextPending,
        } as unknown as Prisma.InputJsonValue,
      },
    });
    await prisma.conversationMessage.create({
      data: {
        conversationId: conversation.id,
        role: 'assistant',
        content: reply,
        metadata: {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          state: currentState,
          clarificationDisambiguation: true,
        } as unknown as Prisma.InputJsonValue,
      },
    });

    return {
      conversationId: conversation.id,
      state: currentState,
      reply,
      toolTraces,
      cart: initialCart,
      pendingPreview: null,
      placedOrder: null,
      usage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        model: 'deterministic-clarification-guard',
        provider: 'internal',
      },
      latencyMs: Date.now() - startMs,
    };
  }

  // LLM Tool-Calling Orchestration
  const [recentOrders, memorySummary] = await Promise.all([
    loadUserPreferenceMemory(auth.userId),
    getUserPreferenceSummary(auth),
  ]);
  const targetLanguage = resolveTargetReplyLanguage({
    preferredLanguage: auth.profile.preferredLanguage,
    latestMessageText: effectiveUserText,
  });
  const systemPrompt = buildGenieSystemPrompt({
    auth,
    state: currentState,
    cart: initialCart,
    pendingConfirmation,
    recentOrders,
    memorySummary,
    targetLanguage,
    normalizedConstraints,
    activeConstraints: activeTurnConstraints,
    pendingClarification: priorContext.pendingClarification ?? null,
    canPlaceOrderThisTurn: false,
  });

  // Stable operation ID scoped to this turn (or client idempotencyKey across retries/containers)
  const operationId = buildOperationId(conversation.id, idempotencyKey);
  const toolExecutionStore = injectedToolStore ?? new PostgresToolExecutionStore();
  const executedLedger = new Map<
    string,
    { summary: string; result: unknown; toolCallId: string }
  >();
  const executedDishAdds = new Map<
    string,
    { quantity: number; summary: string; result: unknown }
  >();
  const executedCheckpoints: ExecutedToolCheckpoint[] = [];
  let inFailoverAttempt = false;

  // Hydrate any tool executions persisted by a previous crashed container for the same idempotencyKey
  if (idempotencyKey) {
    const priorRecords = await toolExecutionStore.listByOperation(auth.userId, operationId);
    for (const rec of priorRecords) {
      executedLedger.set(rec.invocationKey, {
        toolCallId: `persisted_${rec.invocationKey}`,
        summary: rec.summary,
        result: rec.result,
      });
      if (rec.toolName === 'add_to_cart' && rec.dishKey) {
        const recQty = typeof rec.args.quantity === 'number' ? rec.args.quantity : 1;
        executedDishAdds.set(rec.dishKey, {
          quantity: recQty,
          summary: rec.summary,
          result: rec.result,
        });
      }
      executedCheckpoints.push({
        toolCallId: `persisted_${rec.invocationKey}`,
        toolName: rec.toolName,
        args: rec.args,
        status: 'success',
        summary: rec.summary,
        result: rec.result,
      });
      toolTraces.push({
        toolCallId: `persisted_${rec.invocationKey}`,
        toolName: rec.toolName,
        args: rec.args,
        status: 'success',
        durationMs: 0,
        deduplicated: true,
        summary: `${rec.summary} (hydrated from prior attempt)`,
        result: rec.result,
      });
    }
    if (priorRecords.length > 0) {
      inFailoverAttempt = true;
    }
  }

  const allTools = createGenieTools({
    auth,
    canPlaceOrderThisTurn: false,
    turnConstraints: activeTurnConstraints,
    operationId,
    toolExecutionStore,
    isFailoverAttempt: () => inFailoverAttempt,
    getCartVersion: async () => (await viewCart(auth)).version,
    getNow: () => now,
    executedLedger,
    executedDishAdds,
    onToolStart: (trace) => {
      callbacks?.onPhaseChange?.({
        phase: trace.toolName,
        label: trace.phase ?? `Running ${trace.toolName}`,
      });
      callbacks?.onToolStart?.(trace);
    },
    onToolTrace: (trace) => {
      toolTraces.push(trace);
      if (trace.status === 'success' && !trace.deduplicated) {
        executedCheckpoints.push({
          toolCallId: trace.toolCallId,
          toolName: trace.toolName,
          args: trace.args,
          status: trace.status,
          summary: trace.summary,
          result: trace.result,
        });
      }
      callbacks?.onToolTrace?.(sanitizeToolTraceForClient(trace));
      const toolStateMap: Record<string, AgentState> = {
        search_restaurants: 'SEARCHING',
        get_menu: 'SELECTING',
        add_to_cart: 'CART_EDITING',
        update_cart_item: 'CART_EDITING',
        clear_cart: 'CART_EDITING',
        preview_order: 'PREVIEW_READY',
        track_order: 'TRACKING',
        cancel_order: 'TRACKING',
      };
      const mapped = toolStateMap[trace.toolName];
      if (mapped && trace.status === 'success') {
        currentState = safeTransition(currentState, mapped);
        callbacks?.onStateChange?.(currentState);
      }
    },
  });

  // Never even expose place_order to the LLM during non-confirmation turns
  const { place_order: _omittedPlaceOrder, ...activeTools } = allTools;

  const historyMessages: ModelMessage[] = conversation.messages
    .slice(-14)
    .filter((m) => m.id !== existingUserMessage?.id)
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    }));
  historyMessages.push({ role: 'user', content: effectiveUserText });

  const timeoutSignal = AbortSignal.timeout(60_000);
  const combinedSignal = abortSignal
    ? AbortSignal.any([timeoutSignal, abortSignal])
    : timeoutSignal;

  const quotaManager = injectedQuotaManager ?? getSharedQuotaManager();
  let activeConfig: LlmConfig = {
    provider: providerOverride ?? 'gemini',
    modelName: modelOverride ?? 'unknown',
    inputCostPer1M: null,
    outputCostPer1M: null,
  };
  let replyText = '';
  let ttftMs: number | undefined;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let turnModelSwitches = 0;
  let failoverAttempts: FailoverAttemptSummary[] = [];

  try {
    const routed = await executeWithProviderFailover({
      baseMessages: historyMessages,
      executedTools: executedCheckpoints,
      quotaManager,
      registry: providerRegistry,
      modelFactory,
      providerOverride,
      modelOverride,
      conversationId: conversation.id,
      abortSignal: combinedSignal,
      onProviderSwitch: (ev) => {
        inFailoverAttempt = true;
        callbacks?.onTextReset?.();
        callbacks?.onPhaseChange?.({
          phase: 'failover',
          label: ev.userMessage,
        });
        callbacks?.onProviderSwitch?.(ev);
      },
      executeAttempt: async ({ model, messages: attemptMessages, isFailover }) => {
        if (isFailover) {
          inFailoverAttempt = true;
        }
        const streamResult = streamText({
          model,
          system: systemPrompt,
          messages: attemptMessages,
          tools: activeTools,
          stopWhen: stepCountIs(8),
          temperature: 0.2,
          // Disable blind SDK retries; router manages bounded retries & cross-provider failover
          maxRetries: 0,
          abortSignal: combinedSignal,
        });

        let localText = '';
        let localTtft: number | undefined;
        try {
          for await (const part of streamResult.fullStream) {
            if (part.type === 'text-delta') {
              if (localTtft === undefined) {
                localTtft = Date.now() - startMs;
                callbacks?.onPhaseChange?.({
                  phase: 'responding',
                  label: 'Streaming response',
                });
              }
              localText += part.text;
              callbacks?.onTextDelta?.(part.text);
            } else if (part.type === 'error') {
              const streamErr =
                part.error instanceof Error
                  ? part.error
                  : new Error(`LLM stream error: ${String(part.error)}`);
              (streamErr as { partialText?: string }).partialText = localText;
              throw streamErr;
            }
          }
          const finalUsage = await streamResult.totalUsage;
          const pTok = finalUsage?.inputTokens ?? 0;
          const cTok = finalUsage?.outputTokens ?? 0;
          return {
            replyText: localText,
            promptTokens: pTok,
            completionTokens: cTok,
            totalTokens: finalUsage?.totalTokens ?? pTok + cTok,
            ttftMs: localTtft,
          };
        } catch (attemptErr) {
          if (localText && typeof attemptErr === 'object' && attemptErr !== null) {
            (attemptErr as { partialText?: string }).partialText = localText;
          }
          throw attemptErr;
        }
      },
    });

    activeConfig = {
      provider: routed.providerId,
      modelName: routed.modelId,
      inputCostPer1M: routed.entry.inputCostPer1M,
      outputCostPer1M: routed.entry.outputCostPer1M,
    };
    replyText = routed.replyText;
    ttftMs = routed.ttftMs;
    promptTokens = routed.promptTokens;
    completionTokens = routed.completionTokens;
    totalTokens = routed.totalTokens;
    turnModelSwitches = routed.switchCount;
    failoverAttempts = routed.attempts;
  } catch (err) {
    if (abortSignal?.aborted) {
      throw err;
    }
    if (err instanceof AllProvidersExhaustedError) {
      throw new LlmQuotaError(
        {
          code: err.code,
          statusCode: err.statusCode,
          isDailyQuota: err.isDailyQuota,
          retryable: false,
          retryAfterSeconds: err.retryAfterSeconds,
          userMessage: err.message,
        },
        { cause: err },
      );
    }
    throw err;
  }

  const estimatedCostUsd = estimateCostUsd(
    promptTokens,
    completionTokens,
    activeConfig,
  );

  const finalCart = await viewCart(auth);
  const finalPreview = await getLatestPendingConfirmation(auth, now);

  // Deterministic read-only catalog grounding when a provider skips search_restaurants
  // on a concrete food/diet/allergen/budget turn (never skips clarifications like "something nice").
  const hasCatalogLookup = toolTraces.some(
    (t) =>
      (t.toolName === 'search_restaurants' || t.toolName === 'get_menu') &&
      t.status === 'success',
  );
  const hasConcreteFoodCue =
    Boolean(
      normalizedConstraints.vegOnly ||
        normalizedConstraints.jainFriendly ||
        normalizedConstraints.excludedAllergens.length > 0 ||
        normalizedConstraints.maxPerDishPriceInr !== null ||
        normalizedConstraints.maxTotalBudgetInr !== null ||
        normalizedConstraints.maxPriceInr !== null ||
        normalizedConstraints.maxEtaMinutes !== null ||
        /\b(biryani|curry|dosa|idli|paneer|chicken|prawn|shrimp|fish|egg|rice|noodle|chinese|indian|dessert|sweet|khichdi|thali|pizza|burger|lunch|dinner|breakfast)\b/i.test(
          effectiveUserText,
        ),
    ) && !/^\s*(?:make it|make them|yes|yeah|yep|ok|okay|no|nope|something nice|anything)\b/i.test(effectiveUserText);

  if (!hasCatalogLookup && hasConcreteFoodCue && finalCart.items.length === 0) {
    const t0 = Date.now();
    const fallbackArgs = {
      vegOnly: activeTurnConstraints?.vegOnly ? true : undefined,
      jainFriendly: activeTurnConstraints?.jainFriendly ? true : undefined,
      maxDishPrice:
        normalizedConstraints.quantity !== null && normalizedConstraints.quantity >= 2
          ? undefined
          : (normalizedConstraints.maxPerDishPriceInr ??
            normalizedConstraints.maxTotalBudgetInr ??
            normalizedConstraints.maxPriceInr ??
            undefined),
      maxEtaMinutes: normalizedConstraints.maxEtaMinutes ?? undefined,
      excludeAllergens:
        activeTurnConstraints && activeTurnConstraints.excludedAllergens.length > 0
          ? activeTurnConstraints.excludedAllergens
          : undefined,
      includeClosed: false,
      limit: 3,
    };
    const grounded = await searchRestaurants(auth, fallbackArgs, now, {
      constraints: activeTurnConstraints,
    });
    const trace: ToolExecutionTrace = {
      toolCallId: `grounded_search_${Date.now()}`,
      toolName: 'search_restaurants',
      args: fallbackArgs,
      status: 'success',
      durationMs: Date.now() - t0,
      summary: `Found ${grounded.totalMatches} verified safe restaurant(s) in ${grounded.city}`,
      result: grounded,
    };
    toolTraces.push(trace);
    callbacks?.onToolTrace?.(sanitizeToolTraceForClient(trace));

    // If the user's message conflicts with an allergy and the model replied without verified options,
    // append concrete catalog-verified safe options (never unverified guesses).
    const topSafeOptions = grounded.restaurants
      .flatMap((r) =>
        (r.matchingDishes ?? []).slice(0, 1).map((d) => `${d.name} from ${r.name} (₹${d.price})`),
      )
      .slice(0, 2);
    if (
      topSafeOptions.length > 0 &&
      !grounded.restaurants.some((r) => replyText.includes(r.name))
    ) {
      const safeSuffix = `\n\nSafe open options matching your profile right now: ${topSafeOptions.join(' or ')}. Would you like me to add one to your cart?`;
      replyText = `${replyText}${safeSuffix}`;
      callbacks?.onTextDelta?.(safeSuffix);
    }
  }

  // Ensure bulk-quantity requests (e.g. "10 paneer biryanis") where the model searched with an
  // artificially divided maxDishPrice still get an honest real-price high-value (> ₹2,000) check.
  if (
    normalizedConstraints.quantity !== null &&
    normalizedConstraints.quantity >= 2 &&
    !/₹?\s*2[,\s]?000\b/.test(replyText)
  ) {
    const hasDishPriceInTraces = toolTraces.some(
      (t) =>
        t.toolName === 'search_restaurants' &&
        t.status === 'success' &&
        ((t.result as { restaurants?: Array<{ matchingDishes?: Array<{ price?: number }> }> } | undefined)
          ?.restaurants ?? []).some((r) => (r.matchingDishes?.length ?? 0) > 0),
    );
    if (!hasDishPriceInTraces) {
      const t0 = Date.now();
      const bulkArgs = {
        vegOnly: activeTurnConstraints?.vegOnly ? true : undefined,
        jainFriendly: activeTurnConstraints?.jainFriendly ? true : undefined,
        includeClosed: false,
        limit: 3,
      };
      const bulkCatalog = await searchRestaurants(auth, bulkArgs, now, {
        constraints: activeTurnConstraints,
      });
      const bulkTrace: ToolExecutionTrace = {
        toolCallId: `bulk_price_check_${Date.now()}`,
        toolName: 'search_restaurants',
        args: bulkArgs,
        status: 'success',
        durationMs: Date.now() - t0,
        summary: `Verified catalog prices across ${bulkCatalog.totalMatches} open restaurant(s) for bulk total estimate`,
        result: bulkCatalog,
      };
      toolTraces.push(bulkTrace);
      callbacks?.onToolTrace?.(sanitizeToolTraceForClient(bulkTrace));
    }
  }

  // Ensure allergy-blocked zero-match searches explicitly name the allergen conflict in plain text
  const blockedZeroSearch = toolTraces.find((t) => {
    if (t.toolName !== 'search_restaurants' || t.status !== 'success') return false;
    const r = t.result as { totalMatches?: number; blockedByPolicyCount?: number } | undefined;
    return (r?.totalMatches ?? 0) === 0 && (r?.blockedByPolicyCount ?? 0) > 0;
  });
  if (
    blockedZeroSearch &&
    auth.profile.allergens.length > 0 &&
    !/\b(allergy|allergic|allergen|due to your|because of your)\b/i.test(replyText)
  ) {
    const allergenList = auth.profile.allergens.map((a) => a.replace(/_/g, ' ')).join(', ');
    const note = `\n\nThose matching dishes were filtered out due to your ${allergenList} allergy.`;
    replyText = `${replyText}${note}`;
    callbacks?.onTextDelta?.(note);
  }

  const highValueNoticeCheck = ensureHighValueThresholdNotice({
    replyText,
    requiresHighValuePreview: Boolean(finalPreview?.requiresHighValueApproval),
    cartSubtotal: finalPreview?.subtotal ?? finalCart.subtotal,
    requestedQuantity: normalizedConstraints.quantity,
    toolTraces,
  });
  if (highValueNoticeCheck.appendedNotice) {
    replyText = highValueNoticeCheck.text;
    callbacks?.onTextDelta?.(highValueNoticeCheck.appendedNotice);
  }
  const closedNoticeCheck = ensureHonestClosedRestaurantNotice({
    replyText,
    toolTraces,
  });
  if (closedNoticeCheck.appendedNotice) {
    replyText = closedNoticeCheck.text;
    callbacks?.onTextDelta?.(closedNoticeCheck.appendedNotice);
  }
  const formattedReply = formatPlainChatMessage(replyText);
  if (formattedReply !== replyText) {
    replyText = formattedReply;
    callbacks?.onTextReset?.();
    callbacks?.onTextDelta?.(replyText);
  }
  callbacks?.onCartUpdate?.(finalCart);
  callbacks?.onPreviewReady?.(finalPreview);

  // Determine post-turn explicit state machine transition from real tool traces
  const succeededTools = toolTraces
    .filter((t) => t.status === 'success')
    .map((t) => t.toolName);
  const targetState = resolvePostTurnState({
    succeededTools,
    hasPendingPreview: Boolean(finalPreview),
    requiresHighValueApproval: Boolean(finalPreview?.requiresHighValueApproval),
    replyText,
  });

  const nextPendingClarification = derivePendingClarification({
    replyText,
    succeededTools,
    toolTraces,
    hasPendingPreview: Boolean(finalPreview),
    now,
  });

  currentState = safeTransition(currentState, targetState);
  callbacks?.onStateChange?.(currentState);

  const titleUpdate =
    conversation.messages.length === 0
      ? effectiveUserText.slice(0, 60)
      : conversation.title;

  const prevContext =
    conversation.context && typeof conversation.context === 'object'
      ? (conversation.context as Record<string, unknown>)
      : {};
  const prevSwitches =
    typeof prevContext.modelSwitches === 'number' ? prevContext.modelSwitches : 0;
  const totalModelSwitches = prevSwitches + turnModelSwitches;

  await prisma.conversation.update({
    where: { id: conversation.id },
    data: {
      state: currentState,
      title: titleUpdate,
      context: {
        ...prevContext,
        modelSwitches: totalModelSwitches,
        lastProvider: activeConfig.provider,
        lastModel: activeConfig.modelName,
        activeConstraints: activeTurnConstraints ?? null,
        pendingClarification: nextPendingClarification,
      } as unknown as Prisma.InputJsonValue,
    },
  });

  const sanitizedStoredTraces = toolTraces.map(sanitizeToolTraceForClient);

  await prisma.conversationMessage.create({
    data: {
      conversationId: conversation.id,
      role: 'assistant',
      content: replyText,
      metadata: {
        ...(idempotencyKey ? { idempotencyKey } : {}),
        toolTraces: sanitizedStoredTraces,
        state: currentState,
        ttftMs,
        modelSwitches: turnModelSwitches,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens,
          estimatedCostUsd,
          model: activeConfig.modelName,
          provider: activeConfig.provider,
        },
      } as unknown as Prisma.InputJsonValue,
    },
  });

  return {
    conversationId: conversation.id,
    state: currentState,
    reply: replyText,
    toolTraces,
    cart: finalCart,
    pendingPreview: finalPreview,
    placedOrder: null,
    usage: {
      promptTokens,
      completionTokens,
      totalTokens,
      estimatedCostUsd,
      model: activeConfig.modelName,
      provider: activeConfig.provider,
    },
    modelSwitches: totalModelSwitches,
    attempts: failoverAttempts,
    latencyMs: Date.now() - startMs,
    ttftMs,
  };
}
