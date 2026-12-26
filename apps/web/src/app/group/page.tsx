'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import type { PreviewOrderOutput, SearchRestaurantsOutput } from '@twiggy/shared';
import {
  AlertTriangle,
  Check,
  Copy,
  Lock,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Unlock,
  Users,
  XCircle,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';
import { API_BASE_URL, apiFetch, ApiClientError, getStoredToken } from '@/lib/api';

interface GroupOrderSummary {
  id: string;
  title: string;
  status: string;
  restaurantId: string | null;
  restaurantName: string | null;
  participantCount: number;
  itemCount: number;
  isOrganizer: boolean;
  placedOrderId: string | null;
  expiresAt: string;
}

interface GroupOrderDetail {
  id: string;
  title: string;
  organizerId: string;
  restaurantId: string | null;
  restaurantName: string | null;
  status: string;
  version: number;
  maxParticipants: number;
  expiresAt: string;
  confirmationId: string | null;
  placedOrderId: string | null;
  subtotal: number;
  requiresHighValueApproval: boolean;
  highValueThresholdInr: number;
  participants: Array<{
    id: string;
    displayName: string;
    diet: string | null;
    allergens: string[];
    restrictionsHidden?: boolean;
    role: 'ORGANIZER' | 'PARTICIPANT';
  }>;
  items: Array<{
    id: string;
    participantId: string;
    participantName: string;
    dishId: string;
    dishName: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
    isShared: boolean;
    policyCompliant: boolean;
    policyWarnings: string[];
  }>;
  dietaryWarnings: string[];
}

export default function GroupOrdersPage() {
  const { user, profile, loading: authLoading } = useAuth();
  const [groups, setGroups] = useState<GroupOrderSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<GroupOrderDetail | null>(null);
  const [inviteUrl, setInviteUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [title, setTitle] = useState('Office Team Lunch');
  const [preview, setPreview] = useState<PreviewOrderOutput | null>(null);
  const [hvApproved, setHvApproved] = useState(false);
  const [placedOrderId, setPlacedOrderId] = useState<string | null>(null);

  const [restaurants, setRestaurants] = useState<SearchRestaurantsOutput['restaurants']>([]);
  const [isSharedDish, setIsSharedDish] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadGroups = useCallback(async () => {
    if (!user) return;
    try {
      const res = await apiFetch<{ groupOrders: GroupOrderSummary[] }>(
        '/api/group-orders',
      );
      setGroups(res.groupOrders);
      if (!selectedId && res.groupOrders[0]) {
        setSelectedId(res.groupOrders[0].id);
      }
    } catch {
      // ignore
    }
  }, [user, selectedId]);

  useEffect(() => {
    if (user) {
      void loadGroups();
      void apiFetch<SearchRestaurantsOutput>('/api/restaurants?limit=10')
        .then((r) => setRestaurants(r.restaurants))
        .catch(() => {});
    }
  }, [user, loadGroups]);

  // Real-time SSE group cart subscription
  useEffect(() => {
    if (!user || !selectedId) return;
    const controller = new AbortController();
    const token = getStoredToken();

    async function subscribe() {
      try {
        const res = await fetch(
          `${API_BASE_URL}/api/group-orders/${encodeURIComponent(selectedId!)}/stream`,
          {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            signal: controller.signal,
          },
        );
        if (!res.ok || !res.body) return;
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
            const dataLines = frame
              .split(/\r?\n/)
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim());
            if (dataLines.length === 0) continue;
            const payload = JSON.parse(dataLines.join('\n')) as {
              group?: GroupOrderDetail;
            };
            if (payload.group) setDetail(payload.group);
          }
        }
      } catch {
        // ignore abort
      }
    }

    void subscribe();
    return () => controller.abort();
  }, [user, selectedId]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await apiFetch<{
        group: GroupOrderDetail;
        invitationToken: string;
        invitationUrlPath: string;
      }>('/api/group-orders', {
        method: 'POST',
        body: JSON.stringify({ title: title.trim() || 'Group Food Order' }),
      });
      const origin =
        typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
      setInviteUrl(`${origin}${res.invitationUrlPath}`);
      setSelectedId(res.group.id);
      setDetail(res.group);
      setPreview(null);
      setHvApproved(false);
      setPlacedOrderId(null);
      await loadGroups();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to create group order.');
    } finally {
      setBusy(false);
    }
  };

  const handlePreviewCheckout = async () => {
    if (!detail) return;
    setError(null);
    setBusy(true);
    try {
      const res = await apiFetch<{ group: GroupOrderDetail; preview: PreviewOrderOutput }>(
        `/api/group-orders/${detail.id}/preview`,
        { method: 'POST' },
      );
      setDetail(res.group);
      setPreview(res.preview);
      setHvApproved(res.preview.highValueApproved);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Could not preview group order.');
    } finally {
      setBusy(false);
    }
  };

  const handleApproveHighValue = async () => {
    if (!preview) return;
    setError(null);
    setBusy(true);
    try {
      await apiFetch(
        `/api/confirmations/${encodeURIComponent(preview.confirmationId)}/approve-high-value`,
        { method: 'POST' },
      );
      setHvApproved(true);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Approval failed.');
    } finally {
      setBusy(false);
    }
  };

  const handlePlaceGroupOrder = async () => {
    if (!preview) return;
    setError(null);
    setBusy(true);
    try {
      const res = await apiFetch<{ order: { orderId: string } }>('/api/orders', {
        method: 'POST',
        body: JSON.stringify({ confirmationId: preview.confirmationId }),
      });
      setPlacedOrderId(res.order.orderId);
      setPreview(null);
      await loadGroups();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Order placement failed.');
    } finally {
      setBusy(false);
    }
  };

  if (!authLoading && !user) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center">
        <Card className="p-8">
          <Users className="mx-auto h-10 w-10 text-brand-600" />
          <h1 className="mt-3 text-2xl font-bold">Sign in to organize a Group Order</h1>
          <Link href="/login" className="mt-5 inline-block">
            <Button>Log In</Button>
          </Link>
        </Card>
      </div>
    );
  }

  const displayedRestaurants = detail?.restaurantId
    ? restaurants.filter((r) => r.id === detail.restaurantId)
    : restaurants;

  return (
    <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl font-extrabold tracking-tight text-ink-900">
            Group Ordering
          </h1>
          <p className="mt-1 text-sm text-ink-500">
            Create a shareable link where friends add items under their own diet &amp; allergens. Only the organizer approves and checks out.
          </p>
        </div>
      </div>

      {error && (
        <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {error}
        </div>
      )}

      {inviteUrl && (
        <Card className="mt-4 border-emerald-300 bg-emerald-50/70 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-bold uppercase text-emerald-800">
                Shareable Group Invitation Link
              </p>
              <code className="mt-1 block text-xs font-mono text-emerald-950">
                {inviteUrl}
              </code>
            </div>
            <Button
              size="sm"
              variant="emerald"
              onClick={async () => {
                await navigator.clipboard.writeText(inviteUrl);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              }}
            >
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? 'Copied Link' : 'Copy Link'}
            </Button>
          </div>
        </Card>
      )}

      <div className="mt-6 grid gap-6 lg:grid-cols-12">
        {/* Left: Create & List Groups */}
        <div className="space-y-4 lg:col-span-4">
          <Card className="p-5">
            <h2 className="text-sm font-bold text-ink-900">Start New Group Order</h2>
            <form onSubmit={handleCreate} className="mt-3 space-y-3">
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Friday Team Lunch"
              />
              <Button type="submit" disabled={busy} className="w-full">
                Create Shareable Link ({profile?.city})
              </Button>
            </form>
          </Card>

          <Card className="p-5">
            <h2 className="text-sm font-bold text-ink-900">Your Group Orders</h2>
            <div className="mt-3 space-y-2">
              {groups.length === 0 ? (
                <p className="text-xs text-ink-400">No group orders yet.</p>
              ) : (
                groups.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => {
                      setSelectedId(g.id);
                      setPreview(null);
                    }}
                    className={`w-full rounded-xl border p-3 text-left text-xs transition ${
                      selectedId === g.id
                        ? 'border-brand-500 bg-brand-50'
                        : 'border-stone-200 hover:bg-stone-50'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-ink-900">{g.title}</span>
                      <Badge tone="neutral">{g.status}</Badge>
                    </div>
                    <p className="mt-1 text-[11px] text-ink-500">
                      {g.participantCount} member(s) • {g.itemCount} item(s)
                      {g.restaurantName ? ` • ${g.restaurantName}` : ''}
                    </p>
                  </button>
                ))
              )}
            </div>
          </Card>
        </div>

        {/* Right: Active Group Details, Participants, Cart & Organizer Checkout */}
        <div className="space-y-4 lg:col-span-8">
          {!detail ? (
            <Card className="p-10 text-center text-sm text-ink-500">
              Select or create a group order to view real-time participant contributions.
            </Card>
          ) : (
            <>
              <Card className="p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="text-lg font-extrabold text-ink-900">
                        {detail.title}
                      </h2>
                      <Badge tone="brand">{detail.status}</Badge>
                      <Badge tone="neutral">v{detail.version}</Badge>
                    </div>
                    <p className="mt-1 text-xs text-ink-500">
                      {detail.restaurantName ?? 'Restaurant pinned on first added dish'} • Aggregate Subtotal: <strong>₹{detail.subtotal}</strong>
                    </p>
                  </div>

                  {detail.organizerId === user?.id && detail.status !== 'PLACED' && (
                    <div className="flex flex-wrap gap-2">
                      {detail.status === 'OPEN' ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            void apiFetch(`/api/group-orders/${detail.id}/lock`, {
                              method: 'POST',
                            })
                          }
                        >
                          <Lock className="h-3.5 w-3.5" /> Lock Cart
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            void apiFetch(`/api/group-orders/${detail.id}/reopen`, {
                              method: 'POST',
                            })
                          }
                        >
                          <Unlock className="h-3.5 w-3.5" /> Reopen
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          void apiFetch(`/api/group-orders/${detail.id}/revoke`, {
                            method: 'POST',
                          })
                        }
                      >
                        <XCircle className="h-3.5 w-3.5 text-rose-600" /> Revoke
                      </Button>
                    </div>
                  )}
                </div>

                {/* Participants & Dietary Matrix */}
                <div className="mt-4">
                  <h3 className="text-xs font-bold uppercase text-ink-500">
                    Participants ({detail.participants.length}/{detail.maxParticipants})
                  </h3>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {detail.participants.map((p) => (
                      <div
                        key={p.id}
                        className="flex items-center gap-2 rounded-xl border border-stone-200 bg-stone-50 px-3 py-1.5 text-xs"
                      >
                        <span className="font-semibold">{p.displayName}</span>
                        {p.restrictionsHidden || !p.diet ? (
                          <Badge tone="neutral">Restrictions private</Badge>
                        ) : (
                          <>
                            <Badge tone="emerald">{p.diet}</Badge>
                            {p.allergens.length > 0 && (
                              <Badge tone="amber">No {p.allergens.join(', ')}</Badge>
                            )}
                          </>
                        )}
                        {detail.organizerId === user?.id && p.role !== 'ORGANIZER' && (
                          <button
                            type="button"
                            onClick={() =>
                              void apiFetch(`/api/group-orders/${detail.id}/moderate`, {
                                method: 'POST',
                                body: JSON.stringify({
                                  participantId: p.id,
                                  action: 'REMOVE_PARTICIPANT',
                                }),
                              })
                            }
                            className="text-rose-600 hover:text-rose-800"
                            title="Remove participant"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                {detail.dietaryWarnings.length > 0 && (
                  <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
                    <p className="font-bold">Dietary Conflicts Detected:</p>
                    <ul className="mt-1 list-disc pl-4">
                      {detail.dietaryWarnings.map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Combined Cart Items with Ownership */}
                <div className="mt-5">
                  <h3 className="text-xs font-bold uppercase text-ink-500">
                    Group Cart Breakdown
                  </h3>
                  {detail.items.length === 0 ? (
                    <p className="mt-2 text-xs text-ink-400">
                      No dishes added yet. Add an item below or share your invite link!
                    </p>
                  ) : (
                    <div className="mt-2 divide-y divide-stone-100">
                      {detail.items.map((item) => (
                        <div
                          key={item.id}
                          className="flex items-center justify-between py-2.5 text-sm"
                        >
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-ink-900">
                                {item.dishName}
                              </span>
                              <Badge tone={item.isShared ? 'brand' : 'neutral'}>
                                {item.isShared ? 'Shared' : 'Individual'}
                              </Badge>
                            </div>
                            <p className="text-xs text-ink-500">
                              Added by <strong>{item.participantName}</strong> • ₹
                              {item.unitPrice} × {item.quantity} = ₹{item.lineTotal}
                            </p>
                          </div>
                          {detail.organizerId === user?.id && detail.status === 'OPEN' && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                void apiFetch(
                                  `/api/group-orders/${detail.id}/items/${item.id}`,
                                  { method: 'DELETE' },
                                )
                              }
                            >
                              <Trash2 className="h-4 w-4 text-rose-600" />
                            </Button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Organizer Preview & Checkout Gate */}
                {detail.organizerId === user?.id &&
                  detail.items.length > 0 &&
                  detail.status !== 'PLACED' && (
                    <div className="mt-5 border-t border-stone-200 pt-4">
                      {!preview ? (
                        <Button
                          onClick={handlePreviewCheckout}
                          disabled={busy || detail.dietaryWarnings.length > 0}
                          className="w-full"
                        >
                          Lock &amp; Preview Combined Order (₹{detail.subtotal})
                        </Button>
                      ) : (
                        <div className="space-y-3 rounded-2xl border-2 border-brand-500 bg-brand-50/40 p-4">
                          <div className="flex items-center gap-2 text-brand-800">
                            <ShieldCheck className="h-5 w-5" />
                            <span className="font-bold">
                              Organizer Checkout Preview (₹{preview.subtotal})
                            </span>
                          </div>
                          <p className="text-xs text-ink-600">
                            {preview.restaurantName} • ETA {preview.estimatedEtaMinutes}m •{' '}
                            {preview.deliveryAddress ?? `${preview.deliveryCity} city-centre`}
                          </p>
                          <p className="text-[11px] text-amber-800">
                            <ShieldAlert className="mr-1 inline h-3.5 w-3.5" />
                            {preview.allergenNotice}
                          </p>

                          {preview.requiresHighValueApproval && !hvApproved ? (
                            <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
                              <p className="font-bold">
                                <AlertTriangle className="mr-1 inline h-4 w-4" />
                                Aggregate total ₹{preview.subtotal} exceeds ₹2,000 high-value threshold.
                              </p>
                              <Button
                                variant="danger"
                                size="sm"
                                className="mt-2"
                                onClick={handleApproveHighValue}
                                disabled={busy}
                              >
                                1. Approve High-Value Group Order
                              </Button>
                            </div>
                          ) : (
                            <Button
                              variant="emerald"
                              className="w-full"
                              onClick={handlePlaceGroupOrder}
                              disabled={busy}
                            >
                              2. Confirm &amp; Place Group Order (₹{preview.subtotal})
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                {placedOrderId && (
                  <div className="mt-4 rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-xs text-emerald-900">
                    Group order placed as <strong>{placedOrderId}</strong>!{' '}
                    <Link href="/orders" className="font-bold underline">
                      Track Live Status →
                    </Link>
                  </div>
                )}
              </Card>

              {/* Organizer Quick Add Dish */}
              {detail.status === 'OPEN' && (
                <Card className="p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-bold text-ink-900">
                      Add Dishes to Group Cart
                    </h3>
                    <label className="flex items-center gap-2 text-xs font-semibold text-ink-700">
                      <input
                        type="checkbox"
                        checked={isSharedDish}
                        onChange={(e) => setIsSharedDish(e.target.checked)}
                      />
                      Shared with entire group (checks all members&apos; diets &amp; allergens)
                    </label>
                  </div>
                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    {displayedRestaurants.slice(0, 4).map((rest) => (
                      <div
                        key={rest.id}
                        className="rounded-xl border border-stone-200 p-3 text-xs"
                      >
                        <p className="font-bold text-ink-900">{rest.name}</p>
                        <div className="mt-2 space-y-1.5">
                          {rest.matchingDishes.slice(0, 3).map((dish) => (
                            <div
                              key={dish.id}
                              className="flex items-center justify-between gap-2"
                            >
                              <span className="truncate">
                                {dish.name} (₹{dish.price})
                              </span>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={async () => {
                                  setError(null);
                                  try {
                                    await apiFetch(
                                      `/api/group-orders/${detail.id}/items`,
                                      {
                                        method: 'POST',
                                        body: JSON.stringify({
                                          dishId: dish.id,
                                          quantity: 1,
                                          isShared: isSharedDish,
                                        }),
                                      },
                                    );
                                  } catch (err) {
                                    setError(
                                      err instanceof ApiClientError
                                        ? err.message
                                        : 'Cannot add item.',
                                    );
                                  }
                                }}
                              >
                                <Plus className="h-3 w-3" />
                              </Button>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </Card>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
