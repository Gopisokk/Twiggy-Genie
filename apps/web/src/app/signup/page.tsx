'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  KNOWN_ALLERGENS,
  SUPPORTED_CITIES,
  SUPPORTED_DIETS,
  type DietType,
} from '@twiggy/shared';
import { useAuth } from '@/components/auth-context';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';
import { apiFetch, ApiClientError } from '@/lib/api';

export default function SignupPage() {
  const router = useRouter();
  const { loginWithToken } = useAuth();

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [city, setCity] = useState<string>('Bengaluru');
  const [address, setAddress] = useState('');
  const [latitude, setLatitude] = useState('');
  const [longitude, setLongitude] = useState('');
  const [diet, setDiet] = useState<DietType>('veg');
  const [allergens, setAllergens] = useState<string[]>([]);
  const [customAllergen, setCustomAllergen] = useState('');
  const [budget, setBudget] = useState('500');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const toggleAllergen = (item: string) => {
    setAllergens((prev) =>
      prev.includes(item) ? prev.filter((x) => x !== item) : [...prev, item],
    );
  };

  const addCustomAllergen = () => {
    const cleaned = customAllergen.trim().toLowerCase();
    if (cleaned && !allergens.includes(cleaned)) {
      setAllergens((prev) => [...prev, cleaned]);
    }
    setCustomAllergen('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    const hasLat = latitude.trim().length > 0;
    const hasLng = longitude.trim().length > 0;
    if (hasLat !== hasLng) {
      setError('Enter both latitude and longitude together, or leave both blank.');
      setSubmitting(false);
      return;
    }

    try {
      const res = await apiFetch<{ token: string }>('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          name,
          email,
          password,
          city,
          ...(address.trim() ? { address: address.trim() } : {}),
          ...(hasLat && hasLng
            ? { latitude: Number(latitude), longitude: Number(longitude) }
            : {}),
          diet,
          allergens,
          defaultBudget: budget.trim() ? Number(budget) : null,
        }),
      });
      await loginWithToken(res.token);
      router.push('/chat');
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : 'Could not create account. Please check your inputs.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mx-auto max-w-2xl px-4 py-10 sm:px-6">
      <Card className="p-6 sm:p-8">
        <h1 className="text-2xl font-extrabold text-ink-900">
          Create your Twiggy Genie profile
        </h1>
        <p className="mt-1.5 text-sm text-ink-500">
          Your dietary preference, allergens, city, and budget are enforced in backend code
          across Genie chat and MCP tools.
        </p>

        {error && (
          <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-6 space-y-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-ink-500">
                Full Name
              </label>
              <Input
                required
                placeholder="Aarav Sharma"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-ink-500">
                Email
              </label>
              <Input
                type="email"
                required
                placeholder="aarav@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-ink-500">
                Password (min 8 chars)
              </label>
              <Input
                type="password"
                required
                minLength={8}
                placeholder="••••••••"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-ink-500">
                Default Budget (₹, optional)
              </label>
              <Input
                type="number"
                min={50}
                max={100000}
                placeholder="500"
                value={budget}
                onChange={(e) => setBudget(e.target.value)}
              />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-ink-500">
                City
              </label>
              <select
                value={city}
                onChange={(e) => setCity(e.target.value)}
                className="h-10 w-full rounded-xl border border-stone-200 bg-white px-3 text-sm text-ink-900 focus:border-brand-500 focus:outline-none"
              >
                {SUPPORTED_CITIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-ink-500">
                Street Address (optional)
              </label>
              <Input
                placeholder="Street address (ETA stays approximate unless geocoded/coords set)"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
              />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-ink-500">
                Latitude (optional)
              </label>
              <Input
                type="number"
                step="any"
                min={-90}
                max={90}
                placeholder="e.g. 12.9716"
                value={latitude}
                onChange={(e) => setLatitude(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-ink-500">
                Longitude (optional)
              </label>
              <Input
                type="number"
                step="any"
                min={-180}
                max={180}
                placeholder="e.g. 77.5946"
                value={longitude}
                onChange={(e) => setLongitude(e.target.value)}
              />
            </div>
          </div>
          <p className="-mt-3 text-[11px] text-ink-500">
            Without coordinates (or a configured server geocoder), ETAs honestly use city-centre fallback coordinates and are labeled as approximate.
          </p>

          <div>
            <label className="mb-2 block text-xs font-semibold uppercase tracking-wide text-ink-500">
              Diet Classification
            </label>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {SUPPORTED_DIETS.map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setDiet(d)}
                  className={`rounded-xl border px-3 py-2.5 text-sm font-semibold capitalize transition ${
                    diet === d
                      ? 'border-brand-500 bg-brand-50 text-brand-700'
                      : 'border-stone-200 bg-white text-ink-700 hover:bg-stone-50'
                  }`}
                >
                  {d}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-2 block text-xs font-semibold uppercase tracking-wide text-ink-500">
              Restricted Allergens
            </label>
            <div className="flex flex-wrap gap-2">
              {KNOWN_ALLERGENS.map((a) => {
                const selected = allergens.includes(a);
                return (
                  <button
                    key={a}
                    type="button"
                    onClick={() => toggleAllergen(a)}
                    className={`rounded-full border px-3 py-1 text-xs font-semibold transition ${
                      selected
                        ? 'border-amber-400 bg-amber-100 text-amber-900'
                        : 'border-stone-200 bg-white text-ink-700 hover:bg-stone-50'
                    }`}
                  >
                    {selected ? `✓ ${a}` : a}
                  </button>
                );
              })}
            </div>
            <div className="mt-2.5 flex gap-2">
              <Input
                placeholder="Add custom allergen (e.g. sesame)"
                value={customAllergen}
                onChange={(e) => setCustomAllergen(e.target.value)}
              />
              <Button type="button" variant="outline" onClick={addCustomAllergen}>
                Add
              </Button>
            </div>
            {allergens.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {allergens.map((a) => (
                  <Badge key={a} tone="amber">
                    No {a}
                  </Badge>
                ))}
              </div>
            )}
          </div>

          <Button type="submit" size="lg" className="w-full" disabled={submitting}>
            {submitting ? 'Creating account...' : 'Create Account & Start Ordering'}
          </Button>
        </form>

        <p className="mt-5 text-center text-sm text-ink-500">
          Already registered?{' '}
          <Link href="/login" className="font-semibold text-brand-600 hover:underline">
            Log in
          </Link>
        </p>
      </Card>
    </div>
  );
}
