import { EventEmitter } from 'node:events';
import type { OrderOutput } from '@twiggy/shared';

export interface OrderUpdateEvent {
  userId: string;
  order: OrderOutput;
}

class OrderLifecycleEmitter extends EventEmitter {
  emitOrderUpdate(event: OrderUpdateEvent): void {
    this.emit(`user:${event.userId}`, event.order);
    this.emit(`order:${event.order.orderId}`, event.order);
  }

  emitLifecycleWakeup(): void {
    this.emit('lifecycle:wakeup');
  }

  onLifecycleWakeup(listener: () => void): () => void {
    this.on('lifecycle:wakeup', listener);
    return () => this.off('lifecycle:wakeup', listener);
  }
}

export const orderEvents = new OrderLifecycleEmitter();
