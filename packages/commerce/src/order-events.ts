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
}

export const orderEvents = new OrderLifecycleEmitter();

class GroupOrderLifecycleEmitter extends EventEmitter {
  emitGroupUpdate(groupOrderId: string, payload: unknown): void {
    this.emit(`group:${groupOrderId}`, payload);
  }
}

export const groupOrderEvents = new GroupOrderLifecycleEmitter();
