'use client';

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  SUPPORTED_CITIES,
  type SearchRestaurantsOutput,
} from '@twiggy/shared';
import {
  ChevronRight,
  Clock,
  CloudRain,
  CloudSun,
  MapPin,
  MessageSquare,
  Plus,
  Search,
  SlidersHorizontal,
  Star,
  Store,
  Sun,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import {
  Badge,
  Button,
  Card,
  CuisineTile,
  DietMark,
  Input,
  formatAllergenList,
  formatDietLabel,
  formatTimeRange,
} from '@/components/ui/primitives';
import { apiFetch, ApiClientError } from '@/lib/api';

const CUISINES = [
  'All',
  'South Indian',
  'North Indian',
  'Biryani',
  'Chinese',
  'Street Food',
  'Healthy',
  'Seafood',
  'Desserts',
];

function DiscoverContent() {
  const searchParams = useSearchParams();
  const { user, profile, refreshCart, loading: authLoading } = useAuth();

  const [city, setCity] = useState<string>('Bengaluru');
  const [cuisine, setCuisine] = useState<string>(searchParams.get('cuisine') ?? '');
  const [query, setQuery] = useState<string>(searchParams.get('query') ?? '');
  const [vegOnly, setVegOnly] = useState(false);
  const [jainFriendly, setJainFriendly] = useState(false);
  const [maxPrice, setMaxPrice] = useState('');
  const [minRating, setMinRating] = useState('');
  const [maxEta, setMaxEta] = useState('');
  const [minSpice, setMinSpice] = useState('');
  const [includeClosed, setIncludeClosed] = useState(false);
  const [showFilters, setShowFilters] = useState(false);

  const [data, setData] = useState<
    (SearchRestaurantsOutput & { blockedByPolicyCount?: number }) | null
  >(null);
  const [contextual, setContextual] = useState<{
    istTime: string;
    mealSlot: string;
    mealSlotLabel: string;
    weather: {
      available: boolean;
      observationType: string;
      category: string | null;
      temperatureC: number | null;
      conditionLabel: string;
      foodSuggestionPrompt: string | null;
    } | null;
    recommendations: Array<{
      dishId: string;
      dishName: string;
      restaurantName: string;
      price: number;
      estimatedEtaMinutes: number;
      reasonTags: string[];
    }>;
  } | null>(null);
  const [fetching, setFetching] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (profile?.city) setCity(profile.city);
  }, [profile?.city]);

  const loadRestaurants = useCallback(async () => {
    if (!user) return;
    setFetching(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      qs.set('city', city);
      if (cuisine) qs.set('cuisine', cuisine);
      if (query.trim()) qs.set('query', query.trim());
      if (vegOnly) qs.set('vegOnly', 'true');
      if (jainFriendly) qs.set('jainFriendly', 'true');
      if (maxPrice.trim()) qs.set('maxDishPrice', maxPrice.trim());
      if (minRating.trim()) qs.set('minRating', minRating.trim());
      if (maxEta.trim()) qs.set('maxEtaMinutes', maxEta.trim());
      if (minSpice.trim()) qs.set('minSpiceLevel', minSpice.trim());
      if (includeClosed) qs.set('includeClosed', 'true');
      qs.set('limit', '24');

      const res = await apiFetch<
        SearchRestaurantsOutput & { blockedByPolicyCount?: number }
      >(`/api/restaurants?${qs.toString()}`);
      setData(res);
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : 'Could not load restaurants right now.',
      );
    } finally {
      setFetching(false);
    }
  }, [
    user,
    city,
    cuisine,
    query,
    vegOnly,
    jainFriendly,
    maxPrice,
    minRating,
    maxEta,
    minSpice,
    includeClosed,
  ]);

  useEffect(() => {
    if (user) {
      void loadRestaurants();
      void apiFetch<typeof contextual>('/api/recommendations/contextual?limit=4')
        .then((res) => setContextual(res))
        .catch(() => {});
    }
  }, [user, loadRestaurants]);

  const handleQuickAdd = async (dishId: string, dishName: string) => {
    setFeedback(null);
    setError(null);
    try {
      await apiFetch('/api/cart/items', {
        method: 'POST',
        body: JSON.stringify({ dishId, quantity: 1 }),
      });
      await refreshCart();
      setFeedback(`Added ${dishName} to your cart.`);
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : 'Could not add this dish to your cart.',
      );
    }
  };

  const activeFilterCount = [
    maxPrice,
    minRating,
    maxEta,
    minSpice,
    vegOnly ? '1' : '',
    jainFriendly ? '1' : '',
    includeClosed ? '1' : '',
  ].filter(Boolean).length;

  const clearFilters = () => {
    setCuisine('');
    setQuery('');
    setVegOnly(false);
    setJainFriendly(false);
    setMaxPrice('');
    setMinRating('');
    setMaxEta('');
    setMinSpice('');
    setIncludeClosed(false);
  };

  if (!authLoading && !user) {
    return (
      <div className="mx-auto max-w-md px-4 py-20 text-center">
        <Card className="p-8">
          <Store className="mx-auto h-9 w-9 text-ink-300" />
          <h1 className="mt-4 text-xl font-bold text-ink-900">
            Sign in to browse restaurants
          </h1>
          <p className="mt-2 text-sm text-ink-500">
            We tailor delivery times, menus, and allergy safety to your account.
          </p>
          <div className="mt-6 flex justify-center gap-3">
            <Link href="/login">
              <Button>Sign in</Button>
            </Link>
            <Link href="/signup">
              <Button variant="outline">Create account</Button>
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 sm:py-8">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-[-0.025em] text-ink-900 sm:text-3xl">
            Restaurants in {city}
          </h1>
          <p className="mt-1 text-sm text-ink-500">
            {data
              ? `${data.totalMatches} open ${data.totalMatches === 1 ? 'kitchen' : 'kitchens'} matching your preferences`
              : 'Loading available kitchens near you'}
          </p>
        </div>

        <Link href="/chat">
          <Button variant="outline" size="sm">
            <MessageSquare className="h-3.5 w-3.5 text-brand-500" />
            Ask Genie instead
          </Button>
        </Link>
      </div>

      {/* Search + City + Filter Toggle */}
      <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-400" />
          <Input
            className="h-11 pl-10"
            placeholder="Search biryani, dosa, paneer, or a restaurant..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div className="flex items-center gap-2">
          <select
            aria-label="City"
            value={city}
            onChange={(e) => setCity(e.target.value)}
            className="h-11 rounded-xl border border-line bg-surface px-3.5 text-sm font-medium text-ink-900 focus:border-brand-500 focus:outline-none"
          >
            {SUPPORTED_CITIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>

          <Button
            type="button"
            variant={showFilters || activeFilterCount > 0 ? 'secondary' : 'outline'}
            className="h-11 shrink-0"
            onClick={() => setShowFilters((v) => !v)}
          >
            <SlidersHorizontal className="h-4 w-4" />
            <span>Filters</span>
            {activeFilterCount > 0 && (
              <span className="tabular-nums ml-0.5 rounded-full bg-white/20 px-1.5 text-[11px]">
                {activeFilterCount}
              </span>
            )}
          </Button>
        </div>
      </div>

      {/* Cuisine Chip Strip */}
      <div className="no-scrollbar mt-4 flex items-center gap-2 overflow-x-auto pb-1">
        {CUISINES.map((item) => {
          const val = item === 'All' ? '' : item;
          const active = cuisine === val;
          return (
            <button
              key={item}
              type="button"
              onClick={() => setCuisine(val)}
              className={`shrink-0 rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors ${
                active
                  ? 'border-ink-900 bg-ink-900 text-white'
                  : 'border-line bg-surface text-ink-700 hover:bg-linen'
              }`}
            >
              {item}
            </button>
          );
        })}

        <span className="mx-1 h-4 w-px shrink-0 bg-line" />

        <button
          type="button"
          onClick={() => setVegOnly((v) => !v)}
          className={`shrink-0 rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors ${
            vegOnly
              ? 'border-herb-600 bg-herb-50 text-herb-700'
              : 'border-line bg-surface text-ink-700 hover:bg-linen'
          }`}
        >
          Veg only
        </button>

        <button
          type="button"
          onClick={() => setJainFriendly((v) => !v)}
          className={`shrink-0 rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors ${
            jainFriendly
              ? 'border-herb-600 bg-herb-50 text-herb-700'
              : 'border-line bg-surface text-ink-700 hover:bg-linen'
          }`}
        >
          Jain
        </button>
      </div>

      {/* Expandable Filter Panel */}
      {showFilters && (
        <Card className="mt-3 p-4 sm:p-5">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-ink-500">
                Max dish price (₹)
              </label>
              <Input
                type="number"
                placeholder="300"
                value={maxPrice}
                onChange={(e) => setMaxPrice(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-ink-500">
                Max delivery time (min)
              </label>
              <Input
                type="number"
                placeholder="35"
                value={maxEta}
                onChange={(e) => setMaxEta(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-ink-500">
                Minimum rating
              </label>
              <Input
                type="number"
                step="0.1"
                min="0"
                max="5"
                placeholder="4.0"
                value={minRating}
                onChange={(e) => setMinRating(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-ink-500">
                Minimum spice level (0–5)
              </label>
              <Input
                type="number"
                min="0"
                max="5"
                placeholder="2"
                value={minSpice}
                onChange={(e) => setMinSpice(e.target.value)}
              />
            </div>
          </div>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-ink-700">
              <input
                type="checkbox"
                checked={includeClosed}
                onChange={(e) => setIncludeClosed(e.target.checked)}
                className="rounded border-line accent-brand-500"
              />
              Show closed restaurants
            </label>
            <button
              type="button"
              onClick={clearFilters}
              className="text-xs font-medium text-brand-600 hover:text-brand-700"
            >
              Reset all filters
            </button>
          </div>
        </Card>
      )}

      {/* Calm Contextual Picks Strip */}
      {contextual && contextual.recommendations.length > 0 && (
        <section className="mt-6 rounded-2xl bg-linen p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-ink-700">
              <span className="inline-flex items-center gap-1.5 text-ink-900 font-semibold">
                <Sun className="h-3.5 w-3.5 text-brand-500" />
                {contextual.mealSlotLabel} picks
              </span>
              {contextual.weather?.available && (
                <span className="inline-flex items-center gap-1 text-ink-500">
                  ·
                  {contextual.weather.category === 'rainy' ? (
                    <CloudRain className="h-3.5 w-3.5 text-sky-600" />
                  ) : (
                    <CloudSun className="h-3.5 w-3.5 text-amber-600" />
                  )}
                  {contextual.weather.conditionLabel}
                </span>
              )}
            </div>
            <Link
              href="/profile"
              className="text-xs font-medium text-ink-500 hover:text-ink-900"
            >
              Preferences
            </Link>
          </div>
          <div className="mt-3 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            {contextual.recommendations.map((rec) => (
              <div
                key={rec.dishId}
                className="flex items-center justify-between gap-2 rounded-xl border border-line bg-surface px-3.5 py-2.5"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-ink-900">
                    {rec.dishName}
                  </p>
                  <p className="tabular-nums truncate text-xs text-ink-500">
                    {rec.restaurantName} · ₹{rec.price} · {rec.estimatedEtaMinutes} min
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void handleQuickAdd(rec.dishId, rec.dishName)}
                  aria-label={`Add ${rec.dishName}`}
                >
                  <Plus className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Feedback Banners */}
      {feedback && (
        <div className="mt-4 flex items-center justify-between rounded-xl border border-herb-200 bg-herb-50 px-4 py-3 text-sm text-herb-700">
          <span>{feedback}</span>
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
      {data && (data.blockedByPolicyCount ?? 0) > 0 && (
        <p className="mt-4 text-xs text-ink-500">
          {data.blockedByPolicyCount}{' '}
          {data.blockedByPolicyCount === 1 ? 'dish was' : 'dishes were'} hidden to
          match your {formatDietLabel(profile?.diet ?? 'veg').toLowerCase()} and
          allergy preferences.
        </p>
      )}

      {/* Restaurant Grid */}
      {fetching ? (
        <div className="mt-6 grid gap-5 md:grid-cols-2">
          {[1, 2, 3, 4].map((n) => (
            <div
              key={n}
              className="h-64 animate-pulse rounded-2xl border border-line bg-linen/70"
            />
          ))}
        </div>
      ) : data && data.restaurants.length === 0 ? (
        <Card className="mt-8 p-12 text-center">
          <Store className="mx-auto h-9 w-9 text-ink-300" />
          <h2 className="mt-3 text-lg font-semibold text-ink-900">
            No matching restaurants right now
          </h2>
          <p className="mx-auto mt-1.5 max-w-md text-sm text-ink-500">
            {data.emptyReasonBreakdown?.closedRestaurants?.length
              ? `Nearby kitchens are currently closed. Next opening starts at ${data.emptyReasonBreakdown.closedRestaurants[0]?.nextOpenTimeIst ?? 'regular hours'}.`
              : data.emptyReasonBreakdown?.budgetMismatchCount
                ? `Matching dishes start at ₹${data.emptyReasonBreakdown.lowestBudgetExceededPrice}. Try raising your max price.`
                : 'Try adjusting your search or relaxing one of your filters.'}
          </p>
          <div className="mt-5 flex justify-center gap-3">
            <Button variant="outline" onClick={clearFilters}>
              Clear filters
            </Button>
            <Button
              variant="ghost"
              onClick={() => setIncludeClosed(true)}
            >
              Show closed kitchens
            </Button>
          </div>
        </Card>
      ) : (
        <div className="mt-6 grid gap-5 md:grid-cols-2">
          {data?.restaurants.map((rest) => (
            <Card
              key={rest.id}
              className="flex min-w-0 flex-col justify-between p-5 transition-colors hover:border-stone-300"
            >
              <div className="min-w-0">
                <div className="flex items-start gap-3.5">
                  <CuisineTile name={rest.name} cuisine={rest.cuisine} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <Link
                        href={`/restaurants/${rest.id}`}
                        className="truncate text-base font-semibold tracking-[-0.01em] text-ink-900 hover:text-brand-600 sm:text-lg"
                      >
                        {rest.name}
                      </Link>
                      <span className="tabular-nums inline-flex shrink-0 items-center gap-1 rounded-lg bg-linen px-2 py-0.5 text-xs font-semibold text-ink-900">
                        <Star className="h-3 w-3 fill-brand-500 text-brand-500" />
                        {rest.rating.toFixed(1)}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-ink-500">
                      {rest.cuisine} · {'₹'.repeat(rest.priceBand)} ·{' '}
                      {formatTimeRange(rest.openHours)}
                    </p>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-500">
                      <span className="tabular-nums inline-flex items-center gap-1">
                        <Clock className="h-3 w-3 text-ink-400" />
                        {rest.estimatedMinEtaMinutes} min
                      </span>
                      <span className="tabular-nums inline-flex items-center gap-1">
                        <MapPin className="h-3 w-3 text-ink-400" />
                        {rest.distanceKm} km
                      </span>
                      {rest.availableNow ? (
                        <span className="font-medium text-herb-700">Open now</span>
                      ) : (
                        <span className="font-medium text-rose-700">
                          {rest.nextOpenTimeIst
                            ? `Opens ${rest.nextOpenTimeIst}`
                            : 'Closed'}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Top matching dishes */}
                <div className="mt-4 divide-y divide-line border-t border-line">
                  {rest.matchingDishes.slice(0, 3).map((dish) => (
                    <div
                      key={dish.id}
                      className="flex items-center justify-between gap-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <DietMark type={dish.vegType} />
                          <p className="truncate text-sm font-medium text-ink-900">
                            {dish.name}
                          </p>
                        </div>
                        <p className="mt-0.5 pl-[22px] text-[11px] text-ink-400">
                          {dish.jainFriendly ? 'Jain friendly · ' : ''}
                          {dish.estimatedEtaMinutes} min
                          {dish.allergens.length > 0
                            ? ` · Contains ${formatAllergenList(dish.allergens)}`
                            : ''}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2.5">
                        <span className="tabular-nums text-sm font-semibold text-ink-900">
                          ₹{dish.price}
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!rest.availableNow || !dish.policyCompatible}
                          onClick={() => void handleQuickAdd(dish.id, dish.name)}
                        >
                          Add
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="mt-2 flex items-center justify-between border-t border-line pt-3">
                <span className="text-xs text-ink-400">
                  {rest.matchingDishes.length}{' '}
                  {rest.matchingDishes.length === 1 ? 'dish' : 'dishes'} available
                </span>
                <Link
                  href={`/restaurants/${rest.id}`}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-brand-600 hover:text-brand-700"
                >
                  Full menu
                  <ChevronRight className="h-3.5 w-3.5" />
                </Link>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

export default function DiscoverPage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-7xl px-4 py-10">
          <div className="h-64 animate-pulse rounded-2xl border border-line bg-linen/70" />
        </div>
      }
    >
      <DiscoverContent />
    </Suspense>
  );
}
