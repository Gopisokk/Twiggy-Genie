import { prisma } from '@twiggy/database';
import { ORDER_LIFECYCLE_NEXT, type OrderStatus } from '@twiggy/shared';
import { orderEvents, type OrderUpdateEvent } from './order-events.js';
import { formatOrderOutput } from './order-service.js';

export { orderEvents, type OrderUpdateEvent };

const ACTIVE_ORDER_STATUSES: OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
];

const MAX_NODE_TIMEOUT_MS = 2_147_483_647;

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

export async function getNextActiveOrderTransitionAt(): Promise<Date | null> {
  const nextOrder = await prisma.order.findFirst({
    where: {
      status: { in: ACTIVE_ORDER_STATUSES },
      nextTransitionAt: { not: null },
    },
    orderBy: { nextTransitionAt: 'asc' },
    select: { nextTransitionAt: true },
  });
  return nextOrder?.nextTransitionAt ?? null;
}

export async function advanceOrderLifecycleTick(
  now: Date = new Date(),
): Promise<number> {
  const dueOrders = await prisma.order.findMany({
    where: {
      status: { in: ACTIVE_ORDER_STATUSES },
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

export interface OrderSimulatorController {
  (): void;
  hasScheduledTimer: () => boolean;
  triggerCheck: () => Promise<void>;
}

/**
 * Event-driven order lifecycle simulator designed for serverless / scale-to-zero PostgreSQL (Neon Free):
 * - Runs ONE recovery pass on startup to advance overdue orders and schedule the earliest active transition.
 * - Never polls PostgreSQL while zero active orders exist (disarms timer completely when idle).
 * - Automatically wakes whenever an order is placed or cancelled via orderEvents.
 */
export function startOrderLifecycleSimulator(): OrderSimulatorController {
  let stopped = false;
  let running = false;
  let rerunRequested = false;
  let activeCycle: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const armTimer = (nextAt: Date | null) => {
    clearTimer();
    if (stopped || nextAt === null) {
      return;
    }
    const rawDelay = nextAt.getTime() - Date.now();
    const delayMs = Math.max(0, Math.min(rawDelay, MAX_NODE_TIMEOUT_MS));
    timer = setTimeout(() => {
      timer = null;
      void runCycle();
    }, delayMs);
    timer.unref?.();
  };

  const runCycle = async (): Promise<void> => {
    if (stopped) return;
    if (running && activeCycle) {
      rerunRequested = true;
      await activeCycle;
      return;
    }
    running = true;
    activeCycle = (async () => {
      try {
        do {
          rerunRequested = false;
          await advanceOrderLifecycleTick();
          if (stopped) return;
          const nextAt = await getNextActiveOrderTransitionAt();
          armTimer(nextAt);
        } while (rerunRequested && !stopped);
      } catch {
        // If a transient DB wakeup/network error hits, back off briefly rather than tight-looping.
        if (!stopped) {
          clearTimer();
          timer = setTimeout(() => {
            timer = null;
            void runCycle();
          }, 30_000);
          timer.unref?.();
        }
      } finally {
        running = false;
        activeCycle = null;
      }
    })();
    await activeCycle;
  };

  const unsubscribe = orderEvents.onOrderScheduleChanged(() => {
    if (stopped) return;
    void runCycle();
  });

  // Single startup recovery check for orders left active across process restarts
  void runCycle();

  const stop = (() => {
    stopped = true;
    clearTimer();
    unsubscribe();
  }) as OrderSimulatorController;

  stop.hasScheduledTimer = () => timer !== null;
  stop.triggerCheck = () => runCycle();

  return stop;
}
