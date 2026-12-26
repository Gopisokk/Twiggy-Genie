import { getCityCentre, normalizeCityName } from '@twiggy/shared';

export type WeatherCategory = 'rainy' | 'hot' | 'cool' | 'mild';

export interface CityWeatherResult {
  city: string;
  available: boolean;
  isLive: boolean;
  observationType: 'current' | 'forecast' | 'unavailable';
  provider: 'open-meteo';
  category: WeatherCategory | null;
  temperatureC: number | null;
  apparentTemperatureC: number | null;
  precipitationMm: number | null;
  precipitationProbabilityPct: number | null;
  weatherCode: number | null;
  conditionLabel: string;
  foodSuggestionPrompt: string | null;
  fetchedAt: string;
  cached: boolean;
  errorReason?: string;
}

interface CacheEntry {
  expiresAt: number;
  value: CityWeatherResult;
}

// Non-sensitive city-level weather cache ONLY (never stores user-specific data)
const cityWeatherCache = new Map<string, CacheEntry>();

export function clearWeatherCache(): void {
  cityWeatherCache.clear();
}

function classifyWeatherCode(params: {
  weatherCode: number;
  precipitationMm: number;
  precipProbPct: number | null;
  tempC: number;
}): {
  category: WeatherCategory;
  conditionLabel: string;
  foodSuggestionPrompt: string;
} {
  const { weatherCode, precipitationMm, precipProbPct, tempC } = params;
  // WMO weather codes >= 51 (drizzle/rain/showers/thunderstorm)
  const isRainyCode =
    (weatherCode >= 51 && weatherCode <= 67) ||
    (weatherCode >= 80 && weatherCode <= 99);

  if (isRainyCode || precipitationMm >= 0.3 || (precipProbPct ?? 0) >= 60) {
    return {
      category: 'rainy',
      conditionLabel:
        precipitationMm >= 0.3 || isRainyCode
          ? 'Rainy / wet conditions'
          : `High chance of rain (${precipProbPct}%)`,
      foodSuggestionPrompt:
        'Rainy weather makes warm snacks, crispy chaat, or comforting hot bowls appealing.',
    };
  }

  if (tempC >= 32) {
    return {
      category: 'hot',
      conditionLabel: `Hot weather (${Math.round(tempC)}°C)`,
      foodSuggestionPrompt:
        'Warm conditions — light, refreshing options or lighter meals might feel great.',
    };
  }

  if (tempC <= 21) {
    return {
      category: 'cool',
      conditionLabel: `Cool weather (${Math.round(tempC)}°C)`,
      foodSuggestionPrompt:
        'Cool weather — a warm, hearty meal like hot biryani or North Indian curry fits nicely.',
    };
  }

  return {
    category: 'mild',
    conditionLabel: `Pleasant weather (${Math.round(tempC)}°C)`,
    foodSuggestionPrompt: 'Pleasant weather — great for any dining preference.',
  };
}

export async function getCityWeather(
  cityInput: string,
  options: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    bypassCache?: boolean;
  } = {},
): Promise<CityWeatherResult> {
  const normalizedCity = normalizeCityName(cityInput);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (!normalizedCity) {
    return {
      city: cityInput,
      available: false,
      isLive: false,
      observationType: 'unavailable',
      provider: 'open-meteo',
      category: null,
      temperatureC: null,
      apparentTemperatureC: null,
      precipitationMm: null,
      precipitationProbabilityPct: null,
      weatherCode: null,
      conditionLabel: 'Weather unavailable for unsupported location.',
      foodSuggestionPrompt: null,
      fetchedAt: nowIso,
      cached: false,
      errorReason: `Unsupported city "${cityInput}".`,
    };
  }

  const cacheTtlMs = Number(process.env.WEATHER_CACHE_TTL_MS ?? 10 * 60 * 1000);
  if (!options.bypassCache) {
    const hit = cityWeatherCache.get(normalizedCity);
    if (hit && hit.expiresAt > nowMs) {
      return { ...hit.value, cached: true };
    }
  }

  const coords = getCityCentre(normalizedCity)!;
  const baseUrl = (
    process.env.WEATHER_API_BASE_URL ?? 'https://api.open-meteo.com/v1/forecast'
  ).replace(/\/+$/, '');
  const url = `${baseUrl}?latitude=${coords.lat}&longitude=${coords.lng}&current=temperature_2m,apparent_temperature,precipitation,weather_code&hourly=temperature_2m,precipitation_probability,weather_code&forecast_days=1&timezone=Asia%2FKolkata`;

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs =
    options.timeoutMs ?? Number(process.env.WEATHER_TIMEOUT_MS ?? 4000);

  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 429) {
      return {
        city: normalizedCity,
        available: false,
        isLive: false,
        observationType: 'unavailable',
        provider: 'open-meteo',
        category: null,
        temperatureC: null,
        apparentTemperatureC: null,
        precipitationMm: null,
        precipitationProbabilityPct: null,
        weatherCode: null,
        conditionLabel: 'Weather service rate-limited; skipping live weather signal.',
        foodSuggestionPrompt: null,
        fetchedAt: nowIso,
        cached: false,
        errorReason: 'HTTP 429 rate limit exceeded.',
      };
    }

    if (!res.ok) {
      return {
        city: normalizedCity,
        available: false,
        isLive: false,
        observationType: 'unavailable',
        provider: 'open-meteo',
        category: null,
        temperatureC: null,
        apparentTemperatureC: null,
        precipitationMm: null,
        precipitationProbabilityPct: null,
        weatherCode: null,
        conditionLabel: 'Weather service unavailable.',
        foodSuggestionPrompt: null,
        fetchedAt: nowIso,
        cached: false,
        errorReason: `HTTP ${res.status}`,
      };
    }

    const json = (await res.json()) as {
      current?: {
        temperature_2m?: number;
        apparent_temperature?: number;
        precipitation?: number;
        weather_code?: number;
      };
      hourly?: {
        temperature_2m?: number[];
        precipitation_probability?: number[];
        weather_code?: number[];
      };
    };

    if (
      json.current &&
      typeof json.current.temperature_2m === 'number' &&
      typeof json.current.weather_code === 'number'
    ) {
      const tempC = json.current.temperature_2m;
      const apparentC =
        typeof json.current.apparent_temperature === 'number'
          ? json.current.apparent_temperature
          : tempC;
      const precipMm =
        typeof json.current.precipitation === 'number' ? json.current.precipitation : 0;
      const precipProb =
        Array.isArray(json.hourly?.precipitation_probability) &&
        typeof json.hourly.precipitation_probability[0] === 'number'
          ? json.hourly.precipitation_probability[0]
          : null;
      const code = json.current.weather_code;
      const classified = classifyWeatherCode({
        weatherCode: code,
        precipitationMm: precipMm,
        precipProbPct: precipProb,
        tempC,
      });

      const result: CityWeatherResult = {
        city: normalizedCity,
        available: true,
        isLive: true,
        observationType: 'current',
        provider: 'open-meteo',
        category: classified.category,
        temperatureC: tempC,
        apparentTemperatureC: apparentC,
        precipitationMm: precipMm,
        precipitationProbabilityPct: precipProb,
        weatherCode: code,
        conditionLabel: classified.conditionLabel,
        foodSuggestionPrompt: classified.foodSuggestionPrompt,
        fetchedAt: nowIso,
        cached: false,
      };
      cityWeatherCache.set(normalizedCity, {
        expiresAt: nowMs + cacheTtlMs,
        value: result,
      });
      return result;
    }

    // Distinguish hourly forecast fallback when current snapshot is absent
    if (
      json.hourly &&
      Array.isArray(json.hourly.temperature_2m) &&
      typeof json.hourly.temperature_2m[0] === 'number'
    ) {
      const tempC = json.hourly.temperature_2m[0];
      const code = json.hourly.weather_code?.[0] ?? 0;
      const precipProb = json.hourly.precipitation_probability?.[0] ?? 0;
      const classified = classifyWeatherCode({
        weatherCode: code,
        precipitationMm: 0,
        precipProbPct: precipProb,
        tempC,
      });
      const result: CityWeatherResult = {
        city: normalizedCity,
        available: true,
        isLive: false,
        observationType: 'forecast',
        provider: 'open-meteo',
        category: classified.category,
        temperatureC: tempC,
        apparentTemperatureC: null,
        precipitationMm: null,
        precipitationProbabilityPct: precipProb,
        weatherCode: code,
        conditionLabel: `Forecast: ${classified.conditionLabel}`,
        foodSuggestionPrompt: classified.foodSuggestionPrompt,
        fetchedAt: nowIso,
        cached: false,
      };
      cityWeatherCache.set(normalizedCity, {
        expiresAt: nowMs + cacheTtlMs,
        value: result,
      });
      return result;
    }

    return {
      city: normalizedCity,
      available: false,
      isLive: false,
      observationType: 'unavailable',
      provider: 'open-meteo',
      category: null,
      temperatureC: null,
      apparentTemperatureC: null,
      precipitationMm: null,
      precipitationProbabilityPct: null,
      weatherCode: null,
      conditionLabel: 'Weather response missing expected fields.',
      foodSuggestionPrompt: null,
      fetchedAt: nowIso,
      cached: false,
      errorReason: 'Malformed provider payload.',
    };
  } catch (err) {
    return {
      city: normalizedCity,
      available: false,
      isLive: false,
      observationType: 'unavailable',
      provider: 'open-meteo',
      category: null,
      temperatureC: null,
      apparentTemperatureC: null,
      precipitationMm: null,
      precipitationProbabilityPct: null,
      weatherCode: null,
      conditionLabel: 'Weather service could not be reached right now.',
      foodSuggestionPrompt: null,
      fetchedAt: nowIso,
      cached: false,
      errorReason: err instanceof Error ? err.message : 'Weather fetch failed',
    };
  }
}
