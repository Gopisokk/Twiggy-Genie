import { EventEmitter } from 'node:events';
import { prisma } from '@twiggy/database';
import { ORDER_LIFECYCLE_NEXT, type OrderOutput, type OrderStatus } from '@twiggy/shared';
import { formatOrderOutput } from './order-service.js';

const STATUS_NOTES: Record<OrderStatus, string> = {
  PLACED: 'Order placed and awaiting restaurant acceptance.',
  ACCEPTED: 'Restaurant accepted your order and queued it in the kitchen.',
  PREPARING: 'Kitchen is actively preparing your dishes.',
  OUT_FOR_DELIVERY: 'Delivery partner picked up your order and is on the way.',
  DELIVERED: 'Order delivered. Enjoy your meal!',
  CANCELLED: 'Order was cancelled.',
};

export interface OrderUpdateEvent {
  userId: string;
  order: OrderOutput;
}

class OrderLifecycleEmitter extends EventEmitter {
  emitOrderUpdate(event: OrderUpdateEvent): void {
    this.emit(`user:${event.userId}`, event.order);
    this.emit(`order:${event.order.orderId}`, event.order);
  }
}

export const orderEvents = new OrderLifecycleEmitter();

function getStepDurationMs(): number {
  const raw = Number(process.env.ORDER_SIM_STEP_MS ?? 15000);
  return Number.isFinite(raw) && raw > 0 ? raw : 15000;
}

export async function advanceOrderLifecycleTick(
  now: Date = new Date(),
): Promise<number> {
  const dueOrders = await prisma.order.findMany({
    where: {
      status: { in: ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY'] },
      nextTransitionAt: { lte: now },
    },
    take: 50,
    orderBy: { nextTransitionAt: 'asc' },
  });

  if (dueOrders.length === 0) {
    return 0;
  }

  let transitioned = 0;
  const stepMs = getStepDurationMs();

  for (const order of dueOrders) {
    const currentStatus = order.status as OrderStatus;
    const nextStatus = ORDER_LIFECYCLE_NEXT[currentStatus];
    if (!nextStatus) {
      continue;
    }

    const nextTransitionAt =
      nextStatus === 'DELIVERED' ? null : new Date(now.getTime() + stepMs);

    const updated = await prisma.$transaction(async (tx) => {
      const guard = await tx.order.updateMany({
        where: {
          id: order.id,
          status: currentStatus,
        },
        data: {
          status: nextStatus,
          nextTransitionAt,
          updatedAt: now,
        },
      });

      if (guard.count !== 1) {
        return null;
      }

      await tx.orderStatusEvent.create({
        data: {
          orderId: order.id,
          status: nextStatus,
          note: STATUS_NOTES[nextStatus],
          createdAt: now,
        },
      });

      return tx.order.findUnique({
        where: { id: order.id },
        include: {
          restaurant: true,
          items: { include: { dish: true } },
          history: true,
        },
      });
    });

    if (updated) {
      transitioned += 1;
      orderEvents.emitOrderUpdate({
        userId: updated.userId,
        order: formatOrderOutput(updated),
      });
    }
  }

  return transitioned;
}

export function startOrderLifecycleSimulator(): () => void {
  const pollMs = Number(process.env.ORDER_SIM_POLL_MS ?? 3000);
  const safePollMs = Number.isFinite(pollMs) && pollMs >= 500 ? pollMs : 3000;

  let running = false;
  const timer = setInterval(() => {
    if (running) {
      return;
    }
    running = true;
    void advanceOrderLifecycleTick()
      .catch(() => {})
      .finally(() => {
        running = false;
      });
  }, safePollMs);

  timer.unref?.();

  return () => {
    clearInterval(timer);
  };
}
