'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import type { OrderOutput, OrderStatus } from '@twiggy/shared';
import {
  Check,
  Clock,
  Package,
  RefreshCw,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import {
  Badge,
  Button,
  Card,
  formatOrderStatusLabel,
} from '@/components/ui/primitives';
import { API_BASE_URL, apiFetch, ApiClientError, getStoredToken } from '@/lib/api';

const LIFECYCLE_STEPS: Array<{ status: OrderStatus; label: string }> = [
  { status: 'PLACED', label: 'Placed' },
  { status: 'ACCEPTED', label: 'Confirmed' },
  { status: 'PREPARING', label: 'Preparing' },
  { status: 'OUT_FOR_DELIVERY', label: 'On the way' },
  { status: 'DELIVERED', label: 'Delivered' },
];

export default function OrdersPage() {
  const { user, loading: authLoading } = useAuth();
  const [orders, setOrders] = useState<OrderOutput[]>([]);
  const [loading, setLoading] = useState(true);
  const [liveConnected, setLiveConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchOrders = useCallback(async () => {
    if (!user) return;
    try {
      const res = await apiFetch<{ orders: OrderOutput[] }>('/api/orders');
      setOrders(res.orders);
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.message : 'Could not load your orders.',
      );
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (!user) return;
    void fetchOrders();

    const controller = new AbortController();
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let lastEventId = '';
    let attempt = 0;

    async function connectUpdates() {
      const token = getStoredToken();
      if (!token || controller.signal.aborted) return;
      try {
        const res = await fetch(`${API_BASE_URL}/api/orders/stream`, {
          headers: {
            Authorization: `Bearer ${token}`,
            ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
          },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        setLiveConnected(true);
        attempt = 0;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            const lines = frame.split(/\r?\n/);
            let evt = 'message';
            let idStr = '';
            const dataLines: string[] = [];
            for (const line of lines) {
              if (line.startsWith('id:')) idStr = line.slice(3).trim();
              if (line.startsWith('event:')) evt = line.slice(6).trim();
              if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (idStr) lastEventId = idStr;
            if (dataLines.length === 0) continue;
            const payload = JSON.parse(dataLines.join('\n')) as {
              orders?: OrderOutput[];
              order?: OrderOutput;
            };
            if (evt === 'snapshot' && payload.orders) {
              setOrders(payload.orders);
            } else if (evt === 'order_update' && payload.order) {
              const updated = payload.order;
              setOrders((prev) => {
                const idx = prev.findIndex((o) => o.orderId === updated.orderId);
                if (idx === -1) return [updated, ...prev];
                const next = [...prev];
                next[idx] = updated;
                return next;
              });
            }
          }
        }
      } catch {
        setLiveConnected(false);
        if (!controller.signal.aborted) {
          const delay = Math.min(10000, 1500 * 2 ** Math.min(attempt, 3));
          attempt += 1;
          reconnectTimer = setTimeout(() => {
            void connectUpdates();
          }, delay);
        }
      }
    }

    void connectUpdates();
    return () => {
      controller.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      setLiveConnected(false);
    };
  }, [user, fetchOrders]);

  const handleCancel = async (orderId: string) => {
    setError(null);
    try {
      const res = await apiFetch<{ order: OrderOutput }>(
        `/api/orders/${encodeURIComponent(orderId)}/cancel`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: 'Cancelled by customer' }),
        },
      );
      setOrders((prev) =>
        prev.map((o) => (o.orderId === orderId ? res.order : o)),
      );
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.message : 'Could not cancel this order.',
      );
    }
  };

  if (!authLoading && !user) {
    return (
      <div className="mx-auto max-w-md px-4 py-20 text-center">
        <Card className="p-8">
          <Package className="mx-auto h-9 w-9 text-ink-300" />
          <h1 className="mt-4 text-xl font-bold text-ink-900">
            Sign in to view your orders
          </h1>
          <Link href="/login" className="mt-5 inline-block">
            <Button>Sign in</Button>
          </Link>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-6 sm:px-6 sm:py-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-[-0.025em] text-ink-900 sm:text-3xl">
            Your orders
          </h1>
          <p className="mt-1 flex items-center gap-2 text-sm text-ink-500">
            <span>Track active meals and past orders.</span>
            <span className="inline-flex items-center gap-1.5 text-xs">
              <span
                className={`h-2 w-2 rounded-full ${
                  liveConnected ? 'bg-herb-600' : 'bg-ink-300'
                }`}
              />
              {liveConnected ? 'Live updates' : 'Up to date'}
            </span>
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void fetchOrders()}>
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh
        </Button>
      </div>

      {error && (
        <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {loading ? (
        <div className="mt-6 h-48 animate-pulse rounded-2xl border border-line bg-linen/70" />
      ) : orders.length === 0 ? (
        <Card className="mt-6 p-14 text-center">
          <Package className="mx-auto h-10 w-10 text-ink-300" />
          <h2 className="mt-4 text-lg font-semibold text-ink-900">No orders yet</h2>
          <p className="mt-1 text-sm text-ink-500">
            When you place an order, you can follow it live right here.
          </p>
          <div className="mt-6 flex justify-center gap-3">
            <Link href="/discover">
              <Button>Browse restaurants</Button>
            </Link>
            <Link href="/chat">
              <Button variant="outline">Ask Genie</Button>
            </Link>
          </div>
        </Card>
      ) : (
        <div className="mt-6 space-y-5">
          {orders.map((order) => {
            const cancellable =
              order.status === 'PLACED' || order.status === 'ACCEPTED';
            const currentIdx = LIFECYCLE_STEPS.findIndex(
              (s) => s.status === order.status,
            );
            const deliveryFee = order.deliveryFee ?? 0;
            const taxRate = order.taxRatePercent ?? 5;
            const taxAmount = order.taxAmount ?? 0;
            const totalPayable =
              order.totalPayable ?? order.subtotal + deliveryFee + taxAmount;

            return (
              <Card key={order.orderId} className="p-5 sm:p-6">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <div className="flex flex-wrap items-center gap-2.5">
                      <h2 className="text-lg font-semibold text-ink-900">
                        {order.restaurantName}
                      </h2>
                      <Badge
                        tone={
                          order.status === 'DELIVERED'
                            ? 'emerald'
                            : order.status === 'CANCELLED'
                              ? 'rose'
                              : 'brand'
                        }
                      >
                        {formatOrderStatusLabel(order.status)}
                      </Badge>
                    </div>
                    <p className="tabular-nums mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-500">
                      <span>
                        {new Date(order.createdAt).toLocaleDateString([], {
                          day: 'numeric',
                          month: 'short',
                        })}
                        ,{' '}
                        {new Date(order.createdAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                      <span>·</span>
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3 text-ink-400" />
                        {order.estimatedEtaMinutes} min estimate
                      </span>
                      <span>·</span>
                      <span className="font-semibold text-ink-900">
                        ₹{totalPayable}
                      </span>
                    </p>
                  </div>

                  {cancellable && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void handleCancel(order.orderId)}
                      className="text-rose-700 hover:bg-rose-50 hover:border-rose-200"
                    >
                      Cancel order
                    </Button>
                  )}
                </div>

                {/* Progress Stepper */}
                {order.status !== 'CANCELLED' && (
                  <div className="mt-6 grid grid-cols-5 gap-2">
                    {LIFECYCLE_STEPS.map((step, idx) => {
                      const reached = currentIdx >= idx;
                      const current = currentIdx === idx;
                      return (
                        <div key={step.status} className="text-center">
                          <div
                            className={`mx-auto flex h-7 w-7 items-center justify-center rounded-full text-xs font-semibold transition-colors ${
                              reached
                                ? 'bg-herb-600 text-white'
                                : 'bg-linen text-ink-400'
                            } ${current ? 'ring-4 ring-herb-50' : ''}`}
                          >
                            {reached ? (
                              <Check className="h-3.5 w-3.5" />
                            ) : (
                              idx + 1
                            )}
                          </div>
                          <p
                            className={`mt-1.5 text-[11px] font-medium ${
                              reached ? 'text-ink-900' : 'text-ink-400'
                            }`}
                          >
                            {step.label}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="mt-6 grid gap-5 border-t border-line pt-4 sm:grid-cols-2">
                  <div>
                    <p className="text-xs font-semibold text-ink-500">Order summary</p>
                    <ul className="mt-2 space-y-1 text-sm text-ink-800">
                      {order.items.map((item) => (
                        <li
                          key={item.dishId}
                          className="flex items-center justify-between gap-2"
                        >
                          <span>
                            {item.quantity} × {item.dishName}
                          </span>
                          <span className="tabular-nums text-ink-500">
                            ₹{item.lineTotal}
                          </span>
                        </li>
                      ))}
                    </ul>
                    <div className="mt-3 space-y-1 border-t border-line pt-2 text-xs text-ink-500">
                      <div className="flex justify-between">
                        <span>Subtotal</span>
                        <span className="tabular-nums">₹{order.subtotal}</span>
                      </div>
                      <div className="flex justify-between">
                        <span>Delivery fee</span>
                        <span className="tabular-nums">₹{deliveryFee}</span>
                      </div>
                      <div className="flex justify-between">
                        <span>GST ({taxRate}%)</span>
                        <span className="tabular-nums">₹{taxAmount}</span>
                      </div>
                      <div className="flex justify-between pt-1 text-sm font-semibold text-ink-900">
                        <span>Total payable</span>
                        <span className="tabular-nums">₹{totalPayable}</span>
                      </div>
                    </div>
                  </div>

                  <div>
                    <p className="text-xs font-semibold text-ink-500">Updates</p>
                    <ul className="mt-2 space-y-2 text-xs text-ink-600">
                      {order.history.map((h, i) => (
                        <li
                          key={`${h.status}-${i}`}
                          className="flex items-start justify-between gap-3"
                        >
                          <span>
                            <strong className="font-medium text-ink-900">
                              {formatOrderStatusLabel(h.status)}
                            </strong>
                            {' — '}
                            {h.note}
                          </span>
                          <span className="tabular-nums shrink-0 text-ink-400">
                            {new Date(h.timestamp).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                        </li>
                      ))}
                    </ul>
                    <p className="mt-3 text-[11px] text-ink-400">
                      Simulated delivery progress for demonstration.
                    </p>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
