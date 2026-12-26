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
import { Sparkles } from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { Button, Card, Input } from '@/components/ui/primitives';
import { apiFetch, ApiClientError } from '@/lib/api';

export default function LoginPage() {
  const router = useRouter();
  const { loginWithToken } = useAuth();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Instant isolated sandbox user generator (/api/eval/token)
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
      router.push('/chat');
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : 'Login failed. Check your credentials.',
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
      router.push('/chat');
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : 'Could not issue sandbox evaluation token.',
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
    <div className="mx-auto grid max-w-5xl gap-6 px-4 py-12 sm:px-6 lg:grid-cols-2">
      <Card className="p-6 sm:p-8">
        <h1 className="text-2xl font-extrabold text-ink-900">Welcome back</h1>
        <p className="mt-1.5 text-sm text-ink-500">
          Log in with your Argon2id-protected account to access your carts, orders, and
          personal Genie memory.
        </p>

        {error && (
          <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
            {error}
          </div>
        )}

        <form onSubmit={handleLogin} className="mt-6 space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-ink-500">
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
            <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-ink-500">
              Password
            </label>
            <Input
              type="password"
              required
              placeholder="••••••••"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <Button type="submit" size="lg" className="w-full" disabled={loading}>
            {loading ? 'Signing in...' : 'Log In'}
          </Button>
        </form>

        <p className="mt-5 text-center text-sm text-ink-500">
          New to Twiggy Genie?{' '}
          <Link href="/signup" className="font-semibold text-brand-600 hover:underline">
            Create an account
          </Link>
        </p>
      </Card>

      <Card className="border-brand-200 bg-gradient-to-br from-white to-brand-50/40 p-6 sm:p-8">
        <div className="flex items-center gap-2 text-brand-700">
          <Sparkles className="h-5 w-5" />
          <h2 className="text-lg font-extrabold">Instant Eval Sandbox Session</h2>
        </div>
        <p className="mt-1.5 text-sm text-ink-600">
          Generates a fresh isolated user via <code className="font-mono text-xs">POST /api/eval/token</code>{' '}
          with city-centre fallback coordinates and an opaque bearer token.
        </p>

        <div className="mt-5 space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-semibold text-ink-500">
                City
              </label>
              <select
                value={evalCity}
                onChange={(e) => setEvalCity(e.target.value)}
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
            <label className="mb-1.5 block text-xs font-semibold text-ink-500">
              Diet
            </label>
            <div className="grid grid-cols-4 gap-1.5">
              {SUPPORTED_DIETS.map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setEvalDiet(d)}
                  className={`rounded-lg border py-2 text-xs font-semibold capitalize ${
                    evalDiet === d
                      ? 'border-brand-500 bg-brand-500 text-white'
                      : 'border-stone-200 bg-white text-ink-700'
                  }`}
                >
                  {d}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-semibold text-ink-500">
              Allergens
            </label>
            <div className="flex flex-wrap gap-1.5">
              {KNOWN_ALLERGENS.map((a) => {
                const active = evalAllergens.includes(a);
                return (
                  <button
                    key={a}
                    type="button"
                    onClick={() => toggleEvalAllergen(a)}
                    className={`rounded-full border px-2.5 py-1 text-xs font-medium ${
                      active
                        ? 'border-amber-400 bg-amber-100 text-amber-900'
                        : 'border-stone-200 bg-white text-ink-700'
                    }`}
                  >
                    {active ? `✓ ${a}` : a}
                  </button>
                );
              })}
            </div>
          </div>

          <Button
            type="button"
            variant="secondary"
            size="lg"
            className="w-full"
            onClick={handleEvalLaunch}
            disabled={evalLoading}
          >
            {evalLoading ? 'Provisioning token...' : 'Launch Isolated Eval Session'}
          </Button>
        </div>
      </Card>
    </div>
  );
}
