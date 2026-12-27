'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  KNOWN_ALLERGENS,
  SUPPORTED_CITIES,
  SUPPORTED_DIETS,
  type DietType,
  type PreferredLanguage,
} from '@twiggy/shared';
import {
  Check,
  ChevronDown,
  Copy,
  Trash2,
  User,
} from 'lucide-react';
import { useAuth } from '@/components/auth-context';
import {
  Badge,
  Button,
  Card,
  Input,
  formatDietLabel,
} from '@/components/ui/primitives';
import { API_BASE_URL, apiFetch, ApiClientError } from '@/lib/api';

const ORDERED_LANGUAGES: PreferredLanguage[] = [
  'english',
  'hinglish',
  'hindi',
  'auto',
];

const LANG_OPTIONS: Record<PreferredLanguage, string> = {
  english: 'English',
  hinglish: 'Hinglish',
  hindi: 'Hindi',
  auto: 'Auto (match my messages)',
};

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
  const [preferredLanguage, setPreferredLanguage] = useState<PreferredLanguage>('english');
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
      // ignore
    }
  };

  const loadLlmStatus = async () => {
    try {
      const s = await apiFetch<typeof llmStatus>('/api/llm/status');
      setLlmStatus(s);
    } catch {
      // ignore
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
      setPreferredLanguage(profile.preferredLanguage ?? 'english');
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
      setError('Enter both coordinates together, or clear both.');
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
      setSavedMsg('Your preferences have been saved.');
    } catch (err) {
      setError(
        err instanceof ApiClientError ? err.message : 'Could not save your changes.',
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
      <div className="mx-auto max-w-md px-4 py-20 text-center">
        <Card className="p-8">
          <User className="mx-auto h-9 w-9 text-ink-300" />
          <h1 className="mt-4 text-xl font-bold text-ink-900">
            Sign in to manage your account
          </h1>
          <Link href="/login" className="mt-5 inline-block">
            <Button>Sign in</Button>
          </Link>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
      <div>
        <h1 className="text-2xl font-bold tracking-[-0.025em] text-ink-900 sm:text-3xl">
          Account &amp; preferences
        </h1>
        <p className="mt-1 text-sm text-ink-500">
          Your delivery area, diet, allergies, and language apply everywhere you order.
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-12">
        {/* Main Preferences Form */}
        <Card className="p-6 lg:col-span-7">
          {savedMsg && (
            <div className="mb-4 rounded-xl border border-herb-200 bg-herb-50 px-4 py-3 text-sm text-herb-700">
              {savedMsg}
            </div>
          )}
          {error && (
            <div className="mb-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
              {error}
            </div>
          )}

          <form onSubmit={handleSave} className="space-y-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-500">
                  Name
                </label>
                <Input value={name} onChange={(e) => setName(e.target.value)} required />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-500">
                  Typical budget (₹)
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
                <label className="mb-1.5 block text-xs font-medium text-ink-500">
                  City
                </label>
                <select
                  value={city}
                  onChange={(e) => setCity(e.target.value)}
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
                <label className="mb-1.5 block text-xs font-medium text-ink-500">
                  Delivery address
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
                <span>
                  Map location:{' '}
                  <strong className="text-ink-900">
                    {profile?.coordinateSource === 'USER_PROVIDED'
                      ? 'Custom pin'
                      : profile?.coordinateSource === 'GEOCODED'
                        ? 'Matched address'
                        : 'Approximate city centre'}
                  </strong>
                </span>
                <ChevronDown className="h-3.5 w-3.5 text-ink-400" />
              </summary>
              <div className="mt-3 grid gap-3 pb-1 sm:grid-cols-2">
                <Input
                  type="number"
                  step="any"
                  min={-90}
                  max={90}
                  placeholder="Latitude"
                  value={latitude}
                  onChange={(e) => setLatitude(e.target.value)}
                />
                <Input
                  type="number"
                  step="any"
                  min={-180}
                  max={180}
                  placeholder="Longitude"
                  value={longitude}
                  onChange={(e) => setLongitude(e.target.value)}
                />
              </div>
            </details>

            <div>
              <label className="mb-2 block text-xs font-medium text-ink-500">
                Diet
              </label>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {SUPPORTED_DIETS.map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setDiet(d)}
                    className={`rounded-xl border py-2 text-sm font-medium transition-colors ${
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
                  const active = allergens.includes(a);
                  return (
                    <button
                      key={a}
                      type="button"
                      onClick={() => toggleAllergen(a)}
                      className={`rounded-full border px-3 py-1.5 text-xs font-medium capitalize transition-colors ${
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
              <div className="mt-2.5 flex gap-2">
                <Input
                  placeholder="Add another allergy"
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

            <div className="space-y-3 rounded-xl border border-line bg-canvas p-4">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-ink-500">
                  Preferred language
                </label>
                <select
                  value={preferredLanguage}
                  onChange={(e) =>
                    setPreferredLanguage(e.target.value as PreferredLanguage)
                  }
                  className="h-10 w-full rounded-xl border border-line bg-surface px-3 text-sm"
                >
                  {ORDERED_LANGUAGES.map((l) => (
                    <option key={l} value={l}>
                      {LANG_OPTIONS[l]}
                    </option>
                  ))}
                </select>
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-700">
                <input
                  type="checkbox"
                  checked={enableContextual}
                  onChange={(e) => setEnableContextual(e.target.checked)}
                  className="accent-brand-500"
                />
                Suggest dishes for the time of day
              </label>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-700">
                <input
                  type="checkbox"
                  checked={enableWeather}
                  onChange={(e) => setEnableWeather(e.target.checked)}
                  className="accent-brand-500"
                />
                Suggest dishes based on local weather
              </label>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-700">
                <input
                  type="checkbox"
                  checked={memoryOptOut}
                  onChange={(e) => setMemoryOptOut(e.target.checked)}
                  className="accent-brand-500"
                />
                Turn off saved food preferences
              </label>
            </div>

            <Button type="submit" size="lg" disabled={saving}>
              {saving ? 'Saving...' : 'Save changes'}
            </Button>
          </form>
        </Card>

        {/* Right Column: Saved Preferences */}
        <div className="space-y-6 lg:col-span-5">
          <Card className="p-6">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-ink-900">
                Saved food notes
              </h2>
              {memoryData && memoryData.preferences.length > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    await apiFetch('/api/preferences/memory', { method: 'DELETE' });
                    await loadMemory();
                  }}
                >
                  Clear all
                </Button>
              )}
            </div>

            {memoryOptOut || memoryData?.optedOut ? (
              <p className="mt-3 text-xs text-ink-500">
                Preference memory is turned off for your account.
              </p>
            ) : (
              <div className="mt-3 space-y-3">
                <p className="text-xs text-ink-500">
                  Learned from {memoryData?.totalOrdersAnalyzed ?? 0} past{' '}
                  {memoryData?.totalOrdersAnalyzed === 1 ? 'order' : 'orders'}, or
                  add your own note below.
                </p>

                <div className="flex gap-2">
                  <Input
                    placeholder="e.g. Less oil, prefer mild spice"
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
                  <div className="max-h-60 space-y-2 overflow-y-auto pt-1">
                    {memoryData.preferences.map((pref) => (
                      <div
                        key={pref.id}
                        className="flex items-center justify-between gap-2 rounded-xl border border-line bg-canvas px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <p className="truncate font-medium text-ink-900">
                            {pref.label}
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
                          className="text-ink-400 hover:text-rose-600"
                          title="Remove note"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-ink-400">
                    No saved notes yet. Place an order or add a personal preference.
                  </p>
                )}
              </div>
            )}
          </Card>

          {/* Calm Collapsed Advanced Panel preserving MCP & AI diagnostics */}
          <details className="rounded-2xl border border-line bg-surface px-5 py-4 text-xs">
            <summary className="flex cursor-pointer list-none items-center justify-between font-medium text-ink-600 hover:text-ink-900">
              <span>Connect an AI app</span>
              <ChevronDown className="h-4 w-4 text-ink-400" />
            </summary>

            <div className="mt-4 space-y-4 border-t border-line pt-4">
              <div>
                <p className="font-medium text-ink-700">External client endpoint</p>
                <code className="mt-1 block rounded-lg bg-canvas px-3 py-2 font-mono text-[11px] text-ink-900">
                  {API_BASE_URL}/mcp
                </code>
              </div>

              <div>
                <div className="flex items-center justify-between">
                  <p className="font-medium text-ink-700">Access token</p>
                  <Button size="sm" variant="ghost" onClick={copyToken}>
                    {copied ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-herb-600" />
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
                <code className="mt-1 block truncate rounded-lg bg-ink-900 px-3 py-2 font-mono text-[11px] text-stone-100">
                  {token ?? 'No active token'}
                </code>
              </div>

              {llmStatus && (
                <div className="space-y-2 border-t border-line pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-medium text-ink-700">Assistant service status</p>
                    <span className="text-[11px] text-ink-400">
                      {llmStatus.providers.filter((p) => p.configured).length} of{' '}
                      {llmStatus.providers.length} configured
                    </span>
                  </div>
                  <p className="text-[11px] text-ink-400">
                    Only configured free-tier providers participate in failover; unconfigured entries are skipped automatically.
                  </p>
                  <div className="space-y-1.5">
                    {llmStatus.providers.map((p) => (
                      <div
                        key={p.providerId}
                        className="flex items-center justify-between gap-2 rounded-lg bg-canvas px-3 py-2"
                      >
                        <span className="truncate font-medium text-ink-900">
                          {p.displayName}
                        </span>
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
                            ? 'Ready'
                            : p.quotaExhausted
                              ? 'Limit reached'
                              : !p.configured
                                ? 'Not set'
                                : 'Paused'}
                        </Badge>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}
