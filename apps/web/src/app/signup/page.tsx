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
import { ChevronDown } from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { BrandLogo } from '@/components/brand-logo';
import {
  Badge,
  Button,
  Card,
  Input,
  formatDietLabel,
} from '@/components/ui/primitives';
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
      setError('Enter both coordinates together, or leave both blank.');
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
      router.push('/discover');
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : 'Could not create your account. Please check your details.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mx-auto max-w-xl px-4 py-10 sm:py-14">
      <Card className="p-7 sm:p-8">
        <div className="mb-5 flex justify-center">
          <BrandLogo />
        </div>
        <h1 className="text-center text-2xl font-bold tracking-[-0.02em] text-ink-900">
          Create your account
        </h1>
        <p className="mt-1.5 text-center text-sm text-ink-500">
          Save your city, diet, and allergies once for smoother ordering.
        </p>

        {error && (
          <div className="mt-5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-6 space-y-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-ink-500">
                Full name
              </label>
              <Input
                required
                placeholder="Aarav Sharma"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-ink-500">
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
              <label className="mb-1.5 block text-xs font-medium text-ink-500">
                Password
              </label>
              <Input
                type="password"
                required
                minLength={8}
                placeholder="At least 8 characters"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-ink-500">
                Typical meal budget (₹)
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
              <label className="mb-1.5 block text-xs font-medium text-ink-500">
                City
              </label>
              <select
                value={city}
                onChange={(e) => setCity(e.target.value)}
                className="h-10 w-full rounded-xl border border-line bg-surface px-3 text-sm text-ink-900 focus:border-brand-500 focus:outline-none"
              >
                {SUPPORTED_CITIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-ink-500">
                Delivery address (optional)
              </label>
              <Input
                placeholder="Street, area, landmark"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
              />
            </div>
          </div>

          <details className="rounded-xl border border-line bg-canvas px-4 py-2.5 text-xs">
            <summary className="flex cursor-pointer list-none items-center justify-between font-medium text-ink-600">
              <span>Add exact map coordinates (optional)</span>
              <ChevronDown className="h-3.5 w-3.5 text-ink-400" />
            </summary>
            <div className="mt-3 grid gap-3 pb-1 sm:grid-cols-2">
              <Input
                type="number"
                step="any"
                min={-90}
                max={90}
                placeholder="Latitude (e.g. 12.9716)"
                value={latitude}
                onChange={(e) => setLatitude(e.target.value)}
              />
              <Input
                type="number"
                step="any"
                min={-180}
                max={180}
                placeholder="Longitude (e.g. 77.5946)"
                value={longitude}
                onChange={(e) => setLongitude(e.target.value)}
              />
            </div>
            <p className="mt-1 pb-1 text-[11px] text-ink-400">
              Without exact coordinates, delivery times use your city centre as an estimate.
            </p>
          </details>

          <div>
            <label className="mb-2 block text-xs font-medium text-ink-500">
              Food preference
            </label>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {SUPPORTED_DIETS.map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setDiet(d)}
                  className={`rounded-xl border px-3 py-2.5 text-sm font-medium transition-colors ${
                    diet === d
                      ? 'border-ink-900 bg-ink-900 text-white'
                      : 'border-line bg-surface text-ink-700 hover:bg-linen'
                  }`}
                >
                  {formatDietLabel(d)}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-2 block text-xs font-medium text-ink-500">
              Allergies to avoid
            </label>
            <div className="flex flex-wrap gap-2">
              {KNOWN_ALLERGENS.map((a) => {
                const selected = allergens.includes(a);
                return (
                  <button
                    key={a}
                    type="button"
                    onClick={() => toggleAllergen(a)}
                    className={`rounded-full border px-3 py-1.5 text-xs font-medium capitalize transition-colors ${
                      selected
                        ? 'border-amber-300 bg-amber-50 text-amber-900'
                        : 'border-line bg-surface text-ink-700 hover:bg-linen'
                    }`}
                  >
                    {selected ? `Avoid ${a.replace('_', ' ')}` : a.replace('_', ' ')}
                  </button>
                );
              })}
            </div>
            <div className="mt-2.5 flex gap-2">
              <Input
                placeholder="Add another allergy (e.g. sesame)"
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
                    Avoid {a.replace('_', ' ')}
                  </Badge>
                ))}
              </div>
            )}
          </div>

          <Button type="submit" size="lg" className="w-full" disabled={submitting}>
            {submitting ? 'Creating account...' : 'Create account'}
          </Button>
        </form>

        <p className="mt-6 text-center text-sm text-ink-500">
          Already have an account?{' '}
          <Link href="/login" className="font-semibold text-brand-600 hover:underline">
            Sign in
          </Link>
        </p>
      </Card>
    </div>
  );
}
