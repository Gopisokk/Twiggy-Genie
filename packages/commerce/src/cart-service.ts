import { Prisma, prisma } from '@twiggy/database';
import { evaluateCartPolicy, evaluateDishPolicy, recordAuditEvent } from '@twiggy/security';
import {
  HIGH_VALUE_THRESHOLD_INR,
  calculateEtaMinutes,
  checkRestaurantAvailability,
  type AddToCartInput,
  type CartOutput,
  type UpdateCartItemInput,
  type VegType,
} from '@twiggy/shared';
import type { AuthContext } from './auth-service.js';
import { getDeliveryModelConfig } from './catalog-service.js';
import { AppError } from './errors.js';

type CartWithItems = Prisma.CartGetPayload<{
  include: {
    restaurant: true;
    items: {
      include: {
        dish: {
          include: {
            restaurant: true;
          };
        };
      };
    };
  };
}>;

export function formatCartOutput(
  auth: AuthContext,
  cart: CartWithItems,
): CartOutput {
  const deliveryCfg = getDeliveryModelConfig();
  const sortedItems = [...cart.items].sort((a, b) =>
    a.dish.originalId.localeCompare(b.dish.originalId),
  );

  let subtotal = 0;
  let itemCount = 0;
  let maxPrep = 0;

  const formattedItems = sortedItems.map((item) => {
    const unitPrice = item.dish.price;
    const lineTotal = unitPrice * item.quantity;
    subtotal += lineTotal;
    itemCount += item.quantity;
    if (item.dish.prepMinutes > maxPrep) {
      maxPrep = item.dish.prepMinutes;
    }

    return {
      dishId: item.dish.originalId,
      dishName: item.dish.name,
      restaurantId: item.dish.restaurant.originalId,
      restaurantName: item.dish.restaurant.name,
      vegType: item.dish.vegType as VegType,
      jainFriendly: item.dish.jainFriendly,
      spiceLevel: item.dish.spiceLevel,
      allergens: item.dish.allergens,
      unitPrice,
      quantity: item.quantity,
      lineTotal,
      prepMinutes: item.dish.prepMinutes,
    };
  });

  const estimatedEtaMinutes =
    cart.restaurant && formattedItems.length > 0
      ? calculateEtaMinutes({
          prepMinutes: maxPrep,
          restaurantLat: cart.restaurant.latitude,
          restaurantLng: cart.restaurant.longitude,
          deliveryLat: auth.profile.latitude,
          deliveryLng: auth.profile.longitude,
          speedKmh: deliveryCfg.speedKmh,
          dispatchOverheadMinutes: deliveryCfg.dispatchOverheadMinutes,
        }).totalEtaMinutes
      : null;

  const budgetLimit = auth.profile.defaultBudget;
  return {
    cartId: cart.id,
    version: cart.version,
    restaurantId: cart.restaurant?.originalId ?? null,
    restaurantName: cart.restaurant?.name ?? null,
    items: formattedItems,
    itemCount,
    subtotal,
    estimatedEtaMinutes,
    requiresHighValueApproval: subtotal > HIGH_VALUE_THRESHOLD_INR,
    budgetLimit,
    exceedsBudget: budgetLimit !== null && subtotal > budgetLimit,
    updatedAt: cart.updatedAt.toISOString(),
  };
}

async function fetchActiveCart(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<CartWithItems> {
  const existing = await tx.cart.findFirst({
    where: { userId, status: 'ACTIVE' },
    orderBy: { updatedAt: 'desc' },
    include: {
      restaurant: true,
      items: {
        include: {
          dish: {
            include: {
              restaurant: true,
            },
          },
        },
      },
    },
  });

  if (existing) {
    return existing;
  }

  return tx.cart.create({
    data: {
      userId,
      status: 'ACTIVE',
      version: 1,
    },
    include: {
      restaurant: true,
      items: {
        include: {
          dish: {
            include: {
              restaurant: true,
            },
          },
        },
      },
    },
  });
}

async function invalidatePendingConfirmations(
  tx: Prisma.TransactionClient,
  userId: string,
  cartId: string,
): Promise<void> {
  await tx.orderConfirmation.updateMany({
    where: {
      userId,
      cartId,
      consumedAt: null,
      expiresAt: { gt: new Date() },
    },
    data: {
      expiresAt: new Date(0),
    },
  });
}

export async function viewCart(auth: AuthContext): Promise<CartOutput> {
  const cart = await prisma.$transaction((tx) => fetchActiveCart(tx, auth.userId));
  return formatCartOutput(auth, cart);
}

export async function clearCart(auth: AuthContext): Promise<CartOutput> {
  const updated = await prisma.$transaction(async (tx) => {
    const cart = await fetchActiveCart(tx, auth.userId);
    await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
    await invalidatePendingConfirmations(tx, auth.userId, cart.id);

    return tx.cart.update({
      where: { id: cart.id },
      data: {
        restaurantId: null,
        version: { increment: 1 },
      },
      include: {
        restaurant: true,
        items: {
          include: {
            dish: { include: { restaurant: true } },
          },
        },
      },
    });
  });

  await recordAuditEvent({
    userId: auth.userId,
    action: 'CART_CLEAR',
    resourceId: updated.id,
    outcome: 'ALLOWED',
  });

  return formatCartOutput(auth, updated);
}

export async function addToCart(
  auth: AuthContext,
  input: AddToCartInput,
  now: Date = new Date(),
  options: { replaceRestaurantCart?: boolean; ignoreProfileBudget?: boolean } = {},
): Promise<CartOutput> {
  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 25) {
    throw new AppError(
      'INVALID_QUANTITY',
      400,
      'Quantity must be an integer between 1 and 25.',
    );
  }

  const dish = await prisma.dish.findFirst({
    where: {
      OR: [
        { originalId: { equals: input.dishId, mode: 'insensitive' } },
        { id: input.dishId },
      ],
    },
    include: { restaurant: true },
  });

  if (!dish) {
    throw new AppError('DISH_NOT_FOUND', 404, `Dish "${input.dishId}" was not found.`);
  }

  const availability = checkRestaurantAvailability(
    dish.restaurant.isOpen,
    dish.restaurant.openingHours,
    now,
  );

  if (!availability.available) {
    await recordAuditEvent({
      userId: auth.userId,
      action: 'CART_ADD_BLOCKED_CLOSED',
      resourceId: dish.originalId,
      outcome: 'BLOCKED',
      details: { restaurantId: dish.restaurant.originalId, reason: availability.reason },
    });
    throw new AppError(
      'RESTAURANT_CLOSED',
      409,
      `Cannot order from "${dish.restaurant.name}" (${dish.restaurant.originalId}): ${availability.reason}`,
    );
  }

  const dishPolicy = evaluateDishPolicy(auth.profile, {
    id: dish.originalId,
    name: dish.name,
    vegType: dish.vegType as VegType,
    jainFriendly: dish.jainFriendly,
    allergens: dish.allergens,
    price: dish.price,
  });

  if (!dishPolicy.allowed) {
    await recordAuditEvent({
      userId: auth.userId,
      action: 'CART_ADD_BLOCKED_POLICY',
      resourceId: dish.originalId,
      outcome: 'BLOCKED',
      details: {
        diet: auth.profile.diet,
        allergens: auth.profile.allergens,
        reasons: dishPolicy.reasons,
      },
    });
    throw new AppError('POLICY_VIOLATION', 422, dishPolicy.reasons.join(' '), {
      dietViolation: dishPolicy.dietViolation,
      allergenViolation: dishPolicy.allergenViolation,
      matchedAllergens: dishPolicy.matchedAllergens,
    });
  }

  const updated = await prisma.$transaction(
    async (tx) => {
      const cart = await fetchActiveCart(tx, auth.userId);
      await tx.$queryRaw`SELECT id FROM carts WHERE id = ${cart.id} FOR UPDATE`;

      if (
        cart.restaurantId &&
        cart.restaurantId !== dish.restaurantId &&
        cart.items.length > 0
      ) {
        if (options.replaceRestaurantCart) {
          await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
          cart.items = [];
        } else {
          throw new AppError(
            'MIXED_RESTAURANT_CART',
            409,
            `Your cart already contains items from "${cart.restaurant?.name ?? cart.restaurantId}". Clear the cart before ordering from "${dish.restaurant.name}".`,
          );
        }
      }

      const existingItem = cart.items.find((item) => item.dishId === dish.id);
      const nextQuantity = (existingItem?.quantity ?? 0) + input.quantity;
      if (nextQuantity > 25) {
        throw new AppError(
          'INVALID_QUANTITY',
          400,
          `Total quantity for "${dish.name}" cannot exceed 25 (requested total: ${nextQuantity}).`,
        );
      }

      const prospectiveItems = [
        ...cart.items
          .filter((item) => item.dishId !== dish.id)
          .map((item) => ({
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
          dish: {
            id: dish.originalId,
            name: dish.name,
            vegType: dish.vegType as VegType,
            jainFriendly: dish.jainFriendly,
            allergens: dish.allergens,
            price: dish.price,
          },
          quantity: nextQuantity,
        },
      ];

      const cartPolicy = evaluateCartPolicy(auth.profile, prospectiveItems, {
        enforceProfileBudget: !options.ignoreProfileBudget,
      });

      if (!cartPolicy.allowed) {
        const message =
          cartPolicy.budgetReason ??
          cartPolicy.itemViolations.flatMap((v) => v.reasons).join(' ');
        throw new AppError(
          cartPolicy.budgetViolation ? 'BUDGET_EXCEEDED' : 'POLICY_VIOLATION',
          422,
          message,
          {
            subtotal: cartPolicy.subtotal,
            budgetLimit: auth.profile.defaultBudget,
            requiresHighValueApproval: cartPolicy.requiresHighValueApproval,
          },
        );
      }

      await tx.cartItem.upsert({
        where: {
          cartId_dishId: {
            cartId: cart.id,
            dishId: dish.id,
          },
        },
        update: {
          quantity: nextQuantity,
          unitPrice: dish.price,
        },
        create: {
          cartId: cart.id,
          dishId: dish.id,
          quantity: nextQuantity,
          unitPrice: dish.price,
        },
      });

      await invalidatePendingConfirmations(tx, auth.userId, cart.id);

      return tx.cart.update({
        where: { id: cart.id },
        data: {
          restaurantId: dish.restaurantId,
          version: { increment: 1 },
        },
        include: {
          restaurant: true,
          items: {
            include: {
              dish: { include: { restaurant: true } },
            },
          },
        },
      });
    },
  );

  await recordAuditEvent({
    userId: auth.userId,
    action: 'CART_ADD',
    resourceId: dish.originalId,
    outcome: 'ALLOWED',
    details: { quantity: input.quantity, cartVersion: updated.version },
  });

  return formatCartOutput(auth, updated);
}

export async function updateCartItem(
  auth: AuthContext,
  input: UpdateCartItemInput,
  now: Date = new Date(),
  options: { ignoreProfileBudget?: boolean } = {},
): Promise<CartOutput> {
  if (!Number.isInteger(input.quantity) || input.quantity < 0 || input.quantity > 25) {
    throw new AppError(
      'INVALID_QUANTITY',
      400,
      'Quantity must be an integer between 0 and 25.',
    );
  }

  const dish = await prisma.dish.findFirst({
    where: {
      OR: [
        { originalId: { equals: input.dishId, mode: 'insensitive' } },
        { id: input.dishId },
      ],
    },
    include: { restaurant: true },
  });

  if (!dish) {
    throw new AppError('DISH_NOT_FOUND', 404, `Dish "${input.dishId}" was not found.`);
  }

  const updated = await prisma.$transaction(
    async (tx) => {
      const cart = await fetchActiveCart(tx, auth.userId);
      await tx.$queryRaw`SELECT id FROM carts WHERE id = ${cart.id} FOR UPDATE`;
      const existingItem = cart.items.find((item) => item.dishId === dish.id);

      if (!existingItem && input.quantity === 0) {
        return cart;
      }

      if (input.quantity > 0) {
        const availability = checkRestaurantAvailability(
          dish.restaurant.isOpen,
          dish.restaurant.openingHours,
          now,
        );
        if (!availability.available) {
          throw new AppError(
            'RESTAURANT_CLOSED',
            409,
            `Cannot update cart for "${dish.restaurant.name}": ${availability.reason}`,
          );
        }

        if (
          cart.restaurantId &&
          cart.restaurantId !== dish.restaurantId &&
          cart.items.length > 0
        ) {
          throw new AppError(
            'MIXED_RESTAURANT_CART',
            409,
            `Your cart contains items from "${cart.restaurant?.name ?? cart.restaurantId}".`,
          );
        }

        const prospectiveItems = [
          ...cart.items
            .filter((item) => item.dishId !== dish.id)
            .map((item) => ({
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
            dish: {
              id: dish.originalId,
              name: dish.name,
              vegType: dish.vegType as VegType,
              jainFriendly: dish.jainFriendly,
              allergens: dish.allergens,
              price: dish.price,
            },
            quantity: input.quantity,
          },
        ];

        const cartPolicy = evaluateCartPolicy(auth.profile, prospectiveItems, {
          enforceProfileBudget: !options.ignoreProfileBudget,
        });
        if (!cartPolicy.allowed) {
          const message =
            cartPolicy.budgetReason ??
            cartPolicy.itemViolations.flatMap((v) => v.reasons).join(' ');
          throw new AppError(
            cartPolicy.budgetViolation ? 'BUDGET_EXCEEDED' : 'POLICY_VIOLATION',
            422,
            message,
          );
        }

        await tx.cartItem.upsert({
          where: { cartId_dishId: { cartId: cart.id, dishId: dish.id } },
          update: { quantity: input.quantity, unitPrice: dish.price },
          create: {
            cartId: cart.id,
            dishId: dish.id,
            quantity: input.quantity,
            unitPrice: dish.price,
          },
        });
      } else if (existingItem) {
        await tx.cartItem.delete({
          where: { id: existingItem.id },
        });
      }

      const remainingCount = await tx.cartItem.count({ where: { cartId: cart.id } });
      await invalidatePendingConfirmations(tx, auth.userId, cart.id);

      return tx.cart.update({
        where: { id: cart.id },
        data: {
          restaurantId: remainingCount > 0 ? dish.restaurantId : null,
          version: { increment: 1 },
        },
        include: {
          restaurant: true,
          items: {
            include: {
              dish: { include: { restaurant: true } },
            },
          },
        },
      });
    },
  );

  await recordAuditEvent({
    userId: auth.userId,
    action: 'CART_UPDATE_ITEM',
    resourceId: dish.originalId,
    outcome: 'ALLOWED',
    details: { quantity: input.quantity, cartVersion: updated.version },
  });

  return formatCartOutput(auth, updated);
}
