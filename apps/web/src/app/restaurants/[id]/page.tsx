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
  ShoppingBag,
  Star,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import {
  Badge,
  Button,
  Card,
  CuisineTile,
  DietMark,
  formatAllergenList,
  formatTimeRange,
} from '@/components/ui/primitives';
import { apiFetch, ApiClientError } from '@/lib/api';

function spiceLabel(level: number): string {
  if (level <= 0) return 'No spice';
  if (level === 1) return 'Mild';
  if (level === 2) return 'Medium';
  if (level === 3) return 'Spicy';
  return 'Hot';
}

export default function RestaurantDetailPage() {
  const params = useParams<{ id: string }>();
  const restaurantId = params?.id ?? '';
  const { user, cart, refreshCart } = useAuth();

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
        err instanceof ApiClientError ? err.message : 'Could not load this menu.',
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
      setNotice(`Added ${dishName} to your cart.`);
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.message : 'Could not add this dish.',
      );
    }
  };

  if (loading) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-10">
        <div className="h-56 animate-pulse rounded-2xl border border-line bg-linen/70" />
      </div>
    );
  }

  if (!menu) {
    return (
      <div className="mx-auto max-w-md px-4 py-16 text-center">
        <Card className="p-8">
          <p className="text-sm text-rose-700">
            {error ?? 'This restaurant is unavailable right now.'}
          </p>
          <Link href="/discover" className="mt-5 inline-block">
            <Button variant="outline">Back to restaurants</Button>
          </Link>
        </Card>
      </div>
    );
  }

  const { restaurant, dishes } = menu;

  return (
    <div
      className={`mx-auto max-w-4xl px-4 py-6 sm:px-6 sm:py-8 ${
        cart && cart.itemCount > 0 ? 'pb-28' : ''
      }`}
    >
      <Link
        href="/discover"
        className="inline-flex items-center gap-1.5 text-sm font-medium text-ink-500 hover:text-ink-900"
      >
        <ArrowLeft className="h-4 w-4" />
        All restaurants
      </Link>

      {/* Editorial Restaurant Header */}
      <Card className="mt-4 p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-4">
            <CuisineTile
              name={restaurant.name}
              cuisine={restaurant.cuisine}
              size="lg"
            />
            <div>
              <h1 className="text-2xl font-bold tracking-[-0.025em] text-ink-900 sm:text-3xl">
                {restaurant.name}
              </h1>
              <p className="mt-1 text-sm text-ink-500">
                {restaurant.cuisine} · {restaurant.city} ·{' '}
                {formatTimeRange(restaurant.openHours)}
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-500">
                <span className="tabular-nums inline-flex items-center gap-1">
                  <MapPin className="h-3.5 w-3.5 text-ink-400" />
                  {restaurant.distanceKm} km away
                </span>
                {restaurant.availableNow ? (
                  <span className="font-medium text-herb-700">Open now</span>
                ) : (
                  <span className="font-medium text-rose-700">
                    {restaurant.nextOpenTimeIst
                      ? `Closed · Opens ${restaurant.nextOpenTimeIst}`
                      : 'Closed right now'}
                  </span>
                )}
              </div>
            </div>
          </div>

          <span className="tabular-nums inline-flex items-center gap-1 rounded-xl bg-linen px-3 py-1.5 text-sm font-semibold text-ink-900">
            <Star className="h-4 w-4 fill-brand-500 text-brand-500" />
            {restaurant.rating.toFixed(1)}
          </span>
        </div>

        {restaurant.description && (
          <p className="mt-4 text-sm leading-relaxed text-ink-500">
            {restaurant.description}
          </p>
        )}

        {!restaurant.availableNow && (
          <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
            This kitchen is closed right now and isn&apos;t accepting orders.
            {restaurant.nextOpenTimeIst
              ? ` Next opening: ${restaurant.nextOpenTimeIst}.`
              : ''}
          </div>
        )}

        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
          <p className="text-xs text-ink-400">
            Allergy details come from restaurant listings. Cross-contact may occur during preparation.
          </p>
          <button
            type="button"
            onClick={() => setOnlyEligible((v) => !v)}
            className={`shrink-0 rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors ${
              onlyEligible
                ? 'border-herb-600 bg-herb-50 text-herb-700'
                : 'border-line bg-surface text-ink-700 hover:bg-linen'
            }`}
          >
            {onlyEligible ? 'Showing safe dishes only' : 'Safe for my diet only'}
          </button>
        </div>
      </Card>

      {notice && (
        <div className="mt-4 flex items-center justify-between rounded-xl border border-herb-200 bg-herb-50 px-4 py-3 text-sm text-herb-700">
          <span>{notice}</span>
          <Link href="/cart" className="font-semibold underline underline-offset-2">
            View cart
          </Link>
        </div>
      )}
      {error && (
        <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      {/* Clean Single-Column Menu */}
      <div className="mt-6">
        <h2 className="mb-3 text-sm font-semibold text-ink-500">
          Menu · {dishes.length} {dishes.length === 1 ? 'dish' : 'dishes'}
        </h2>
        <Card className="divide-y divide-line overflow-hidden">
          {dishes.map((dish) => {
            const blocked = !dish.policyCompatible;
            return (
              <div
                key={dish.id}
                className={`flex items-start justify-between gap-4 p-4 sm:p-5 ${
                  blocked ? 'bg-canvas/70 opacity-75' : 'bg-surface'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <DietMark type={dish.vegType} />
                    <span className="text-[15px] font-semibold text-ink-900">
                      {dish.name}
                    </span>
                    {dish.jainFriendly && <Badge tone="emerald">Jain</Badge>}
                    {blocked && <Badge tone="rose">Not for your diet</Badge>}
                  </div>

                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 pl-[22px] text-xs text-ink-500">
                    <span className="tabular-nums font-semibold text-ink-900">
                      ₹{dish.price}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3 w-3 text-ink-400" />
                      {dish.estimatedEtaMinutes} min
                    </span>
                    {dish.spiceLevel > 0 && (
                      <span className="inline-flex items-center gap-1">
                        <Flame className="h-3 w-3 text-brand-500" />
                        {spiceLabel(dish.spiceLevel)}
                      </span>
                    )}
                    <span className="tabular-nums inline-flex items-center gap-1">
                      <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
                      {dish.rating.toFixed(1)}
                    </span>
                    {dish.allergens.length > 0 && (
                      <span className="text-amber-800">
                        Contains {formatAllergenList(dish.allergens)}
                      </span>
                    )}
                  </div>

                  {blocked && dish.policyBlockReason && (
                    <p className="mt-1.5 pl-[22px] text-xs text-rose-700">
                      {dish.policyBlockReason}
                    </p>
                  )}
                </div>

                <Button
                  size="sm"
                  variant={blocked ? 'outline' : 'primary'}
                  disabled={!restaurant.availableNow || blocked}
                  onClick={() => void handleAdd(dish.id, dish.name)}
                  className="shrink-0"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add
                </Button>
              </div>
            );
          })}
        </Card>
      </div>

      {/* Compact Sticky Cart Bar */}
      {cart && cart.itemCount > 0 && (
        <div className="fixed inset-x-4 bottom-20 z-30 mx-auto max-w-md md:bottom-6">
          <Link
            href="/cart"
            className="flex items-center justify-between rounded-2xl bg-ink-900 px-5 py-3.5 text-sm text-white shadow-soft transition-colors hover:bg-ink-700"
          >
            <span className="inline-flex items-center gap-2 font-medium">
              <ShoppingBag className="h-4 w-4" />
              {cart.itemCount} {cart.itemCount === 1 ? 'item' : 'items'} in cart
            </span>
            <span className="tabular-nums font-semibold">
              ₹
              {cart.totalPayable ??
                cart.subtotal + (cart.deliveryFee ?? 0) + (cart.taxAmount ?? 0)}{' '}
              →
            </span>
          </Link>
        </div>
      )}
    </div>
  );
}
