'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  KNOWN_ALLERGENS,
  SUPPORTED_DIETS,
  type DietType,
} from '@twiggy/shared';
import { Minus, Plus, ShieldCheck, Trash2, Users } from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';
import { API_BASE_URL, apiFetch, ApiClientError, getStoredToken } from '@/lib/api';

interface InviteMeta {
  id: string;
  title: string;
  status: string;
  restaurantId: string | null;
  restaurantName: string | null;
  participantCount: number;
  maxParticipants: number;
  expiresAt: string;
}

interface GroupView {
  id: string;
  title: string;
  status: string;
  restaurantId: string | null;
  restaurantName: string | null;
  subtotal: number;
  participants: Array<{
    id: string;
    displayName: string;
    diet: DietType;
    allergens: string[];
    role: string;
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
  }>;
  dietaryWarnings: string[];
}

interface CatalogMenu {
  city: string;
  restaurants: Array<{
    id: string;
    name: string;
    cuisine: string;
    rating: number;
    dishes: Array<{
      id: string;
      name: string;
      vegType: string;
      jainFriendly: boolean;
      spiceLevel: number;
      allergens: string[];
      price: number;
      policyCompatible: boolean;
      policyBlockReason: string | null;
    }>;
  }>;
}

export default function JoinGroupPage() {
  const params = useParams<{ token: string }>();
  const inviteToken = decodeURIComponent(params.token ?? '');
  const { user, profile } = useAuth();

  const [inviteMeta, setInviteMeta] = useState<InviteMeta | null>(null);
  const [group, setGroup] = useState<GroupView | null>(null);
  const [myParticipantId, setMyParticipantId] = useState<string | null>(null);
  const [guestToken, setGuestToken] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<CatalogMenu | null>(null);

  const [displayName, setDisplayName] = useState('');
  const [diet, setDiet] = useState<DietType>('veg');
  const [allergens, setAllergens] = useState<string[]>([]);
  const [isShared, setIsShared] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const storageKey = `twiggy_grp_${inviteToken.slice(0, 24)}`;

  const loadInvite = useCallback(async () => {
    try {
      const meta = await apiFetch<InviteMeta>(
        `/api/group-orders/invite/${encodeURIComponent(inviteToken)}`,
      );
      setInviteMeta(meta);
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : 'Invalid or expired group invitation link.',
      );
    } finally {
      setLoading(false);
    }
  }, [inviteToken]);

  useEffect(() => {
    void loadInvite();
    if (profile) {
      setDisplayName(profile.name);
      setDiet(profile.diet);
      setAllergens(profile.allergens);
    }
    if (typeof window !== 'undefined') {
      const saved = window.sessionStorage.getItem(storageKey);
      if (saved) setGuestToken(saved);
    }
  }, [loadInvite, profile, storageKey]);

  const groupHeaders = useCallback((): Record<string, string> => {
    const authTok = getStoredToken();
    return {
      ...(authTok ? { Authorization: `Bearer ${authTok}` } : {}),
      ...(guestToken ? { 'X-Group-Participant-Token': guestToken } : {}),
    };
  }, [guestToken]);

  const loadActorGroup = useCallback(
    async (groupId: string) => {
      try {
        const res = await apiFetch<{
          group: GroupView;
          actor: { participantId: string };
        }>(`/api/group-orders/${groupId}`, {
          headers: groupHeaders(),
        });
        setGroup(res.group);
        setMyParticipantId(res.actor.participantId);
        const cat = await apiFetch<CatalogMenu>(
          `/api/group-orders/${groupId}/catalog`,
          { headers: groupHeaders() },
        );
        setCatalog(cat);
      } catch {
        // Not joined yet
      }
    },
    [groupHeaders],
  );

  useEffect(() => {
    if (inviteMeta && (user || guestToken)) {
      void loadActorGroup(inviteMeta.id);
    }
  }, [inviteMeta, user, guestToken, loadActorGroup]);

  // Live SSE group cart updates
  useEffect(() => {
    if (!group?.id) return;
    const controller = new AbortController();

    async function subscribe() {
      try {
        const res = await fetch(
          `${API_BASE_URL}/api/group-orders/${encodeURIComponent(group!.id)}/stream`,
          {
            headers: groupHeaders(),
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
            const payload = JSON.parse(dataLines.join('\n')) as { group?: GroupView };
            if (payload.group) setGroup(payload.group);
          }
        }
      } catch {
        // ignore abort
      }
    }

    void subscribe();
    return () => controller.abort();
  }, [group?.id, groupHeaders]);

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiFetch<{
        group: GroupView;
        participant: { id: string };
        participantToken: string | null;
      }>('/api/group-orders/join', {
        method: 'POST',
        body: JSON.stringify({
          invitationToken: inviteToken,
          displayName: displayName.trim() || 'Guest Friend',
          diet,
          allergens,
        }),
      });
      setGroup(res.group);
      setMyParticipantId(res.participant.id);
      if (res.participantToken) {
        setGuestToken(res.participantToken);
        if (typeof window !== 'undefined') {
          window.sessionStorage.setItem(storageKey, res.participantToken);
        }
      }
      const cat = await apiFetch<CatalogMenu>(
        `/api/group-orders/${res.group.id}/catalog`,
        {
          headers: {
            ...groupHeaders(),
            ...(res.participantToken
              ? { 'X-Group-Participant-Token': res.participantToken }
              : {}),
          },
        },
      );
      setCatalog(cat);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Could not join group.');
    }
  };

  if (loading) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-12 text-center text-sm text-ink-500">
        Verifying group invitation...
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
      <div className="flex items-center gap-2">
        <Users className="h-6 w-6 text-brand-600" />
        <h1 className="text-2xl font-extrabold text-ink-900">
          {group?.title ?? inviteMeta?.title ?? 'Join Group Order'}
        </h1>
      </div>

      {error && (
        <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {error}
        </div>
      )}

      {!group && inviteMeta && (
        <Card className="mx-auto mt-6 max-w-lg p-6">
          <h2 className="text-lg font-bold text-ink-900">
            Enter Your Dietary Preferences to Join
          </h2>
          <p className="mt-1 text-xs text-ink-500">
            Your dishes will be validated strictly against your personal diet and allergies.
          </p>
          <form onSubmit={handleJoin} className="mt-4 space-y-4">
            <div>
              <label className="mb-1 block text-xs font-semibold text-ink-600">
                Your Name
              </label>
              <Input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                required
                placeholder="e.g. Aarav"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-ink-600">
                Your Diet
              </label>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {SUPPORTED_DIETS.map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setDiet(d)}
                    className={`rounded-xl border py-2 text-xs font-bold capitalize ${
                      diet === d
                        ? 'border-brand-500 bg-brand-50 text-brand-700'
                        : 'border-stone-200'
                    }`}
                  >
                    {d}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-ink-600">
                Your Restricted Allergens
              </label>
              <div className="flex flex-wrap gap-1.5">
                {KNOWN_ALLERGENS.map((a) => {
                  const active = allergens.includes(a);
                  return (
                    <button
                      key={a}
                      type="button"
                      onClick={() =>
                        setAllergens((p) =>
                          p.includes(a) ? p.filter((x) => x !== a) : [...p, a],
                        )
                      }
                      className={`rounded-full border px-2.5 py-1 text-xs font-semibold ${
                        active
                          ? 'border-amber-400 bg-amber-100 text-amber-900'
                          : 'border-stone-200'
                      }`}
                    >
                      {active ? `✓ ${a}` : a}
                    </button>
                  );
                })}
              </div>
            </div>
            <Button type="submit" className="w-full">
              Join Group Order
            </Button>
          </form>
        </Card>
      )}

      {group && (
        <div className="mt-6 grid gap-6 lg:grid-cols-12">
          <div className="space-y-4 lg:col-span-7">
            <Card className="p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-bold text-ink-900">
                  {group.restaurantName ?? `Open Restaurants (${catalog?.city ?? ''})`}
                </p>
                <label className="flex items-center gap-2 text-xs font-semibold text-ink-700">
                  <input
                    type="checkbox"
                    checked={isShared}
                    onChange={(e) => setIsShared(e.target.checked)}
                  />
                  Mark as Shared Dish
                </label>
              </div>
            </Card>

            {catalog?.restaurants.slice(0, 8).map((rest) => (
              <Card key={rest.id} className="p-4">
                <div className="flex items-center justify-between">
                  <h3 className="font-bold text-ink-900">{rest.name}</h3>
                  <Badge tone="neutral">{rest.cuisine}</Badge>
                </div>
                <div className="mt-3 space-y-2">
                  {rest.dishes.slice(0, 6).map((dish) => (
                    <div
                      key={dish.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-stone-100 p-2.5 text-xs"
                    >
                      <div>
                        <p className="font-semibold text-ink-900">
                          {dish.name} • ₹{dish.price}
                        </p>
                        <p className="text-[11px] text-ink-500">
                          {dish.vegType} {dish.jainFriendly ? '• Jain' : ''}
                          {dish.allergens.length > 0
                            ? ` • Allergens: ${dish.allergens.join(', ')}`
                            : ''}
                        </p>
                        {!dish.policyCompatible && dish.policyBlockReason && (
                          <p className="text-[11px] text-rose-700">
                            Blocked for your profile: {dish.policyBlockReason}
                          </p>
                        )}
                      </div>
                      <Button
                        size="sm"
                        disabled={
                          group.status !== 'OPEN' || (!isShared && !dish.policyCompatible)
                        }
                        onClick={async () => {
                          setError(null);
                          try {
                            await apiFetch(`/api/group-orders/${group.id}/items`, {
                              method: 'POST',
                              headers: groupHeaders(),
                              body: JSON.stringify({
                                dishId: dish.id,
                                quantity: 1,
                                isShared,
                              }),
                            });
                          } catch (err) {
                            setError(
                              err instanceof ApiClientError
                                ? err.message
                                : 'Could not add dish.',
                            );
                          }
                        }}
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              </Card>
            ))}
          </div>

          <aside className="space-y-4 lg:col-span-5">
            <Card className="p-5">
              <div className="flex items-center justify-between">
                <h2 className="font-bold text-ink-900">Live Shared Cart</h2>
                <Badge tone="brand">{group.status}</Badge>
              </div>
              <p className="mt-1 text-xs text-ink-500">
                Aggregate Subtotal: <strong>₹{group.subtotal}</strong>
              </p>

              <div className="mt-3 flex flex-wrap gap-1.5">
                {group.participants.map((p) => (
                  <Badge key={p.id} tone="neutral">
                    {p.displayName} ({p.diet})
                  </Badge>
                ))}
              </div>

              <div className="mt-4 divide-y divide-stone-100">
                {group.items.map((item) => {
                  const mine = item.participantId === myParticipantId;
                  return (
                    <div
                      key={item.id}
                      className="flex items-center justify-between py-2.5 text-xs"
                    >
                      <div>
                        <p className="font-bold text-ink-900">
                          {item.dishName}{' '}
                          <span className="font-normal text-ink-500">
                            ({item.isShared ? 'Shared' : 'Individual'})
                          </span>
                        </p>
                        <p className="text-ink-500">
                          {item.participantName} • ₹{item.unitPrice} × {item.quantity}
                        </p>
                      </div>
                      {mine && group.status === 'OPEN' && (
                        <div className="flex items-center gap-1">
                          <Button
                            size="icon"
                            variant="outline"
                            className="h-6 w-6"
                            onClick={() =>
                              void apiFetch(
                                `/api/group-orders/${group.id}/items/${item.id}`,
                                {
                                  method: 'PATCH',
                                  headers: groupHeaders(),
                                  body: JSON.stringify({ quantity: item.quantity - 1 }),
                                },
                              )
                            }
                          >
                            {item.quantity === 1 ? (
                              <Trash2 className="h-3 w-3 text-rose-600" />
                            ) : (
                              <Minus className="h-3 w-3" />
                            )}
                          </Button>
                          <Button
                            size="icon"
                            variant="outline"
                            className="h-6 w-6"
                            onClick={() =>
                              void apiFetch(
                                `/api/group-orders/${group.id}/items/${item.id}`,
                                {
                                  method: 'PATCH',
                                  headers: groupHeaders(),
                                  body: JSON.stringify({ quantity: item.quantity + 1 }),
                                },
                              )
                            }
                          >
                            <Plus className="h-3 w-3" />
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="mt-4 rounded-xl bg-stone-50 p-3 text-[11px] text-ink-600">
                <ShieldCheck className="mr-1 inline h-3.5 w-3.5 text-brand-600" />
                Only the authenticated group organizer can lock, review combined dietary warnings, and place the final order.
              </div>
            </Card>
          </aside>
        </div>
      )}
    </div>
  );
}
