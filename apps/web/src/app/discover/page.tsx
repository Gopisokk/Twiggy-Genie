'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  SUPPORTED_CITIES,
  type SearchRestaurantsOutput,
} from '@twiggy/shared';
import {
  Clock,
  CloudRain,
  CloudSun,
  Flame,
  MapPin,
  Plus,
  Search,
  ShieldAlert,
  Star,
  Store,
  Sun,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';
import { apiFetch, ApiClientError } from '@/lib/api';

const CUISINES = [
  '',
  'South Indian',
  'North Indian',
  'Chinese',
  'Biryani',
  'Street Food',
  'Healthy',
  'Seafood',
  'Desserts',
];

export default function DiscoverPage() {
  const { user, profile, refreshCart, loading: authLoading } = useAuth();

  const [city, setCity] = useState<string>('Bengaluru');
  const [cuisine, setCuisine] = useState<string>('');
  const [query, setQuery] = useState<string>('');
  const [vegOnly, setVegOnly] = useState(false);
  const [jainFriendly, setJainFriendly] = useState(false);
  const [maxPrice, setMaxPrice] = useState('');
  const [minRating, setMinRating] = useState('');
  const [maxEta, setMaxEta] = useState('');
  const [minSpice, setMinSpice] = useState('');
  const [includeClosed, setIncludeClosed] = useState(false);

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
    if (profile?.city) {
      setCity(profile.city);
    }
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
      qs.set('limit', '20');

      const res = await apiFetch<
        SearchRestaurantsOutput & { blockedByPolicyCount?: number }
      >(`/api/restaurants?${qs.toString()}`);
      setData(res);
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : 'Failed to search restaurants.',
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
      setFeedback(`Added "${dishName}" (${dishId}) to cart.`);
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : 'Could not add dish to cart.',
      );
    }
  };

  if (!authLoading && !user) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center">
        <Card className="p-8">
          <h1 className="text-2xl font-bold">Sign in to discover restaurants</h1>
          <p className="mt-2 text-sm text-ink-500">
            Restaurant ETAs, dietary filtering, and allergen checks use your authenticated
            profile.
          </p>
          <div className="mt-6 flex justify-center gap-3">
            <Link href="/login">
              <Button>Log In / Eval Session</Button>
            </Link>
            <Link href="/signup">
              <Button variant="outline">Sign Up</Button>
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl font-extrabold tracking-tight text-ink-900">
            Food Discovery
          </h1>
          <p className="mt-1 text-sm text-ink-500">
            Backend-enforced filters with live IST schedule checks and Haversine ETAs.
            {data && ` IST time: ${data.istTime} • ${data.totalMatches} matching restaurant(s).`}
          </p>
        </div>
        <Link href="/chat">
          <Button variant="outline" size="sm">
            Ask Genie Instead
          </Button>
        </Link>
      </div>

      {contextual && contextual.recommendations.length > 0 && (
        <Card className="mt-5 border-brand-200 bg-gradient-to-r from-brand-50/60 to-amber-50/40 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="brand" className="gap-1">
                <Sun className="h-3 w-3" />
                {contextual.istTime} IST • {contextual.mealSlotLabel}
              </Badge>
              {contextual.weather && (
                <Badge tone="neutral" className="gap-1">
                  {contextual.weather.category === 'rainy' ? (
                    <CloudRain className="h-3 w-3 text-blue-600" />
                  ) : (
                    <CloudSun className="h-3 w-3 text-amber-600" />
                  )}
                  {contextual.weather.available
                    ? `${contextual.weather.conditionLabel} (${contextual.weather.observationType})`
                    : 'Live weather unavailable'}
                </Badge>
              )}
            </div>
            <Link href="/profile" className="text-xs font-semibold text-brand-700 hover:underline">
              Personalization settings
            </Link>
          </div>
          {contextual.weather?.available && contextual.weather.foodSuggestionPrompt && (
            <p className="mt-1.5 text-xs text-ink-700">
              {contextual.weather.foodSuggestionPrompt}
            </p>
          )}
          <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {contextual.recommendations.map((rec) => (
              <div
                key={rec.dishId}
                className="flex items-center justify-between gap-2 rounded-xl border border-stone-200 bg-white px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <p className="truncate font-bold text-ink-900">{rec.dishName}</p>
                  <p className="truncate text-[11px] text-ink-500">
                    {rec.restaurantName} • ₹{rec.price} • {rec.estimatedEtaMinutes}m
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void handleQuickAdd(rec.dishId, rec.dishName)}
                >
                  <Plus className="h-3 w-3" />
                </Button>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card className="mt-6 p-4 sm:p-5">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
          <div className="lg:col-span-2">
            <label className="mb-1 block text-xs font-semibold text-ink-500">
              Search dish or restaurant
            </label>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-ink-300" />
              <Input
                className="pl-9"
                placeholder="e.g. biryani, dosa, paneer..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-ink-500">
              City
            </label>
            <select
              value={city}
              onChange={(e) => setCity(e.target.value)}
              className="h-10 w-full rounded-xl border border-stone-200 bg-white px-3 text-sm"
            >
              {SUPPORTED_CITIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-ink-500">
              Cuisine
            </label>
            <select
              value={cuisine}
              onChange={(e) => setCuisine(e.target.value)}
              className="h-10 w-full rounded-xl border border-stone-200 bg-white px-3 text-sm"
            >
              {CUISINES.map((c) => (
                <option key={c || 'all'} value={c}>
                  {c || 'All Cuisines'}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-ink-500">
              Max Price (₹)
            </label>
            <Input
              type="number"
              placeholder="e.g. 300"
              value={maxPrice}
              onChange={(e) => setMaxPrice(e.target.value)}
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-ink-500">
              Max ETA (min)
            </label>
            <Input
              type="number"
              placeholder="e.g. 30"
              value={maxEta}
              onChange={(e) => setMaxEta(e.target.value)}
            />
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-stone-100 pt-4">
          <div className="flex items-center gap-2">
            <label className="text-xs font-semibold text-ink-500">Min Rating</label>
            <Input
              type="number"
              step="0.1"
              min="0"
              max="5"
              className="h-8 w-20 text-xs"
              placeholder="4.0"
              value={minRating}
              onChange={(e) => setMinRating(e.target.value)}
            />
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs font-semibold text-ink-500">Min Spice (0-5)</label>
            <Input
              type="number"
              min="0"
              max="5"
              className="h-8 w-16 text-xs"
              placeholder="3"
              value={minSpice}
              onChange={(e) => setMinSpice(e.target.value)}
            />
          </div>

          <button
            type="button"
            onClick={() => setVegOnly((v) => !v)}
            className={`rounded-full border px-3 py-1 text-xs font-semibold ${
              vegOnly
                ? 'border-emerald-500 bg-emerald-50 text-emerald-700'
                : 'border-stone-200 bg-white text-ink-700'
            }`}
          >
            Veg Only
          </button>
          <button
            type="button"
            onClick={() => setJainFriendly((v) => !v)}
            className={`rounded-full border px-3 py-1 text-xs font-semibold ${
              jainFriendly
                ? 'border-emerald-500 bg-emerald-50 text-emerald-700'
                : 'border-stone-200 bg-white text-ink-700'
            }`}
          >
            Jain Friendly
          </button>
          <button
            type="button"
            onClick={() => setIncludeClosed((v) => !v)}
            className={`rounded-full border px-3 py-1 text-xs font-semibold ${
              includeClosed
                ? 'border-stone-800 bg-stone-800 text-white'
                : 'border-stone-200 bg-white text-ink-700'
            }`}
          >
            Show Closed / Off-Hours
          </button>
        </div>
      </Card>

      {feedback && (
        <div className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {feedback}
        </div>
      )}
      {error && (
        <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {error}
        </div>
      )}
      {data && (data.blockedByPolicyCount ?? 0) > 0 && (
        <div className="mt-4 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>
            {data.blockedByPolicyCount} dish match(es) were automatically hidden because
            they conflict with your {profile?.diet} diet or allergen profile.
          </span>
        </div>
      )}

      {fetching ? (
        <div className="mt-8 grid gap-5 md:grid-cols-2">
          {[1, 2, 3, 4].map((n) => (
            <Card key={n} className="h-56 animate-pulse bg-stone-100" />
          ))}
        </div>
      ) : data && data.restaurants.length === 0 ? (
        <Card className="mt-8 p-10 text-center">
          <Store className="mx-auto h-10 w-10 text-ink-300" />
          <h2 className="mt-3 text-lg font-bold text-ink-900">
            No matching open restaurants found
          </h2>
          <p className="mt-1 text-sm text-ink-500">
            Try relaxing price, ETA, spice, or toggle &ldquo;Show Closed / Off-Hours&rdquo;.
          </p>
        </Card>
      ) : (
        <div className="mt-6 grid gap-5 md:grid-cols-2">
          {data?.restaurants.map((rest) => (
            <Card key={rest.id} className="flex min-w-0 flex-col justify-between p-4 sm:p-5">
              <div className="min-w-0">
                <div className="flex items-start justify-between gap-2 sm:gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        href={`/restaurants/${rest.id}`}
                        className="text-lg font-bold text-ink-900 hover:text-brand-600"
                      >
                        {rest.name}
                      </Link>
                      <Badge tone="neutral">{rest.id}</Badge>
                      {rest.availableNow ? (
                        <Badge tone="emerald">Open</Badge>
                      ) : (
                        <Badge tone="rose">Closed</Badge>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs font-medium text-ink-500">
                      {rest.cuisine} • {rest.openHours} IST •{' '}
                      {'₹'.repeat(rest.priceBand)}
                    </p>
                  </div>
                  <Badge tone="brand" className="shrink-0 gap-1">
                    <Star className="h-3 w-3 fill-current" />
                    {rest.rating.toFixed(1)}
                  </Badge>
                </div>

                <div className="mt-2 flex items-center gap-4 text-xs text-ink-500">
                  <span className="inline-flex items-center gap-1">
                    <MapPin className="h-3.5 w-3.5 text-brand-500" />
                    {rest.distanceKm} km away
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3.5 w-3.5 text-brand-500" />
                    From {rest.estimatedMinEtaMinutes} min
                  </span>
                </div>

                <div className="mt-4 space-y-2 border-t border-stone-100 pt-3">
                  {rest.matchingDishes.slice(0, 3).map((dish) => (
                    <div
                      key={dish.id}
                      className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl bg-stone-50 px-3 py-2 sm:flex-nowrap"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-ink-900">
                          {dish.name}
                        </p>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-500">
                          <span className="uppercase">{dish.vegType}</span>
                          {dish.jainFriendly && (
                            <span className="font-semibold text-emerald-700">
                              • Jain
                            </span>
                          )}
                          <span className="inline-flex items-center gap-0.5">
                            • <Flame className="h-3 w-3 text-brand-500" />
                            {dish.spiceLevel}/5
                          </span>
                          <span>• {dish.estimatedEtaMinutes}m</span>
                          {dish.allergens.length > 0 && (
                            <span className="text-amber-700">
                              • {dish.allergens.join(', ')}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="text-sm font-bold text-ink-900">
                          ₹{dish.price}
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!rest.availableNow || !dish.policyCompatible}
                          onClick={() => handleQuickAdd(dish.id, dish.name)}
                        >
                          <Plus className="h-3.5 w-3.5" />
                          Add
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-stone-100 pt-3">
                <span className="text-[11px] text-ink-400">
                  {rest.matchingDishes.length} eligible dish(es) shown
                </span>
                <Link href={`/restaurants/${rest.id}`}>
                  <Button variant="ghost" size="sm">
                    View Full Menu →
                  </Button>
                </Link>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
