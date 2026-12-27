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
import { Button, Card, Input, formatDietLabel } from '@/components/ui/primitives';
import { apiFetch, ApiClientError } from '@/lib/api';

export default function LoginPage() {
  const router = useRouter();
  const { loginWithToken } = useAuth();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [evalDiet, setEvalDiet] = useState<DietType>('veg');
  const [evalCity, setEvalCity] = useState<string>('Bengaluru');
  const [evalBudget, setEvalBudget] = useState<string>('500');
  const [evalAllergens, setEvalAllergens] = useState<string[]>(['peanut']);
  const [evalLoading, setEvalLoading] = useState(false);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiFetch<{ token: string }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      await loginWithToken(res.token);
      router.push('/discover');
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : 'Could not sign in. Please check your email and password.',
      );
    } finally {
      setLoading(false);
    }
  };

  const handleEvalLaunch = async () => {
    setError(null);
    setEvalLoading(true);
    try {
      const res = await apiFetch<{ token: string }>('/api/eval/token', {
        method: 'POST',
        body: JSON.stringify({
          diet: evalDiet,
          city: evalCity,
          allergens: evalAllergens,
          ...(evalBudget.trim() ? { budget: Number(evalBudget) } : {}),
        }),
      });
      await loginWithToken(res.token);
      router.push('/discover');
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : 'Could not start a guest session.',
      );
    } finally {
      setEvalLoading(false);
    }
  };

  const toggleEvalAllergen = (a: string) => {
    setEvalAllergens((prev) =>
      prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a],
    );
  };

  return (
    <div className="mx-auto max-w-md px-4 py-12 sm:py-16">
      <Card className="p-7 sm:p-8">
        <div className="mb-6 flex justify-center">
          <BrandLogo size="md" />
        </div>
        <h1 className="text-center text-2xl font-bold tracking-[-0.02em] text-ink-900">
          Welcome back
        </h1>
        <p className="mt-1.5 text-center text-sm text-ink-500">
          Sign in to continue ordering.
        </p>

        {error && (
          <div className="mt-5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
            {error}
          </div>
        )}

        <form onSubmit={handleLogin} className="mt-6 space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-ink-500">
              Email
            </label>
            <Input
              type="email"
              required
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-ink-500">
              Password
            </label>
            <Input
              type="password"
              required
              placeholder="Your password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <Button type="submit" size="lg" className="w-full" disabled={loading}>
            {loading ? 'Signing in...' : 'Sign in'}
          </Button>
        </form>

        <p className="mt-6 text-center text-sm text-ink-500">
          New here?{' '}
          <Link href="/signup" className="font-semibold text-brand-600 hover:underline">
            Create an account
          </Link>
        </p>
      </Card>

      {/* Tucked guest/quick-try option so primary login stays clean */}
      <details className="mt-4 rounded-2xl border border-line bg-surface px-5 py-3.5 text-sm">
        <summary className="flex cursor-pointer list-none items-center justify-between font-medium text-ink-700 hover:text-ink-900">
          <span>Try a quick guest session</span>
          <ChevronDown className="h-4 w-4 text-ink-400" />
        </summary>

        <div className="mt-4 space-y-4 border-t border-line pt-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-ink-500">
                City
              </label>
              <select
                value={evalCity}
                onChange={(e) => setEvalCity(e.target.value)}
                className="h-10 w-full rounded-xl border border-line bg-surface px-3 text-sm"
              >
                {SUPPORTED_CITIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-ink-500">
                Budget (₹)
              </label>
              <Input
                type="number"
                value={evalBudget}
                onChange={(e) => setEvalBudget(e.target.value)}
                placeholder="500"
              />
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-ink-500">
              Diet
            </label>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {SUPPORTED_DIETS.map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setEvalDiet(d)}
                  className={`rounded-lg border py-1.5 text-xs font-medium transition-colors ${
                    evalDiet === d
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
            <label className="mb-1.5 block text-xs font-medium text-ink-500">
              Allergies
            </label>
            <div className="flex flex-wrap gap-1.5">
              {KNOWN_ALLERGENS.map((a) => {
                const active = evalAllergens.includes(a);
                return (
                  <button
                    key={a}
                    type="button"
                    onClick={() => toggleEvalAllergen(a)}
                    className={`rounded-full border px-2.5 py-1 text-xs font-medium capitalize transition-colors ${
                      active
                        ? 'border-amber-300 bg-amber-50 text-amber-900'
                        : 'border-line bg-surface text-ink-700 hover:bg-linen'
                    }`}
                  >
                    {active ? `Avoid ${a.replace('_', ' ')}` : a.replace('_', ' ')}
                  </button>
                );
              })}
            </div>
          </div>

          <Button
            type="button"
            variant="secondary"
            className="w-full"
            onClick={handleEvalLaunch}
            disabled={evalLoading}
          >
            {evalLoading ? 'Starting...' : 'Continue as guest'}
          </Button>
        </div>
      </details>
    </div>
  );
}
