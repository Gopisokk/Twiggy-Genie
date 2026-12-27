import { prisma } from '@twiggy/database';
import { ORDER_LIFECYCLE_NEXT, type OrderStatus } from '@twiggy/shared';
import { orderEvents, type OrderUpdateEvent } from './order-events.js';
import { formatOrderOutput } from './order-service.js';

export { orderEvents, type OrderUpdateEvent };

const STATUS_NOTES: Record<OrderStatus, string> = {
  PLACED: 'Order placed and awaiting restaurant acceptance.',
  ACCEPTED: 'Restaurant accepted your order and queued it in the kitchen.',
  PREPARING: 'Kitchen is actively preparing your dishes.',
  OUT_FOR_DELIVERY: 'Delivery partner picked up your order and is on the way.',
  DELIVERED: 'Order delivered. Enjoy your meal!',
  CANCELLED: 'Order was cancelled.',
};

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
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let scheduling = false;
  let scheduleAgain = false;

  const clearScheduledWakeup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const scheduleNext = async (): Promise<void> => {
    if (stopped) return;
    if (scheduling) {
      scheduleAgain = true;
      return;
    }

    scheduling = true;
    try {
      do {
        scheduleAgain = false;
        clearScheduledWakeup();

        let nextOrder: { nextTransitionAt: Date | null } | null;
        try {
          nextOrder = await prisma.order.findFirst({
            where: {
              status: { in: ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY'] },
              nextTransitionAt: { not: null },
            },
            orderBy: { nextTransitionAt: 'asc' },
            select: { nextTransitionAt: true },
          });
        } catch {
          if (scheduleAgain) continue;
          // Retry temporary startup/database failures without polling while idle.
          timer = setTimeout(() => {
            timer = undefined;
            void scheduleNext();
          }, 15000);
          timer.unref?.();
          return;
        }

        // A new order may have arrived while the query was in flight. Re-read
        // so we never miss an earlier wakeup.
        if (scheduleAgain) continue;
        if (stopped || !nextOrder?.nextTransitionAt) return;

        const delayMs = Math.max(0, nextOrder.nextTransitionAt.getTime() - Date.now());
        timer = setTimeout(() => {
          timer = undefined;
          void advanceOrderLifecycleTick()
            .then(() => scheduleNext())
            .catch(() => {
              // Retry on transient database failures without polling while idle.
              timer = setTimeout(() => {
                timer = undefined;
                void scheduleNext();
              }, 15000);
              timer.unref?.();
            });
        }, Math.min(delayMs, 2_147_000_000));
        timer.unref?.();
      } while (scheduleAgain && !stopped);
    } finally {
      scheduling = false;
      if (scheduleAgain && !stopped) void scheduleNext();
    }
  };

  const unsubscribe = orderEvents.onLifecycleWakeup(() => {
    clearScheduledWakeup();
    void scheduleNext();
  });

  // One startup lookup recovers orders that were active before a container restart.
  void scheduleNext();

  return () => {
    stopped = true;
    unsubscribe();
    clearScheduledWakeup();
  };
}
