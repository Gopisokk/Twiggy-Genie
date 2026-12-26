'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import type { OrderOutput, OrderStatus } from '@twiggy/shared';
import {
  CheckCircle2,
  Clock,
  Package,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { Badge, Button, Card } from '@/components/ui/primitives';
import { API_BASE_URL, apiFetch, ApiClientError, getStoredToken } from '@/lib/api';

const LIFECYCLE_STEPS: OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

export default function OrdersPage() {
  const { user, loading: authLoading } = useAuth();
  const [orders, setOrders] = useState<OrderOutput[]>([]);
  const [loading, setLoading] = useState(true);
  const [sseConnected, setSseConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchOrders = useCallback(async () => {
    if (!user) return;
    try {
      const res = await apiFetch<{ orders: OrderOutput[] }>('/api/orders');
      setOrders(res.orders);
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.message : 'Failed to load orders.',
      );
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (!user) return;
    void fetchOrders();

    // Live SSE order tracking stream (G3)
    const controller = new AbortController();
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let lastEventId = '';
    let attempt = 0;

    async function connectSse() {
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
        setSseConnected(true);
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
        setSseConnected(false);
        if (!controller.signal.aborted) {
          const delay = Math.min(10000, 1500 * 2 ** Math.min(attempt, 3));
          attempt += 1;
          reconnectTimer = setTimeout(() => {
            void connectSse();
          }, delay);
        }
      }
    }

    void connectSse();
    return () => {
      controller.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      setSseConnected(false);
    };
  }, [user, fetchOrders]);

  const handleCancel = async (orderId: string) => {
    setError(null);
    try {
      const res = await apiFetch<{ order: OrderOutput }>(
        `/api/orders/${encodeURIComponent(orderId)}/cancel`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: 'Cancelled from order tracking UI' }),
        },
      );
      setOrders((prev) =>
        prev.map((o) => (o.orderId === orderId ? res.order : o)),
      );
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Cancel failed.');
    }
  };

  if (!authLoading && !user) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center">
        <Card className="p-8">
          <h1 className="text-2xl font-bold">Sign in to track your orders</h1>
          <Link href="/login" className="mt-4 inline-block">
            <Button>Log In</Button>
          </Link>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-extrabold text-ink-900">Order Tracking</h1>
          <p className="mt-1 flex items-center gap-2 text-sm text-ink-500">
            Simulated lifecycle updates pushed live over SSE.
            <Badge tone={sseConnected ? 'emerald' : 'neutral'}>
              {sseConnected ? 'Live SSE Connected' : 'Polling/Idle'}
            </Badge>
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={fetchOrders}>
          <RefreshCw className="h-4 w-4" />
          Refresh
        </Button>
      </div>

      {error && (
        <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {error}
        </div>
      )}

      {loading ? (
        <Card className="mt-6 h-48 animate-pulse bg-stone-100" />
      ) : orders.length === 0 ? (
        <Card className="mt-6 p-12 text-center">
          <Package className="mx-auto h-10 w-10 text-ink-300" />
          <h2 className="mt-3 text-lg font-bold">No orders placed yet</h2>
          <p className="mt-1 text-sm text-ink-500">
            Start a conversation with Genie to build and confirm an order.
          </p>
          <Link href="/chat" className="mt-4 inline-block">
            <Button>Order with Genie</Button>
          </Link>
        </Card>
      ) : (
        <div className="mt-6 space-y-5">
          {orders.map((order) => {
            const cancellable =
              order.status === 'PLACED' || order.status === 'ACCEPTED';
            const currentIdx = LIFECYCLE_STEPS.indexOf(order.status);

            return (
              <Card key={order.orderId} className="p-6">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2.5">
                      <h2 className="font-mono text-lg font-extrabold text-ink-900">
                        {order.orderId}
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
                        {order.status}
                      </Badge>
                    </div>
                    <p className="mt-1 text-sm text-ink-600">
                      {order.restaurantName} ({order.restaurantId}) • ₹{order.subtotal} •{' '}
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3.5 w-3.5" />
                        ETA {order.estimatedEtaMinutes}m
                      </span>
                    </p>
                  </div>

                  {cancellable && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => handleCancel(order.orderId)}
                      className="border-rose-200 text-rose-700 hover:bg-rose-50"
                    >
                      <XCircle className="h-4 w-4" />
                      Cancel Order
                    </Button>
                  )}
                </div>

                {order.status !== 'CANCELLED' && (
                  <div className="mt-5 grid grid-cols-5 gap-2">
                    {LIFECYCLE_STEPS.map((step, idx) => {
                      const reached = currentIdx >= idx;
                      return (
                        <div key={step} className="text-center">
                          <div
                            className={`mx-auto flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold ${
                              reached
                                ? 'bg-emerald-600 text-white'
                                : 'bg-stone-200 text-ink-500'
                            }`}
                          >
                            {reached ? (
                              <CheckCircle2 className="h-4 w-4" />
                            ) : (
                              idx + 1
                            )}
                          </div>
                          <p className="mt-1.5 text-[10px] font-semibold text-ink-600">
                            {step.replace(/_/g, ' ')}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="mt-5 grid gap-4 border-t border-stone-100 pt-4 sm:grid-cols-2">
                  <div>
                    <p className="text-xs font-bold uppercase text-ink-500">Items</p>
                    <ul className="mt-1.5 space-y-1 text-sm text-ink-800">
                      {order.items.map((item) => (
                        <li key={item.dishId}>
                          {item.quantity}× {item.dishName} — ₹{item.lineTotal}
                        </li>
                      ))}
                    </ul>
                  </div>
                  <div>
                    <p className="text-xs font-bold uppercase text-ink-500">
                      Status History
                    </p>
                    <ul className="mt-1.5 space-y-1 text-xs text-ink-600">
                      {order.history.map((h, i) => (
                        <li key={`${h.status}-${i}`}>
                          <span className="font-mono font-semibold">{h.status}</span>:{' '}
                          {h.note} (
                          {new Date(h.timestamp).toLocaleTimeString()})
                        </li>
                      ))}
                    </ul>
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
