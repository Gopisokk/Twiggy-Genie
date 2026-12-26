'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import type { GetMenuOutput } from '@twiggy/shared';
import {
  ArrowLeft,
  Clock,
  Flame,
  MapPin,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Star,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { Badge, Button, Card } from '@/components/ui/primitives';
import { apiFetch, ApiClientError } from '@/lib/api';

export default function RestaurantDetailPage() {
  const params = useParams<{ id: string }>();
  const restaurantId = params?.id ?? '';
  const { user, refreshCart } = useAuth();

  const [menu, setMenu] = useState<GetMenuOutput | null>(null);
  const [loading, setLoading] = useState(true);
  const [onlyEligible, setOnlyEligible] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadMenu = useCallback(async () => {
    if (!user || !restaurantId) return;
    setLoading(true);
    setError(null);
    try {
      const qs = onlyEligible ? '?onlyEligibleForUser=true' : '';
      const res = await apiFetch<GetMenuOutput>(
        `/api/restaurants/${encodeURIComponent(restaurantId)}/menu${qs}`,
      );
      setMenu(res);
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.message : 'Could not load restaurant menu.',
      );
    } finally {
      setLoading(false);
    }
  }, [user, restaurantId, onlyEligible]);

  useEffect(() => {
    void loadMenu();
  }, [loadMenu]);

  const handleAdd = async (dishId: string, dishName: string) => {
    setError(null);
    setNotice(null);
    try {
      await apiFetch('/api/cart/items', {
        method: 'POST',
        body: JSON.stringify({ dishId, quantity: 1 }),
      });
      await refreshCart();
      setNotice(`Added "${dishName}" to cart.`);
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.message : 'Failed to add dish to cart.',
      );
    }
  };

  if (loading) {
    return (
      <div className="mx-auto max-w-5xl px-4 py-10">
        <Card className="h-64 animate-pulse bg-stone-100" />
      </div>
    );
  }

  if (!menu) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-12">
        <Card className="p-8 text-center">
          <p className="text-rose-700">{error ?? 'Restaurant unavailable.'}</p>
          <Link href="/discover" className="mt-4 inline-block">
            <Button variant="outline">Back to Discovery</Button>
          </Link>
        </Card>
      </div>
    );
  }

  const { restaurant, dishes, allergenNotice } = menu;

  return (
    <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      <Link
        href="/discover"
        className="inline-flex items-center gap-1.5 text-sm font-semibold text-ink-600 hover:text-brand-600"
      >
        <ArrowLeft className="h-4 w-4" />
        Back to Discovery
      </Link>

      <Card className="mt-4 p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-extrabold text-ink-900 sm:text-3xl">
                {restaurant.name}
              </h1>
              <Badge tone="neutral">{restaurant.id}</Badge>
              {restaurant.availableNow ? (
                <Badge tone="emerald">Open Now</Badge>
              ) : (
                <Badge tone="rose">Closed</Badge>
              )}
            </div>
            <p className="mt-1 text-sm text-ink-600">
              {restaurant.cuisine} • {restaurant.city} • {restaurant.openHours} IST
            </p>
            <p className="mt-2 rounded-lg bg-stone-50 px-3 py-2 text-xs text-ink-500">
              Catalog description (untrusted data): {restaurant.description}
            </p>
          </div>
          <div className="text-right">
            <Badge tone="brand" className="gap-1 text-sm">
              <Star className="h-3.5 w-3.5 fill-current" />
              {restaurant.rating.toFixed(1)}
            </Badge>
            <p className="mt-2 flex items-center justify-end gap-1 text-xs text-ink-500">
              <MapPin className="h-3.5 w-3.5 text-brand-500" />
              {restaurant.distanceKm} km from delivery point
            </p>
          </div>
        </div>

        {!restaurant.availableNow && (
          <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
            {restaurant.availabilityReason} Orders cannot be placed while closed.
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-stone-100 pt-4">
          <p className="text-xs text-ink-500">{allergenNotice}</p>
          <button
            type="button"
            onClick={() => setOnlyEligible((v) => !v)}
            className={`rounded-full border px-3 py-1 text-xs font-semibold ${
              onlyEligible
                ? 'border-emerald-500 bg-emerald-50 text-emerald-700'
                : 'border-stone-200 bg-white text-ink-700'
            }`}
          >
            {onlyEligible ? 'Showing Safe Dishes Only' : 'Show Only Safe Dishes'}
          </button>
        </div>
      </Card>

      {notice && (
        <div className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {notice}
        </div>
      )}
      {error && (
        <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {error}
        </div>
      )}

      <div className="mt-6 grid gap-3">
        {dishes.map((dish) => (
          <Card
            key={dish.id}
            className={`p-4 ${
              dish.policyCompatible ? 'bg-white' : 'border-rose-100 bg-rose-50/40'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-bold text-ink-900">{dish.name}</span>
                  <Badge tone="neutral">{dish.id}</Badge>
                  <Badge
                    tone={
                      dish.vegType === 'veg'
                        ? 'emerald'
                        : dish.vegType === 'egg'
                          ? 'amber'
                          : 'rose'
                    }
                  >
                    {dish.vegType}
                  </Badge>
                  {dish.jainFriendly && <Badge tone="sky">Jain Friendly</Badge>}
                  {dish.policyCompatible ? (
                    <Badge tone="emerald" className="gap-1">
                      <ShieldCheck className="h-3 w-3" />
                      Compatible
                    </Badge>
                  ) : (
                    <Badge tone="rose" className="gap-1">
                      <ShieldAlert className="h-3 w-3" />
                      Blocked
                    </Badge>
                  )}
                </div>

                <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-ink-500">
                  <span className="inline-flex items-center gap-1">
                    <Flame className="h-3.5 w-3.5 text-brand-500" />
                    Spice {dish.spiceLevel}/5
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3.5 w-3.5 text-brand-500" />
                    Prep {dish.prepMinutes}m • ETA {dish.estimatedEtaMinutes}m
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
                    {dish.rating.toFixed(1)}
                  </span>
                  <span>
                    Allergens:{' '}
                    {dish.allergens.length > 0
                      ? dish.allergens.join(', ')
                      : 'none listed'}
                  </span>
                </div>

                {!dish.policyCompatible && dish.policyBlockReason && (
                  <p className="mt-1.5 text-xs font-medium text-rose-700">
                    {dish.policyBlockReason}
                  </p>
                )}
              </div>

              <div className="flex items-center gap-3">
                <span className="text-lg font-extrabold text-ink-900">
                  ₹{dish.price}
                </span>
                <Button
                  size="sm"
                  disabled={!restaurant.availableNow || !dish.policyCompatible}
                  onClick={() => handleAdd(dish.id, dish.name)}
                >
                  <Plus className="h-4 w-4" />
                  Add
                </Button>
              </div>
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
