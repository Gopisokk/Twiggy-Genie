'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  KNOWN_ALLERGENS,
  SUPPORTED_CITIES,
  SUPPORTED_DIETS,
  type DietType,
} from '@twiggy/shared';
import { Copy, Check, KeyRound, ShieldCheck } from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';
import { API_BASE_URL, apiFetch, ApiClientError } from '@/lib/api';

export default function ProfilePage() {
  const { user, profile, token, refreshSession, loading: authLoading } = useAuth();

  const [name, setName] = useState('');
  const [city, setCity] = useState('Bengaluru');
  const [address, setAddress] = useState('');
  const [diet, setDiet] = useState<DietType>('veg');
  const [allergens, setAllergens] = useState<string[]>([]);
  const [customAllergen, setCustomAllergen] = useState('');
  const [defaultBudget, setDefaultBudget] = useState('');
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (profile) {
      setName(profile.name);
      setCity(profile.city);
      setAddress(profile.address ?? '');
      setDiet(profile.diet);
      setAllergens(profile.allergens);
      setDefaultBudget(
        profile.defaultBudget !== null ? String(profile.defaultBudget) : '',
      );
    }
  }, [profile]);

  const toggleAllergen = (a: string) => {
    setAllergens((prev) =>
      prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a],
    );
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSavedMsg(null);
    setError(null);
    try {
      await apiFetch('/api/profile', {
        method: 'PUT',
        body: JSON.stringify({
          name: name.trim(),
          city,
          address: address.trim() ? address.trim() : null,
          diet,
          allergens,
          defaultBudget: defaultBudget.trim() ? Number(defaultBudget) : null,
        }),
      });
      await refreshSession();
      setSavedMsg('Profile saved. Any pending order confirmations were invalidated.');
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.message : 'Failed to save profile.',
      );
    } finally {
      setSaving(false);
    }
  };

  const copyToken = async () => {
    if (!token) return;
    await navigator.clipboard.writeText(token);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (!authLoading && !user) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center">
        <Card className="p-8">
          <h1 className="text-2xl font-bold">Sign in to manage preferences</h1>
          <Link href="/login" className="mt-4 inline-block">
            <Button>Log In</Button>
          </Link>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto grid max-w-5xl gap-6 px-4 py-8 sm:px-6 lg:grid-cols-12">
      <Card className="p-6 lg:col-span-7">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-brand-600" />
          <h1 className="text-2xl font-extrabold text-ink-900">
            Dietary &amp; Delivery Profile
          </h1>
        </div>
        <p className="mt-1 text-sm text-ink-500">
          Updates immediately apply to Genie AI, REST search, and remote MCP tools.
        </p>

        {savedMsg && (
          <div className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
            {savedMsg}
          </div>
        )}
        {error && (
          <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
            {error}
          </div>
        )}

        <form onSubmit={handleSave} className="mt-5 space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-semibold text-ink-500">
                Name
              </label>
              <Input value={name} onChange={(e) => setName(e.target.value)} required />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-ink-500">
                Default Budget (₹)
              </label>
              <Input
                type="number"
                placeholder="Optional (e.g. 500)"
                value={defaultBudget}
                onChange={(e) => setDefaultBudget(e.target.value)}
              />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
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
                Street Address (optional)
              </label>
              <Input
                placeholder="Blank uses city-centre coordinates"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
              />
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-semibold text-ink-500">
              Diet
            </label>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {SUPPORTED_DIETS.map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setDiet(d)}
                  className={`rounded-xl border py-2 text-sm font-semibold capitalize ${
                    diet === d
                      ? 'border-brand-500 bg-brand-50 text-brand-700'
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
            <div className="flex flex-wrap gap-2">
              {KNOWN_ALLERGENS.map((a) => {
                const active = allergens.includes(a);
                return (
                  <button
                    key={a}
                    type="button"
                    onClick={() => toggleAllergen(a)}
                    className={`rounded-full border px-3 py-1 text-xs font-semibold ${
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
            <div className="mt-2.5 flex gap-2">
              <Input
                placeholder="Custom allergen"
                value={customAllergen}
                onChange={(e) => setCustomAllergen(e.target.value)}
              />
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  const val = customAllergen.trim().toLowerCase();
                  if (val && !allergens.includes(val)) {
                    setAllergens((p) => [...p, val]);
                  }
                  setCustomAllergen('');
                }}
              >
                Add
              </Button>
            </div>
          </div>

          <Button type="submit" size="lg" disabled={saving}>
            {saving ? 'Saving...' : 'Save Preferences'}
          </Button>
        </form>
      </Card>

      <Card className="p-6 lg:col-span-5">
        <div className="flex items-center gap-2">
          <KeyRound className="h-5 w-5 text-brand-600" />
          <h2 className="text-lg font-extrabold text-ink-900">
            MCP Client Connection
          </h2>
        </div>
        <p className="mt-1.5 text-xs leading-relaxed text-ink-600">
          Use your session bearer token in MCP Inspector, Claude Desktop, or Cursor to
          access all 8 Twiggy MCP tools scoped strictly to your account.
        </p>

        <div className="mt-4 space-y-3">
          <div>
            <p className="text-[11px] font-semibold uppercase text-ink-500">
              Streamable HTTP Endpoint
            </p>
            <code className="mt-1 block rounded-xl bg-stone-100 px-3 py-2 font-mono text-xs text-ink-900">
              {API_BASE_URL}/mcp
            </code>
          </div>

          <div>
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-semibold uppercase text-ink-500">
                Bearer Token
              </p>
              <Button size="sm" variant="ghost" onClick={copyToken}>
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Copy
                  </>
                )}
              </Button>
            </div>
            <code className="mt-1 block truncate rounded-xl bg-stone-900 px-3 py-2 font-mono text-xs text-stone-100">
              {token ?? 'No active token'}
            </code>
          </div>

          {profile && (
            <div className="rounded-xl bg-stone-50 p-3 text-xs text-ink-600">
              <p className="font-semibold text-ink-800">Delivery Coordinates</p>
              <p className="mt-1 font-mono">
                {profile.latitude.toFixed(5)}, {profile.longitude.toFixed(5)}
              </p>
              <Badge tone="neutral" className="mt-2">
                {profile.isCityCentreFallback
                  ? 'City-centre fallback (no street address)'
                  : 'Custom street address'}
              </Badge>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
