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
    if (event.order.status === 'PLACED' || event.order.status === 'CANCELLED') {
      this.emit('schedule:changed');
    }
  }

  emitOrderScheduleChanged(): void {
    this.emit('schedule:changed');
  }

  onOrderScheduleChanged(listener: () => void): () => void {
    this.on('schedule:changed', listener);
    return () => {
      this.off('schedule:changed', listener);
    };
  }
}

export const orderEvents = new OrderLifecycleEmitter();
