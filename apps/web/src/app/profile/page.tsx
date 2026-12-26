'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  KNOWN_ALLERGENS,
  SUPPORTED_CITIES,
  SUPPORTED_DIETS,
  SUPPORTED_LANGUAGES,
  type DietType,
  type PreferredLanguage,
} from '@twiggy/shared';
import {
  Brain,
  Copy,
  Check,
  KeyRound,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';
import { API_BASE_URL, apiFetch, ApiClientError } from '@/lib/api';

export default function ProfilePage() {
  const { user, profile, token, refreshSession, loading: authLoading } = useAuth();

  const [name, setName] = useState('');
  const [city, setCity] = useState('Bengaluru');
  const [address, setAddress] = useState('');
  const [latitude, setLatitude] = useState('');
  const [longitude, setLongitude] = useState('');
  const [diet, setDiet] = useState<DietType>('veg');
  const [allergens, setAllergens] = useState<string[]>([]);
  const [customAllergen, setCustomAllergen] = useState('');
  const [defaultBudget, setDefaultBudget] = useState('');
  const [preferredLanguage, setPreferredLanguage] = useState<PreferredLanguage>('auto');
  const [memoryOptOut, setMemoryOptOut] = useState(false);
  const [enableContextual, setEnableContextual] = useState(true);
  const [enableWeather, setEnableWeather] = useState(true);
  const [memoryData, setMemoryData] = useState<{
    optedOut: boolean;
    hasSufficientHistory: boolean;
    totalOrdersAnalyzed: number;
    favoriteCuisines: Array<{ cuisine: string; count: number }>;
    favoriteRestaurants: Array<{ restaurantId: string; name: string; count: number }>;
    preferences: Array<{ id: string; kind: string; key: string; label: string; source: string }>;
  } | null>(null);
  const [llmStatus, setLlmStatus] = useState<{
    providerOrder: string[];
    activeProvider: string | null;
    activeModel: string | null;
    paidFallbackAllowed: boolean;
    providers: Array<{
      providerId: string;
      displayName: string;
      modelId: string;
      configured: boolean;
      freeTierEligible: boolean;
      available: boolean;
      unavailableReason: string | null;
      healthState: string;
      quotaExhausted: boolean;
      cooldownUntil: string | null;
      requestsMade: number;
      rateLimitResponses: number;
      estimatedPromptTokens: number;
      estimatedCompletionTokens: number;
      remainingQuota: string;
      disabledConfigReason: string | null;
    }>;
    lastFailoverEvent: {
      fromProvider: string;
      fromModel: string;
      toProvider: string;
      toModel: string;
      reasonKind: string;
      timestamp: string;
    } | null;
  } | null>(null);
  const [noteLabel, setNoteLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const loadMemory = async () => {
    try {
      const m = await apiFetch<typeof memoryData>('/api/preferences/memory');
      setMemoryData(m);
    } catch {
      // ignore memory load failure
    }
  };

  const loadLlmStatus = async () => {
    try {
      const s = await apiFetch<typeof llmStatus>('/api/llm/status');
      setLlmStatus(s);
    } catch {
      // ignore diagnostics failure
    }
  };

  useEffect(() => {
    if (profile) {
      setName(profile.name);
      setCity(profile.city);
      setAddress(profile.address ?? '');
      setLatitude(
        profile.coordinateSource === 'USER_PROVIDED' ? String(profile.latitude) : '',
      );
      setLongitude(
        profile.coordinateSource === 'USER_PROVIDED' ? String(profile.longitude) : '',
      );
      setDiet(profile.diet);
      setAllergens(profile.allergens);
      setDefaultBudget(
        profile.defaultBudget !== null ? String(profile.defaultBudget) : '',
      );
      setPreferredLanguage(profile.preferredLanguage ?? 'auto');
      setMemoryOptOut(Boolean(profile.memoryOptOut));
      setEnableContextual(profile.enableContextualRecommendations ?? true);
      setEnableWeather(profile.enableWeatherRecommendations ?? true);
      void loadMemory();
      void loadLlmStatus();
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
    const hasLat = latitude.trim().length > 0;
    const hasLng = longitude.trim().length > 0;
    if (hasLat !== hasLng) {
      setError('Enter both latitude and longitude together, or clear both to use city-centre/geocoder.');
      setSaving(false);
      return;
    }

    try {
      await apiFetch('/api/profile', {
        method: 'PUT',
        body: JSON.stringify({
          name: name.trim(),
          city,
          address: address.trim() ? address.trim() : null,
          ...(hasLat && hasLng
            ? { latitude: Number(latitude), longitude: Number(longitude) }
            : { latitude: null, longitude: null }),
          diet,
          allergens,
          defaultBudget: defaultBudget.trim() ? Number(defaultBudget) : null,
          preferredLanguage,
          enableContextualRecommendations: enableContextual,
          enableWeatherRecommendations: enableWeather,
        }),
      });
      await apiFetch('/api/preferences/settings', {
        method: 'PATCH',
        body: JSON.stringify({ memoryOptOut }),
      });
      await refreshSession();
      await loadMemory();
      setSavedMsg('Profile & privacy settings saved.');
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

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-semibold text-ink-500">
                Custom Latitude (optional)
              </label>
              <Input
                type="number"
                step="any"
                min={-90}
                max={90}
                placeholder="Leave blank for fallback/geocoder"
                value={latitude}
                onChange={(e) => setLatitude(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-ink-500">
                Custom Longitude (optional)
              </label>
              <Input
                type="number"
                step="any"
                min={-180}
                max={180}
                placeholder="Leave blank for fallback/geocoder"
                value={longitude}
                onChange={(e) => setLongitude(e.target.value)}
              />
            </div>
          </div>

          {profile && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-xs text-ink-600">
              <span className="font-semibold text-ink-800">ETA Location Source:</span>
              <Badge
                tone={
                  profile.coordinateSource === 'CITY_CENTRE_FALLBACK'
                    ? 'amber'
                    : 'emerald'
                }
              >
                {profile.coordinateSource === 'USER_PROVIDED'
                  ? 'Custom coordinates'
                  : profile.coordinateSource === 'GEOCODED'
                    ? 'Geocoded address'
                    : 'Approximate city-centre fallback'}
              </Badge>
              <span className="font-mono text-[11px] text-ink-500">
                ({profile.latitude.toFixed(4)}, {profile.longitude.toFixed(4)})
              </span>
            </div>
          )}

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

          <div className="grid gap-3 rounded-xl border border-stone-200 bg-stone-50 p-3.5">
            <p className="text-xs font-bold text-ink-800">
              Language &amp; Personalization Privacy
            </p>
            <div>
              <label className="mb-1 block text-xs font-semibold text-ink-500">
                Preferred Conversation Language (Bonus 2)
              </label>
              <select
                value={preferredLanguage}
                onChange={(e) =>
                  setPreferredLanguage(e.target.value as PreferredLanguage)
                }
                className="h-10 w-full rounded-xl border border-stone-200 bg-white px-3 text-sm capitalize"
              >
                {SUPPORTED_LANGUAGES.map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
            </div>
            <label className="flex items-center gap-2 text-xs text-ink-700">
              <input
                type="checkbox"
                checked={enableContextual}
                onChange={(e) => setEnableContextual(e.target.checked)}
              />
              Enable IST meal-time recommendations
            </label>
            <label className="flex items-center gap-2 text-xs text-ink-700">
              <input
                type="checkbox"
                checked={enableWeather}
                onChange={(e) => setEnableWeather(e.target.checked)}
              />
              Enable live weather-based food suggestions (Open-Meteo, city-level only)
            </label>
            <label className="flex items-center gap-2 text-xs text-ink-700">
              <input
                type="checkbox"
                checked={memoryOptOut}
                onChange={(e) => setMemoryOptOut(e.target.checked)}
              />
              Opt out of persistent personal food preference memory (deletes stored preferences)
            </label>
          </div>

          <Button type="submit" size="lg" disabled={saving}>
            {saving ? 'Saving...' : 'Save Preferences'}
          </Button>
        </form>
      </Card>

      <div className="space-y-6 lg:col-span-5">
        <Card className="p-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Brain className="h-5 w-5 text-brand-600" />
              <h2 className="text-lg font-extrabold text-ink-900">
                Personal Food Memory (G2)
              </h2>
            </div>
            {memoryData && memoryData.preferences.length > 0 && (
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  await apiFetch('/api/preferences/memory', { method: 'DELETE' });
                  await loadMemory();
                }}
              >
                Clear All
              </Button>
            )}
          </div>

          {memoryOptOut || memoryData?.optedOut ? (
            <p className="mt-2 text-xs text-ink-500">
              Preference memory is disabled for your account.
            </p>
          ) : (
            <div className="mt-3 space-y-3">
              <p className="text-xs text-ink-600">
                Analyzed {memoryData?.totalOrdersAnalyzed ?? 0} non-cancelled order(s) scoped strictly to your account.
              </p>

              <div className="flex gap-2">
                <Input
                  placeholder="Add explicit note (e.g. Less oil, prefer mild)"
                  value={noteLabel}
                  onChange={(e) => setNoteLabel(e.target.value)}
                />
                <Button
                  size="sm"
                  type="button"
                  onClick={async () => {
                    if (!noteLabel.trim()) return;
                    await apiFetch('/api/preferences/memory', {
                      method: 'POST',
                      body: JSON.stringify({
                        kind: 'EXPLICIT_NOTE',
                        key: `note_${Date.now()}`,
                        label: noteLabel.trim(),
                        value: { note: noteLabel.trim() },
                      }),
                    });
                    setNoteLabel('');
                    await loadMemory();
                  }}
                >
                  Save
                </Button>
              </div>

              {memoryData && memoryData.preferences.length > 0 ? (
                <div className="max-h-52 space-y-1.5 overflow-y-auto">
                  {memoryData.preferences.map((pref) => (
                    <div
                      key={pref.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-semibold text-ink-900">
                          {pref.label}
                        </p>
                        <p className="text-[10px] text-ink-500">
                          {pref.kind} • {pref.source}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          await apiFetch(`/api/preferences/memory/${pref.id}`, {
                            method: 'DELETE',
                          });
                          await loadMemory();
                        }}
                        className="text-rose-600 hover:text-rose-800"
                        title="Delete preference"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-ink-400">
                  No stored preferences yet. Place an order or save an explicit note above.
                </p>
              )}
            </div>
          )}
        </Card>

        <Card className="p-6">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-lg font-extrabold text-ink-900">
              AI Provider Diagnostics
            </h2>
            <Badge tone="emerald">Free-Only</Badge>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-ink-600">
            Live failover order and non-secret quota state. API keys and account IDs are never exposed.
          </p>
          {!llmStatus ? (
            <p className="mt-3 text-xs text-ink-400">Loading provider status...</p>
          ) : (
            <div className="mt-3 space-y-2.5 text-xs">
              <div className="rounded-xl bg-stone-50 p-3">
                <p>
                  Active:{' '}
                  <strong>
                    {llmStatus.activeProvider
                      ? `${llmStatus.activeProvider} / ${llmStatus.activeModel}`
                      : 'None eligible'}
                  </strong>
                </p>
                <p className="mt-0.5 text-[11px] text-ink-500">
                  Order: {llmStatus.providerOrder.join(' → ')}
                </p>
                <p className="mt-0.5 text-[11px] text-ink-500">
                  Paid fallback: <strong>{llmStatus.paidFallbackAllowed ? 'Allowed' : 'Disabled'}</strong>
                </p>
              </div>
              {llmStatus.lastFailoverEvent && (
                <div className="rounded-xl border border-brand-200 bg-brand-50/70 p-2.5 text-[11px] text-brand-900">
                  Last failover: <strong>{llmStatus.lastFailoverEvent.fromProvider}</strong> →{' '}
                  <strong>{llmStatus.lastFailoverEvent.toProvider}</strong> ({llmStatus.lastFailoverEvent.reasonKind})
                </div>
              )}
              <div className="space-y-1.5">
                {llmStatus.providers.map((p) => (
                  <div
                    key={p.providerId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-stone-200 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-ink-900">
                        {p.displayName}
                      </p>
                      <p className="truncate font-mono text-[10px] text-ink-500">
                        {p.modelId} • reqs: {p.requestsMade} • 429s: {p.rateLimitResponses} • remaining: {p.remainingQuota}
                      </p>
                      {p.unavailableReason && (
                        <p className="truncate text-[10px] text-rose-700">
                          {p.unavailableReason}
                        </p>
                      )}
                    </div>
                    <Badge
                      tone={
                        p.available
                          ? 'emerald'
                          : p.quotaExhausted
                            ? 'rose'
                            : 'neutral'
                      }
                    >
                      {p.available
                        ? p.healthState
                        : p.quotaExhausted
                          ? 'QUOTA'
                          : p.disabledConfigReason
                            ? p.disabledConfigReason
                            : !p.configured
                              ? 'UNSET'
                              : 'COOLDOWN'}
                    </Badge>
                  </div>
                ))}
              </div>
            </div>
          )}
        </Card>

        <Card className="p-6">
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
    </div>
  );
}
