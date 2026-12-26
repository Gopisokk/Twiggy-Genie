import { Prisma, prisma } from '@twiggy/database';
import {
  ALLERGEN_LIMITATION_NOTICE,
  computeCartHash,
  evaluateCartPolicy,
  evaluateDishPolicy,
  generateConfirmationId,
  generateOrderId,
  recordAuditEvent,
} from '@twiggy/security';
import {
  CANCELLABLE_ORDER_STATUSES,
  DEFAULT_CONFIRMATION_TTL_SECONDS,
  HIGH_VALUE_THRESHOLD_INR,
  calculateEtaMinutes,
  checkRestaurantAvailability,
  computeOrderPricing,
  type CancelOrderInput,
  type CancelOrderOutput,
  type DietType,
  type OrderOutput,
  type OrderStatus,
  type PlaceOrderInput,
  type PreviewOrderInput,
  type PreviewOrderOutput,
  type TrackOrderInput,
  type TrackOrderOutput,
  type TurnConstraints,
  type VegType,
} from '@twiggy/shared';
import type { AuthContext } from './auth-service.js';
import {
  applyTurnConstraintsToProfile,
  assertSameCityOrder,
  findExcludedIngredientMatches,
  formatCartOutput,
  mergeTighterTurnConstraints,
} from './cart-service.js';
import { getDeliveryModelConfig } from './catalog-service.js';
import { AppError } from './errors.js';
import {
  formatGroupOrderView,
  redactGroupOrderViewForBroadcast,
} from './group-order-service.js';
import { groupOrderEvents, orderEvents } from './order-events.js';
import { recomputeOrderDerivedPreferences } from './preference-service.js';

function getConfirmationTtlMs(): number {
  const seconds = Number(
    process.env.CONFIRMATION_TTL_SECONDS ?? DEFAULT_CONFIRMATION_TTL_SECONDS,
  );
  const safeSeconds =
    Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_CONFIRMATION_TTL_SECONDS;
  return safeSeconds * 1000;
}

function getOrderSimStepMs(): number {
  const ms = Number(process.env.ORDER_SIM_STEP_MS ?? 15000);
  return Number.isFinite(ms) && ms > 0 ? ms : 15000;
}

type OrderWithRelations = Prisma.OrderGetPayload<{
  include: {
    restaurant: true;
    items: {
      include: {
        dish: true;
      };
    };
    history: true;
  };
}>;

export function formatOrderOutput(order: OrderWithRelations): OrderOutput {
  const addrSnapshot = (order.deliveryAddressSnapshot ?? {}) as {
    city?: string;
    address?: string | null;
  };
  const pricing = computeOrderPricing(order.subtotal);

  return {
    orderId: order.id,
    status: order.status as OrderStatus,
    restaurantId: order.restaurant.originalId,
    restaurantName: order.restaurant.name,
    items: order.items.map((item) => ({
      dishId: item.dishOriginalId,
      dishName: item.dishName,
      restaurantId: order.restaurant.originalId,
      restaurantName: order.restaurant.name,
      vegType: item.dish.vegType as VegType,
      jainFriendly: item.dish.jainFriendly,
      spiceLevel: item.dish.spiceLevel,
      allergens: item.dish.allergens,
      unitPrice: item.unitPrice,
      quantity: item.quantity,
      lineTotal: item.unitPrice * item.quantity,
      prepMinutes: item.dish.prepMinutes,
    })),
    subtotal: order.subtotal,
    deliveryFee: pricing.deliveryFee,
    taxRatePercent: pricing.taxRatePercent,
    taxAmount: pricing.taxAmount,
    totalPayable: pricing.totalPayable,
    estimatedEtaMinutes: order.estimatedEtaMinutes,
    deliveryCity: addrSnapshot.city ?? 'Unknown',
    deliveryAddress: addrSnapshot.address ?? null,
    history: [...order.history]
      .sort((a, b) => a.seq - b.seq || a.createdAt.getTime() - b.createdAt.getTime())
      .map((evt) => ({
        seq: evt.seq,
        status: evt.status as OrderStatus,
        note: evt.note,
        timestamp: evt.createdAt.toISOString(),
      })),
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
  };
}

export async function previewOrder(
  auth: AuthContext,
  input: PreviewOrderInput = { enforceBudget: true },
  now: Date = new Date(),
  options: {
    constraints?: TurnConstraints;
    tx?: Prisma.TransactionClient;
    afterCommit?: Array<() => void>;
  } = {},
): Promise<PreviewOrderOutput> {
  const deliveryCfg = getDeliveryModelConfig();

  const runInTx = async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${auth.userId} FOR UPDATE`;
    const cart = await tx.cart.findFirst({
      where: { userId: auth.userId, status: 'ACTIVE' },
      orderBy: { updatedAt: 'desc' },
      include: {
        restaurant: true,
        items: {
          include: {
            dish: { include: { restaurant: true } },
          },
        },
      },
    });

    if (!cart || cart.items.length === 0 || !cart.restaurant) {
      throw new AppError(
        'EMPTY_CART',
        400,
        'Your cart is empty. Add items before requesting an order preview.',
      );
    }

    await tx.$queryRaw`SELECT id FROM carts WHERE id = ${cart.id} FOR UPDATE`;

    // Finding 4: Reject cross-city previews
    await assertSameCityOrder(
      auth.userId,
      auth.profile.city,
      cart.restaurant.city,
      cart.restaurant.name,
      cart.restaurant.originalId,
    );

    const availability = checkRestaurantAvailability(
      cart.restaurant.isOpen,
      cart.restaurant.openingHours,
      now,
    );
    if (!availability.available) {
      throw new AppError(
        'RESTAURANT_CLOSED',
        409,
        `Cannot preview order for "${cart.restaurant.name}": ${availability.reason}`,
      );
    }

    // Finding 3: Re-validate active turn constraints alongside user profile
    const effectiveProfile = applyTurnConstraintsToProfile(
      auth.profile,
      options.constraints,
    );
    for (const item of cart.items) {
      const ingHits = findExcludedIngredientMatches(
        item.dish.name,
        options.constraints?.excludedIngredients,
      );
      if (ingHits.length > 0) {
        throw new AppError(
          'POLICY_VIOLATION',
          422,
          `"${item.dish.name}" matches your excluded ingredient(s): ${ingHits.join(', ')}.`,
        );
      }
    }

    const policyEval = evaluateCartPolicy(
      effectiveProfile,
      cart.items.map((item) => ({
        dish: {
          id: item.dish.originalId,
          name: item.dish.name,
          vegType: item.dish.vegType as VegType,
          jainFriendly: item.dish.jainFriendly,
          allergens: item.dish.allergens,
          price: item.dish.price,
        },
        quantity: item.quantity,
      })),
      {
        enforceProfileBudget:
          input.enforceBudget !== false ||
          options.constraints?.maxTotalBudgetInr !== undefined,
      },
    );

    if (!policyEval.allowed) {
      const reason =
        policyEval.budgetReason ??
        policyEval.itemViolations.flatMap((v) => v.reasons).join(' ');
      throw new AppError(
        policyEval.budgetViolation ? 'BUDGET_EXCEEDED' : 'POLICY_VIOLATION',
        422,
        reason,
      );
    }

    const formattedCart = formatCartOutput(auth, cart);
    const maxPrep = Math.max(...cart.items.map((i) => i.dish.prepMinutes));
    const eta = calculateEtaMinutes({
      prepMinutes: maxPrep,
      restaurantLat: cart.restaurant.latitude,
      restaurantLng: cart.restaurant.longitude,
      deliveryLat: auth.profile.latitude,
      deliveryLng: auth.profile.longitude,
      speedKmh: deliveryCfg.speedKmh,
      dispatchOverheadMinutes: deliveryCfg.dispatchOverheadMinutes,
    });

    const cartHash = computeCartHash({
      userId: auth.userId,
      cartId: cart.id,
      cartVersion: cart.version,
      restaurantId: cart.restaurant.originalId,
      subtotal: formattedCart.subtotal,
      deliveryCity: auth.profile.city,
      deliveryAddress: auth.profile.address,
      deliveryLat: auth.profile.latitude,
      deliveryLng: auth.profile.longitude,
      items: formattedCart.items.map((item) => ({
        dishId: item.dishId,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
      })),
    });

    const requiresHighValueApproval =
      formattedCart.subtotal > HIGH_VALUE_THRESHOLD_INR;
    const confirmationId = generateConfirmationId();
    const expiresAt = new Date(now.getTime() + getConfirmationTtlMs());

    await tx.orderConfirmation.create({
      data: {
        id: confirmationId,
        userId: auth.userId,
        cartId: cart.id,
        cartVersion: cart.version,
        cartHash,
        subtotal: formattedCart.subtotal,
        estimatedEtaMinutes: eta.totalEtaMinutes,
        approvalLevel: requiresHighValueApproval ? 'HIGH_VALUE_REQUIRED' : 'STANDARD',
        expiresAt,
        orderSnapshot: {
          restaurantId: cart.restaurant.originalId,
          restaurantName: cart.restaurant.name,
          items: formattedCart.items,
          subtotal: formattedCart.subtotal,
          estimatedEtaMinutes: eta.totalEtaMinutes,
          deliveryCity: auth.profile.city,
          deliveryAddress: auth.profile.address,
          coordinateSource: auth.profile.coordinateSource,
          etaAccuracy: auth.profile.etaAccuracy,
          ...(options.constraints ? { constraints: options.constraints } : {}),
        },
      },
    });

    return {
      confirmationId,
      cartId: cart.id,
      cartVersion: cart.version,
      restaurantId: cart.restaurant.originalId,
      restaurantName: cart.restaurant.name,
      items: formattedCart.items,
      subtotal: formattedCart.subtotal,
      estimatedEtaMinutes: eta.totalEtaMinutes,
      requiresHighValueApproval,
      expiresAt,
    };
  };

  const result = options.tx ? await runInTx(options.tx) : await prisma.$transaction(runInTx);

  const emit = () => {
    void recordAuditEvent({
      userId: auth.userId,
      action: 'ORDER_PREVIEW_CREATED',
      resourceId: result.confirmationId,
      outcome: 'ALLOWED',
      details: {
        subtotal: result.subtotal,
        cartVersion: result.cartVersion,
        requiresHighValueApproval: result.requiresHighValueApproval,
      },
    });
  };
  if (options.tx && options.afterCommit) {
    options.afterCommit.push(emit);
  } else if (!options.tx) {
    await recordAuditEvent({
      userId: auth.userId,
      action: 'ORDER_PREVIEW_CREATED',
      resourceId: result.confirmationId,
      outcome: 'ALLOWED',
      details: {
        subtotal: result.subtotal,
        cartVersion: result.cartVersion,
        requiresHighValueApproval: result.requiresHighValueApproval,
      },
    });
  }

  const previewPricing = computeOrderPricing(result.subtotal);
  return {
    confirmationId: result.confirmationId,
    cartId: result.cartId,
    cartVersion: result.cartVersion,
    restaurantId: result.restaurantId,
    restaurantName: result.restaurantName,
    items: result.items,
    subtotal: result.subtotal,
    deliveryFee: previewPricing.deliveryFee,
    taxRatePercent: previewPricing.taxRatePercent,
    taxAmount: previewPricing.taxAmount,
    totalPayable: previewPricing.totalPayable,
    estimatedEtaMinutes: result.estimatedEtaMinutes,
    deliveryCity: auth.profile.city,
    deliveryAddress: auth.profile.address,
    deliveryCoordinates: {
      lat: auth.profile.latitude,
      lng: auth.profile.longitude,
      isCityCentreFallback: auth.profile.isCityCentreFallback,
      coordinateSource: auth.profile.coordinateSource,
      etaAccuracy: auth.profile.etaAccuracy,
    },
    requiresHighValueApproval: result.requiresHighValueApproval,
    highValueThresholdInr: HIGH_VALUE_THRESHOLD_INR,
    highValueApproved: false,
    expiresAt: result.expiresAt.toISOString(),
    message: result.requiresHighValueApproval
      ? `Order subtotal ₹${result.subtotal} (total payable ₹${previewPricing.totalPayable} incl. ₹${previewPricing.deliveryFee} delivery + ₹${previewPricing.taxAmount} GST) exceeds ₹${HIGH_VALUE_THRESHOLD_INR}. Explicit secondary user approval is required before placing this order.`
      : `Order preview ready: subtotal ₹${result.subtotal} + delivery ₹${previewPricing.deliveryFee} + GST (${previewPricing.taxRatePercent}%) ₹${previewPricing.taxAmount} = ₹${previewPricing.totalPayable}. Explicit user confirmation is required to place this order.`,
    allergenNotice: ALLERGEN_LIMITATION_NOTICE,
  };
}

export async function approveHighValueConfirmation(
  auth: AuthContext,
  confirmationId: string,
  method: 'EXPLICIT_USER_BUTTON' | 'EXPLICIT_USER_MESSAGE' | 'MCP_ELICITATION',
  now: Date = new Date(),
): Promise<{
  confirmationId: string;
  approvalLevel: string;
  highValueApprovedAt: string;
}> {
  const confirmation = await prisma.orderConfirmation.findUnique({
    where: { id: confirmationId },
  });

  if (!confirmation) {
    throw new AppError('CONFIRMATION_INVALID', 404, 'Confirmation ID not found.');
  }
  if (confirmation.userId !== auth.userId) {
    await recordAuditEvent({
      userId: auth.userId,
      action: 'HIGH_VALUE_APPROVAL_CROSS_USER',
      resourceId: confirmationId,
      outcome: 'DENIED',
    });
    throw new AppError('FORBIDDEN', 403, 'You do not own this confirmation.');
  }
  if (confirmation.consumedAt !== null) {
    throw new AppError('CONFIRMATION_ALREADY_USED', 409, 'Confirmation has already been used.');
  }
  if (confirmation.expiresAt.getTime() <= now.getTime()) {
    throw new AppError('CONFIRMATION_EXPIRED', 410, 'Confirmation has expired.');
  }

  const cart = await prisma.cart.findUnique({
    where: { id: confirmation.cartId },
    include: {
      restaurant: true,
      items: { include: { dish: { include: { restaurant: true } } } },
    },
  });

  if (
    !cart ||
    (cart.status !== 'ACTIVE' && cart.status !== 'GROUP_CHECKOUT') ||
    cart.version !== confirmation.cartVersion ||
    !cart.restaurant
  ) {
    throw new AppError(
      'CART_MODIFIED',
      409,
      'Cart was modified after preview. Please request a fresh preview.',
    );
  }

  const formattedCart = formatCartOutput(auth, cart);
  const currentHash = computeCartHash({
    userId: auth.userId,
    cartId: cart.id,
    cartVersion: cart.version,
    restaurantId: cart.restaurant.originalId,
    subtotal: formattedCart.subtotal,
    deliveryCity: auth.profile.city,
    deliveryAddress: auth.profile.address,
    deliveryLat: auth.profile.latitude,
    deliveryLng: auth.profile.longitude,
    items: formattedCart.items.map((item) => ({
      dishId: item.dishId,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
    })),
  });

  if (currentHash !== confirmation.cartHash) {
    throw new AppError(
      'CART_OR_PROFILE_MODIFIED',
      409,
      'Cart or delivery profile changed since preview. Please request a fresh preview.',
    );
  }

  const updated = await prisma.orderConfirmation.update({
    where: { id: confirmation.id },
    data: {
      approvalLevel: 'HIGH_VALUE_APPROVED',
      highValueApprovedAt: now,
      highValueApprovalMethod: method,
    },
  });

  await recordAuditEvent({
    userId: auth.userId,
    action: 'HIGH_VALUE_ORDER_APPROVED',
    resourceId: confirmation.id,
    outcome: 'ALLOWED',
    details: { method, subtotal: confirmation.subtotal },
  });

  return {
    confirmationId: updated.id,
    approvalLevel: updated.approvalLevel,
    highValueApprovedAt: (updated.highValueApprovedAt ?? now).toISOString(),
  };
}

export async function placeOrder(
  auth: AuthContext,
  input: PlaceOrderInput,
  now: Date = new Date(),
  options: {
    enforceBudget?: boolean;
    constraints?: TurnConstraints;
    tx?: Prisma.TransactionClient;
    afterCommit?: Array<() => void>;
  } = {},
): Promise<OrderOutput> {
  const deliveryCfg = getDeliveryModelConfig();

  let deferredDeniedAudit: {
    action: string;
    resourceId: string;
    outcome: 'DENIED' | 'BLOCKED';
    details?: Record<string, unknown>;
  } | null = null;

  const runInTx = async (tx: Prisma.TransactionClient) => {
      // Lock the confirmation row exclusively so concurrent place_order requests serialize deterministically
      await tx.$queryRaw`SELECT id FROM order_confirmations WHERE id = ${input.confirmationId} FOR UPDATE`;
      const confirmation = await tx.orderConfirmation.findUnique({
        where: { id: input.confirmationId },
      });

      if (!confirmation) {
        deferredDeniedAudit = {
          action: 'ORDER_PLACE_INVALID_CONFIRMATION',
          resourceId: input.confirmationId,
          outcome: 'DENIED',
        };
        throw new AppError(
          'CONFIRMATION_INVALID',
          400,
          'Invalid confirmationId. Call preview_order first to obtain a valid confirmationId.',
        );
      }

      if (confirmation.userId !== auth.userId) {
        deferredDeniedAudit = {
          action: 'ORDER_PLACE_CROSS_USER_CONFIRMATION',
          resourceId: input.confirmationId,
          outcome: 'DENIED',
        };
        throw new AppError(
          'CONFIRMATION_FORBIDDEN',
          403,
          'This confirmationId belongs to a different user.',
        );
      }

      if (confirmation.consumedAt !== null) {
        deferredDeniedAudit = {
          action: 'ORDER_PLACE_REUSED_CONFIRMATION',
          resourceId: input.confirmationId,
          outcome: 'DENIED',
        };
        throw new AppError(
          'CONFIRMATION_ALREADY_USED',
          409,
          'This confirmationId has already been used.',
        );
      }

      if (confirmation.expiresAt.getTime() <= now.getTime()) {
        deferredDeniedAudit = {
          action: 'ORDER_PLACE_EXPIRED_CONFIRMATION',
          resourceId: input.confirmationId,
          outcome: 'DENIED',
        };
        throw new AppError(
          'CONFIRMATION_EXPIRED',
          410,
          'This confirmationId has expired. Please call preview_order again.',
        );
      }

      const cart = await tx.cart.findUnique({
        where: { id: confirmation.cartId },
        include: {
          restaurant: true,
          items: {
            include: {
              dish: { include: { restaurant: true } },
            },
          },
        },
      });

      if (
        !cart ||
        cart.userId !== auth.userId ||
        (cart.status !== 'ACTIVE' && cart.status !== 'GROUP_CHECKOUT') ||
        cart.items.length === 0 ||
        !cart.restaurant
      ) {
        throw new AppError(
          'CART_INVALID',
          409,
          'Associated cart is no longer active or is empty.',
        );
      }

      if (cart.version !== confirmation.cartVersion) {
        throw new AppError(
          'CART_MODIFIED',
          409,
          'Cart has been modified since preview_order was called. Request a new preview_order.',
        );
      }

      const formattedCart = formatCartOutput(auth, cart);
      const liveHash = computeCartHash({
        userId: auth.userId,
        cartId: cart.id,
        cartVersion: cart.version,
        restaurantId: cart.restaurant.originalId,
        subtotal: formattedCart.subtotal,
        deliveryCity: auth.profile.city,
        deliveryAddress: auth.profile.address,
        deliveryLat: auth.profile.latitude,
        deliveryLng: auth.profile.longitude,
        items: formattedCart.items.map((item) => ({
          dishId: item.dishId,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
        })),
      });

      if (liveHash !== confirmation.cartHash) {
        throw new AppError(
          'CART_OR_PROFILE_MODIFIED',
          409,
          'Cart items, prices, or delivery address changed since preview_order. Request a new preview_order.',
        );
      }

      const availability = checkRestaurantAvailability(
        cart.restaurant.isOpen,
        cart.restaurant.openingHours,
        now,
      );
      if (!availability.available) {
        throw new AppError(
          'RESTAURANT_CLOSED',
          409,
          `Cannot place order with "${cart.restaurant.name}": ${availability.reason}`,
        );
      }

      // Finding 4: Reject cross-city order placement even if profile changed
      await assertSameCityOrder(
        auth.userId,
        auth.profile.city,
        cart.restaurant.city,
        cart.restaurant.name,
        cart.restaurant.originalId,
      );

      if (cart.status === 'GROUP_CHECKOUT') {
        const group = await tx.groupOrder.findFirst({
          where: { confirmationId: confirmation.id, organizerId: auth.userId },
          include: {
            participants: true,
            items: {
              include: {
                dish: true,
                participant: true,
              },
            },
          },
        });
        if (!group || group.revokedAt !== null || group.status === 'CANCELLED') {
          throw new AppError('GROUP_REVOKED', 403, 'Associated group order is revoked or invalid.');
        }
        if (group.expiresAt.getTime() <= now.getTime()) {
          throw new AppError('GROUP_EXPIRED', 410, 'Associated group order has expired.');
        }
        for (const gi of group.items) {
          const consumers = gi.isShared
            ? gi.sharedWithParticipantIds.length > 0
              ? group.participants.filter((p) => gi.sharedWithParticipantIds.includes(p.id))
              : group.participants
            : [gi.participant];
          for (const consumer of consumers) {
            const check = evaluateDishPolicy(
              { diet: consumer.diet as DietType, allergens: consumer.allergens },
              {
                id: gi.dish.originalId,
                name: gi.dish.name,
                vegType: gi.dish.vegType as VegType,
                jainFriendly: gi.dish.jainFriendly,
                allergens: gi.dish.allergens,
                price: gi.dish.price,
              },
            );
            if (!check.allowed) {
              throw new AppError(
                'GROUP_POLICY_CONFLICT',
                422,
                `${gi.dish.name} violates ${consumer.displayName}'s profile: ${check.reasons.join(' ')}`,
              );
            }
          }
        }
      } else {
        // Finding 3: Enforce both preview-bound constraints and current-turn constraints
        const snapshotConstraints = (
          (confirmation.orderSnapshot ?? {}) as { constraints?: TurnConstraints }
        ).constraints;
        const effectiveConstraints = mergeTighterTurnConstraints(
          snapshotConstraints,
          options.constraints,
        );
        const effectiveProfile = applyTurnConstraintsToProfile(
          auth.profile,
          effectiveConstraints,
        );
        for (const item of cart.items) {
          const ingHits = findExcludedIngredientMatches(
            item.dish.name,
            effectiveConstraints?.excludedIngredients,
          );
          if (ingHits.length > 0) {
            throw new AppError(
              'POLICY_VIOLATION',
              422,
              `"${item.dish.name}" matches your excluded ingredient(s): ${ingHits.join(', ')}.`,
            );
          }
        }
        const policyEval = evaluateCartPolicy(
          effectiveProfile,
          cart.items.map((item) => ({
            dish: {
              id: item.dish.originalId,
              name: item.dish.name,
              vegType: item.dish.vegType as VegType,
              jainFriendly: item.dish.jainFriendly,
              allergens: item.dish.allergens,
              price: item.dish.price,
            },
            quantity: item.quantity,
          })),
          {
            enforceProfileBudget:
              options.enforceBudget !== false ||
              effectiveConstraints?.maxTotalBudgetInr !== undefined,
          },
        );

        if (!policyEval.allowed) {
          const message =
            policyEval.budgetReason ??
            policyEval.itemViolations.flatMap((v) => v.reasons).join(' ');
          throw new AppError(
            policyEval.budgetViolation ? 'BUDGET_EXCEEDED' : 'POLICY_VIOLATION',
            422,
            message,
          );
        }
      }

      if (
        formattedCart.subtotal > HIGH_VALUE_THRESHOLD_INR &&
        confirmation.approvalLevel !== 'HIGH_VALUE_APPROVED'
      ) {
        deferredDeniedAudit = {
          action: 'ORDER_PLACE_BLOCKED_HIGH_VALUE',
          resourceId: confirmation.id,
          outcome: 'BLOCKED',
          details: { subtotal: formattedCart.subtotal },
        };
        throw new AppError(
          'HIGH_VALUE_APPROVAL_REQUIRED',
          409,
          `Order subtotal ₹${formattedCart.subtotal} exceeds ₹${HIGH_VALUE_THRESHOLD_INR} and requires explicit secondary user approval before placement.`,
        );
      }

      // Atomic conditional consume prevents concurrent double-placement
      const consumeResult = await tx.orderConfirmation.updateMany({
        where: {
          id: confirmation.id,
          userId: auth.userId,
          consumedAt: null,
          cartVersion: cart.version,
          expiresAt: { gt: now },
        },
        data: {
          consumedAt: now,
        },
      });

      if (consumeResult.count !== 1) {
        throw new AppError(
          'CONFIRMATION_CONCURRENT_CONFLICT',
          409,
          'Confirmation could not be consumed atomically. Please refresh preview.',
        );
      }

      const maxPrep = Math.max(...cart.items.map((i) => i.dish.prepMinutes));
      const eta = calculateEtaMinutes({
        prepMinutes: maxPrep,
        restaurantLat: cart.restaurant.latitude,
        restaurantLng: cart.restaurant.longitude,
        deliveryLat: auth.profile.latitude,
        deliveryLng: auth.profile.longitude,
        speedKmh: deliveryCfg.speedKmh,
        dispatchOverheadMinutes: deliveryCfg.dispatchOverheadMinutes,
      });

      const orderId = generateOrderId();
      const nextTransitionAt = new Date(now.getTime() + getOrderSimStepMs());

      const order = await tx.order.create({
        data: {
          id: orderId,
          userId: auth.userId,
          restaurantId: cart.restaurant.id,
          confirmationId: confirmation.id,
          status: 'PLACED',
          subtotal: formattedCart.subtotal,
          estimatedEtaMinutes: eta.totalEtaMinutes,
          nextTransitionAt,
          deliveryAddressSnapshot: {
            city: auth.profile.city,
            address: auth.profile.address,
            latitude: auth.profile.latitude,
            longitude: auth.profile.longitude,
            isCityCentreFallback: auth.profile.isCityCentreFallback,
          },
          items: {
            create: cart.items.map((item) => ({
              dishId: item.dish.id,
              dishOriginalId: item.dish.originalId,
              dishName: item.dish.name,
              quantity: item.quantity,
              unitPrice: item.dish.price,
            })),
          },
          history: {
            create: {
              status: 'PLACED',
              note: 'Order placed and awaiting restaurant acceptance.',
              createdAt: now,
            },
          },
        },
        include: {
          restaurant: true,
          items: { include: { dish: true } },
          history: true,
        },
      });

      await tx.cart.update({
        where: { id: cart.id },
        data: {
          status: 'CHECKED_OUT',
          version: { increment: 1 },
        },
      });

      let updatedGroupView: ReturnType<typeof formatGroupOrderView> | null = null;
      if (cart.status === 'GROUP_CHECKOUT') {
        const matchingGroup = await tx.groupOrder.findFirst({
          where: { confirmationId: confirmation.id, organizerId: auth.userId },
        });
        if (matchingGroup) {
          await tx.groupOrder.update({
            where: { id: matchingGroup.id },
            data: {
              status: 'PLACED',
              placedOrderId: order.id,
              version: { increment: 1 },
            },
          });
          await tx.groupOrderEvent.create({
            data: {
              groupOrderId: matchingGroup.id,
              actorId: auth.userId,
              eventType: 'PLACED',
              metadata: { orderId: order.id, subtotal: order.subtotal },
            },
          });
          const fullGroup = await tx.groupOrder.findUniqueOrThrow({
            where: { id: matchingGroup.id },
            include: {
              restaurant: true,
              participants: { orderBy: { joinedAt: 'asc' } },
              items: {
                include: {
                  dish: { include: { restaurant: true } },
                  participant: true,
                },
                orderBy: { createdAt: 'asc' },
              },
              events: { orderBy: { seq: 'asc' } },
            },
          });
          updatedGroupView = formatGroupOrderView(fullGroup);
        }
      }

      return { order, updatedGroupView };
  };

  let placed: Awaited<ReturnType<typeof runInTx>>;
  try {
    placed = options.tx
      ? await runInTx(options.tx)
      : await prisma.$transaction(runInTx, { maxWait: 10000, timeout: 15000 });
  } catch (err) {
    // Emit denied/blocked audit strictly AFTER the transaction releases its pooled DB connection
    // to eliminate pool-starvation self-deadlock (P2024) on constrained pools (e.g. 2-vCPU CI).
    if (deferredDeniedAudit) {
      const evt = deferredDeniedAudit as {
        action: string;
        resourceId: string;
        outcome: 'DENIED' | 'BLOCKED';
        details?: Record<string, unknown>;
      };
      if (options.tx) {
        void recordAuditEvent({
          userId: auth.userId,
          action: evt.action,
          resourceId: evt.resourceId,
          outcome: evt.outcome,
          details: evt.details,
        });
      } else {
        await recordAuditEvent({
          userId: auth.userId,
          action: evt.action,
          resourceId: evt.resourceId,
          outcome: evt.outcome,
          details: evt.details,
        });
      }
    }
    throw err;
  }

  const formatted = formatOrderOutput(placed.order);
  const emit = () => {
    void recordAuditEvent({
      userId: auth.userId,
      action: 'ORDER_PLACED',
      resourceId: placed.order.id,
      outcome: 'ALLOWED',
      details: {
        subtotal: placed.order.subtotal,
        restaurantId: placed.order.restaurant.originalId,
      },
    });
    orderEvents.emitOrderUpdate({ userId: auth.userId, order: formatted });
    if (placed.updatedGroupView) {
      groupOrderEvents.emitGroupUpdate(
        placed.updatedGroupView.id,
        redactGroupOrderViewForBroadcast(placed.updatedGroupView),
      );
    }
    void recomputeOrderDerivedPreferences(auth.userId).catch(() => {});
  };
  if (options.tx && options.afterCommit) {
    options.afterCommit.push(emit);
  } else if (!options.tx) {
    await recordAuditEvent({
      userId: auth.userId,
      action: 'ORDER_PLACED',
      resourceId: placed.order.id,
      outcome: 'ALLOWED',
      details: {
        subtotal: placed.order.subtotal,
        restaurantId: placed.order.restaurant.originalId,
      },
    });
    orderEvents.emitOrderUpdate({ userId: auth.userId, order: formatted });
    if (placed.updatedGroupView) {
      groupOrderEvents.emitGroupUpdate(
        placed.updatedGroupView.id,
        redactGroupOrderViewForBroadcast(placed.updatedGroupView),
      );
    }
    void recomputeOrderDerivedPreferences(auth.userId).catch(() => {});
  }
  return formatted;
}

export async function trackOrder(
  auth: AuthContext,
  input: TrackOrderInput = {},
): Promise<TrackOrderOutput> {
  if (input.orderId) {
    const order = await prisma.order.findFirst({
      where: {
        id: input.orderId,
        userId: auth.userId,
      },
      include: {
        restaurant: true,
        items: { include: { dish: true } },
        history: true,
      },
    });

    if (!order) {
      throw new AppError(
        'ORDER_NOT_FOUND',
        404,
        `Order "${input.orderId}" was not found for your account.`,
      );
    }

    return { orders: [formatOrderOutput(order)] };
  }

  const orders = await prisma.order.findMany({
    where: { userId: auth.userId },
    orderBy: { createdAt: 'desc' },
    take: 10,
    include: {
      restaurant: true,
      items: { include: { dish: true } },
      history: true,
    },
  });

  return { orders: orders.map(formatOrderOutput) };
}

export async function cancelOrder(
  auth: AuthContext,
  input: CancelOrderInput,
  now: Date = new Date(),
  options: { tx?: Prisma.TransactionClient; afterCommit?: Array<() => void> } = {},
): Promise<CancelOrderOutput> {
  const runInTx = async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${input.orderId} FOR UPDATE`;
      const order = await tx.order.findFirst({
        where: {
          id: input.orderId,
          userId: auth.userId,
        },
      });

      if (!order) {
        throw new AppError(
          'ORDER_NOT_FOUND',
          404,
          `Order "${input.orderId}" was not found for your account.`,
        );
      }

      if (!CANCELLABLE_ORDER_STATUSES.has(order.status as OrderStatus)) {
        throw new AppError(
          'ORDER_NOT_CANCELLABLE',
          409,
          `Order "${order.id}" is in status "${order.status}" and can no longer be cancelled (allowed only in PLACED or ACCEPTED).`,
        );
      }

      const guard = await tx.order.updateMany({
        where: {
          id: order.id,
          userId: auth.userId,
          status: { in: ['PLACED', 'ACCEPTED'] },
        },
        data: {
          status: 'CANCELLED',
          nextTransitionAt: null,
          updatedAt: now,
        },
      });

      if (guard.count !== 1) {
        throw new AppError(
          'ORDER_NOT_CANCELLABLE',
          409,
          'Order status changed concurrently and can no longer be cancelled.',
        );
      }

      await tx.orderStatusEvent.create({
        data: {
          orderId: order.id,
          status: 'CANCELLED',
          note: input.reason
            ? `Cancelled by user: ${input.reason}`
            : 'Cancelled by user.',
          createdAt: now,
        },
      });

      return tx.order.findUniqueOrThrow({
        where: { id: order.id },
        include: {
          restaurant: true,
          items: { include: { dish: true } },
          history: true,
        },
      });
  };

  const updated = options.tx ? await runInTx(options.tx) : await prisma.$transaction(runInTx);

  const formattedCancelled = formatOrderOutput(updated);
  const emit = () => {
    void recordAuditEvent({
      userId: auth.userId,
      action: 'ORDER_CANCELLED',
      resourceId: updated.id,
      outcome: 'ALLOWED',
    });
    orderEvents.emitOrderUpdate({ userId: auth.userId, order: formattedCancelled });
  };
  if (options.tx && options.afterCommit) {
    options.afterCommit.push(emit);
  } else if (!options.tx) {
    await recordAuditEvent({
      userId: auth.userId,
      action: 'ORDER_CANCELLED',
      resourceId: updated.id,
      outcome: 'ALLOWED',
    });
    orderEvents.emitOrderUpdate({ userId: auth.userId, order: formattedCancelled });
  }

  return {
    order: formattedCancelled,
    cancelled: true,
    message: `Order ${updated.id} has been cancelled.`,
  };
}

export async function getMissedOrderEvents(
  auth: AuthContext,
  sinceSeq: number,
  orderId?: string,
): Promise<Array<{ seq: number; order: OrderOutput }>> {
  if (orderId) {
    const owned = await prisma.order.findFirst({
      where: { id: orderId, userId: auth.userId },
      select: { id: true },
    });
    if (!owned) {
      throw new AppError(
        'ORDER_NOT_FOUND',
        404,
        `Order "${orderId}" was not found for your account.`,
      );
    }
  }

  const events = await prisma.orderStatusEvent.findMany({
    where: {
      seq: { gt: sinceSeq },
      order: {
        userId: auth.userId,
        ...(orderId ? { id: orderId } : {}),
      },
    },
    orderBy: { seq: 'asc' },
    take: 50,
    include: {
      order: {
        include: {
          restaurant: true,
          items: { include: { dish: true } },
          history: true,
        },
      },
    },
  });

  return events.map((evt) => ({
    seq: evt.seq,
    order: formatOrderOutput(evt.order),
  }));
}

export async function getLatestPendingConfirmation(
  auth: AuthContext,
  now: Date = new Date(),
): Promise<PreviewOrderOutput | null> {
  const cart = await prisma.cart.findFirst({
    where: { userId: auth.userId, status: 'ACTIVE' },
  });
  if (!cart) {
    return null;
  }

  const conf = await prisma.orderConfirmation.findFirst({
    where: {
      userId: auth.userId,
      cartId: cart.id,
      cartVersion: cart.version,
      consumedAt: null,
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: 'desc' },
  });
  if (!conf) {
    return null;
  }

  const snap = conf.orderSnapshot as {
    restaurantId: string;
    restaurantName: string;
    items: PreviewOrderOutput['items'];
    subtotal: number;
    estimatedEtaMinutes: number;
    deliveryCity: string;
    deliveryAddress: string | null;
  };

  const requiresHighValue = conf.subtotal > HIGH_VALUE_THRESHOLD_INR;
  const pricing = computeOrderPricing(conf.subtotal);

  return {
    confirmationId: conf.id,
    cartId: conf.cartId,
    cartVersion: conf.cartVersion,
    restaurantId: snap.restaurantId,
    restaurantName: snap.restaurantName,
    items: snap.items,
    subtotal: conf.subtotal,
    deliveryFee: pricing.deliveryFee,
    taxRatePercent: pricing.taxRatePercent,
    taxAmount: pricing.taxAmount,
    totalPayable: pricing.totalPayable,
    estimatedEtaMinutes: conf.estimatedEtaMinutes,
    deliveryCity: snap.deliveryCity,
    deliveryAddress: snap.deliveryAddress,
    deliveryCoordinates: {
      lat: auth.profile.latitude,
      lng: auth.profile.longitude,
      isCityCentreFallback: auth.profile.isCityCentreFallback,
      coordinateSource: auth.profile.coordinateSource,
      etaAccuracy: auth.profile.etaAccuracy,
    },
    requiresHighValueApproval: requiresHighValue,
    highValueThresholdInr: HIGH_VALUE_THRESHOLD_INR,
    highValueApproved: conf.approvalLevel === 'HIGH_VALUE_APPROVED',
    expiresAt: conf.expiresAt.toISOString(),
    message:
      requiresHighValue && conf.approvalLevel !== 'HIGH_VALUE_APPROVED'
        ? `Order subtotal ₹${conf.subtotal} (total payable ₹${pricing.totalPayable} incl. ₹${pricing.deliveryFee} delivery + ₹${pricing.taxAmount} GST) requires high-value secondary approval before placing.`
        : `Confirmation active (subtotal ₹${conf.subtotal} + ₹${pricing.deliveryFee} delivery + ₹${pricing.taxAmount} GST = ₹${pricing.totalPayable}) and ready to place.`,
    allergenNotice: ALLERGEN_LIMITATION_NOTICE,
  };
}
