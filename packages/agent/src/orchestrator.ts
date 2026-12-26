import {
  AppError,
  approveHighValueConfirmation,
  getLatestPendingConfirmation,
  getUserPreferenceSummary,
  mergeTighterTurnConstraints,
  placeOrder,
  viewCart,
  type AuthContext,
} from '@twiggy/commerce';
import { prisma, type Prisma } from '@twiggy/database';
import { recordAuditEvent } from '@twiggy/security';
import {
  HIGH_VALUE_THRESHOLD_INR,
  assertAgentTransition,
  evaluateVoiceTranscriptApproval,
  extractNormalizedFoodConstraints,
  isAgentState,
  resolveTargetReplyLanguage,
  type AgentState,
  type CartOutput,
  type OrderOutput,
  type PreviewOrderOutput,
} from '@twiggy/shared';
import { stepCountIs, streamText, type ModelMessage } from 'ai';
import { buildGenieSystemPrompt, type UserOrderMemoryItem } from './prompt.js';
import {
  LlmQuotaError,
  classifyLlmError,
  createLanguageModel,
  createLanguageModelFromConfig,
  estimateCostUsd,
  resolveFallbackLlmConfig,
  type LlmConfig,
} from './provider.js';
import {
  createGenieTools,
  sanitizeToolTraceForClient,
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
  onPhaseChange?: (phase: GeniePhaseEvent) => void;
  onTextDelta?: (delta: string) => void;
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
  if (params.requiresHighValuePreview || params.cartSubtotal > HIGH_VALUE_THRESHOLD_INR) {
    detectedAmount = params.cartSubtotal;
  } else if (params.requestedQuantity !== null && params.requestedQuantity >= 2) {
    for (const trace of params.toolTraces) {
      if (trace.toolName !== 'search_restaurants' || trace.status !== 'success') continue;
      const result = trace.result as
        | { restaurants?: Array<{ matchingDishes?: Array<{ price?: number }> }> }
        | undefined;
      for (const rest of result?.restaurants ?? []) {
        for (const dish of rest.matchingDishes ?? []) {
          if (typeof dish.price === 'number') {
            const est = dish.price * params.requestedQuantity;
            if (est > HIGH_VALUE_THRESHOLD_INR) {
              detectedAmount =
                detectedAmount === null ? est : Math.min(detectedAmount, est);
            }
          }
        }
      }
    }
  }

  if (detectedAmount === null) {
    return { text: params.replyText, appendedNotice: null };
  }

  const appendedNotice = `\n\n**High-value approval note:** Because the ${params.requiresHighValuePreview ? 'order total' : 'estimated total'} (around ₹${detectedAmount.toLocaleString('en-IN')}) exceeds the **₹2,000** high-value threshold, an explicit secondary approval is required before Twiggy Genie can place this order.`;
  return {
    text: `${params.replyText}${appendedNotice}`,
    appendedNotice,
  };
}

export async function runGenieTurn(params: {
  auth: AuthContext;
  message: string;
  conversationId?: string;
  action?: GenieUiAction;
  idempotencyKey?: string;
  abortSignal?: AbortSignal;
  callbacks?: GenieStreamCallbacks;
  now?: Date;
}): Promise<GenieTurnResult> {
  const startMs = Date.now();
  const { auth, message, conversationId, action, idempotencyKey, abortSignal, callbacks } =
    params;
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

  const conversation = await getOrCreateConversation(auth.userId, conversationId);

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

  // Persist user message immediately
  await prisma.conversationMessage.create({
    data: {
      conversationId: conversation.id,
      role: 'user',
      content: effectiveUserText,
      metadata: action ? { uiAction: action } : undefined,
    },
  });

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

      const reply = `High-value approval recorded for your ₹${pendingConfirmation.subtotal} order at ${pendingConfirmation.restaurantName}. Please confirm final placement to submit the order now.`;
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

      const reply = `Your order **${order.orderId}** from **${order.restaurantName}** is confirmed!\n\n- **Total**: ₹${order.subtotal}\n- **Estimated delivery**: ${order.estimatedEtaMinutes} minutes\n- **Status**: ${order.status}\n\nYou can track live updates or cancel while it is still PLACED or ACCEPTED.`;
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

  // LLM Tool-Calling Orchestration
  const [recentOrders, memorySummary] = await Promise.all([
    loadUserPreferenceMemory(auth.userId),
    getUserPreferenceSummary(auth),
  ]);
  const prevContext =
    conversation.context && typeof conversation.context === 'object'
      ? (conversation.context as { activeConstraints?: import('@twiggy/shared').TurnConstraints })
      : {};
  const normalizedConstraints = extractNormalizedFoodConstraints(effectiveUserText);
  const currentTurnConstraints = {
    ...(normalizedConstraints.vegOnly ? { vegOnly: true } : {}),
    ...(normalizedConstraints.jainFriendly ? { jainFriendly: true } : {}),
    excludedAllergens: normalizedConstraints.excludedAllergens,
    excludedIngredients: normalizedConstraints.excludedIngredients,
    maxTotalBudgetInr: normalizedConstraints.maxPriceInr,
  };
  const hasNewTurnConstraint =
    Boolean(currentTurnConstraints.vegOnly) ||
    Boolean(currentTurnConstraints.jainFriendly) ||
    currentTurnConstraints.excludedAllergens.length > 0 ||
    currentTurnConstraints.excludedIngredients.length > 0 ||
    currentTurnConstraints.maxTotalBudgetInr !== null;
  const activeTurnConstraints = mergeTighterTurnConstraints(
    initialCart.items.length > 0 ? prevContext.activeConstraints : undefined,
    hasNewTurnConstraint ? currentTurnConstraints : undefined,
  );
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
    canPlaceOrderThisTurn: false,
  });

  const allTools = createGenieTools({
    auth,
    canPlaceOrderThisTurn: false,
    turnConstraints: activeTurnConstraints,
    onToolStart: (trace) => {
      callbacks?.onPhaseChange?.({
        phase: trace.toolName,
        label: trace.phase ?? `Running ${trace.toolName}`,
      });
      callbacks?.onToolStart?.(trace);
    },
    onToolTrace: (trace) => {
      toolTraces.push(trace);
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
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    }));
  historyMessages.push({ role: 'user', content: effectiveUserText });

  const { model: primaryModel, config: primaryConfig } = createLanguageModel();
  const timeoutSignal = AbortSignal.timeout(45_000);
  const combinedSignal = abortSignal
    ? AbortSignal.any([timeoutSignal, abortSignal])
    : timeoutSignal;

  const attemptCandidates: Array<{ model: typeof primaryModel; config: LlmConfig }> = [
    { model: primaryModel, config: primaryConfig },
  ];
  const fallbackConfig = resolveFallbackLlmConfig(primaryConfig);
  if (fallbackConfig) {
    attemptCandidates.push(createLanguageModelFromConfig(fallbackConfig));
  }

  let activeConfig = primaryConfig;
  let replyText = '';
  let ttftMs: number | undefined;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let lastClassified: ReturnType<typeof classifyLlmError> | null = null;
  let succeeded = false;

  for (let i = 0; i < attemptCandidates.length; i += 1) {
    const candidate = attemptCandidates[i]!;
    activeConfig = candidate.config;
    if (i > 0) {
      callbacks?.onPhaseChange?.({
        phase: 'fallback',
        label: `Primary quota unavailable — using configured fallback ${candidate.config.provider}/${candidate.config.modelName}`,
      });
    }

    try {
      const streamResult = streamText({
        model: candidate.model,
        system: systemPrompt,
        messages: historyMessages,
        tools: activeTools,
        stopWhen: stepCountIs(8),
        temperature: 0.2,
        // Disable blind SDK retries so exhausted daily quotas fail fast and preserve user state
        maxRetries: 0,
        abortSignal: combinedSignal,
      });

      replyText = '';
      ttftMs = undefined;
      for await (const part of streamResult.fullStream) {
        if (part.type === 'text-delta') {
          if (ttftMs === undefined) {
            ttftMs = Date.now() - startMs;
            callbacks?.onPhaseChange?.({
              phase: 'responding',
              label: 'Streaming response',
            });
          }
          replyText += part.text;
          callbacks?.onTextDelta?.(part.text);
        } else if (part.type === 'error') {
          throw part.error instanceof Error
            ? part.error
            : new Error(`LLM stream error: ${String(part.error)}`);
        }
      }

      const finalUsage = await streamResult.totalUsage;
      promptTokens = finalUsage?.inputTokens ?? 0;
      completionTokens = finalUsage?.outputTokens ?? 0;
      totalTokens = finalUsage?.totalTokens ?? promptTokens + completionTokens;
      succeeded = true;
      break;
    } catch (err) {
      if (abortSignal?.aborted) {
        throw err;
      }
      const classified = classifyLlmError(err, candidate.config);
      lastClassified = classified;

      const canTryFallback =
        i + 1 < attemptCandidates.length &&
        !replyText &&
        (classified.code === 'LLM_QUOTA_EXCEEDED' ||
          classified.code === 'LLM_RATE_LIMITED' ||
          classified.code === 'LLM_UNAVAILABLE');
      if (canTryFallback) {
        continue;
      }

      throw new LlmQuotaError(classified, { cause: err });
    }
  }

  if (!succeeded) {
    throw new LlmQuotaError(
      lastClassified ?? {
        code: 'LLM_ERROR',
        statusCode: 500,
        isDailyQuota: false,
        retryable: false,
        retryAfterSeconds: null,
        userMessage: 'Genie could not reach the AI provider right now. Your conversation and cart have been preserved.',
      },
    );
  }

  const estimatedCostUsd = estimateCostUsd(
    promptTokens,
    completionTokens,
    activeConfig,
  );

  const finalCart = await viewCart(auth);
  const finalPreview = await getLatestPendingConfirmation(auth);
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

  currentState = safeTransition(currentState, targetState);
  callbacks?.onStateChange?.(currentState);

  const titleUpdate =
    conversation.messages.length === 0
      ? effectiveUserText.slice(0, 60)
      : conversation.title;

  await prisma.conversation.update({
    where: { id: conversation.id },
    data: {
      state: currentState,
      title: titleUpdate,
      context: {
        ...(conversation.context && typeof conversation.context === 'object'
          ? (conversation.context as Record<string, unknown>)
          : {}),
        activeConstraints: finalCart.items.length > 0 ? (activeTurnConstraints ?? null) : null,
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
    latencyMs: Date.now() - startMs,
    ttftMs,
  };
}
