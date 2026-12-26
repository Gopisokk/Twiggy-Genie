import {
  AppError,
  clearAllUserPreferences,
  deleteUserPreference,
  getCityWeather,
  getContextualRecommendations,
  getUserPreferenceSummary,
  recallRevalidatedUsualOrders,
  setMemoryOptOut,
  updateUserProfile,
  upsertExplicitPreference,
} from '@twiggy/commerce';
import {
  MealSlotSchema,
  PreferredLanguageSchema,
  UpsertExplicitPreferenceSchema,
  evaluateVoiceTranscriptApproval,
  extractNormalizedFoodConstraints,
  getVoiceRecognitionLocale,
  resolveTargetReplyLanguage,
} from '@twiggy/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';

const GROQ_STT_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_DEFAULT_STT_MODEL = 'whisper-large-v3-turbo';

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/flac',
]);

const STT_PROMPT_EN =
  'Twiggy Genie food order in English. Common words: paneer, biryani, masala dosa, idli, vada, chaat, vegetarian, jain, egg, chicken, peanut, dairy, soy, gluten, rupees, order.';
const STT_PROMPT_HINGLISH =
  'Twiggy Genie mixed Hindi-English Hinglish food order. Examples: mujhe spicy paneer चाहिए under 300 rupees, bina moongfali, do masala dosa, veg biryani, jain thali, dairy free, 30 min mein.';
const STT_PROMPT_HI =
  'ट्विगी जीनी फूड ऑर्डर। पनीर, बिरयानी, मसाला डोसा, इडली, वड़ा, चाट, शाकाहारी, जैन, अंडा, चिकन, मूंगफली, डेयरी, सोया, तीखा, रुपये, ऑर्डर।';

// Per-user sliding-window rate limiter strictly keyed by authenticated userId
const sttRateBuckets = new Map<string, number[]>();

function getSttLimits() {
  const maxBytesEnv = Number(process.env.MAX_STT_AUDIO_BYTES ?? 5 * 1024 * 1024);
  const maxDurationEnv = Number(process.env.MAX_STT_DURATION_SECONDS ?? 60);
  const rateLimitEnv = Number(process.env.STT_RATE_LIMIT ?? 20);
  return {
    maxBytes:
      Number.isFinite(maxBytesEnv) && maxBytesEnv >= 1024
        ? Math.min(Math.floor(maxBytesEnv), 10 * 1024 * 1024)
        : 5 * 1024 * 1024,
    maxDurationSeconds:
      Number.isFinite(maxDurationEnv) && maxDurationEnv >= 5
        ? Math.min(Math.floor(maxDurationEnv), 120)
        : 60,
    rateLimitPerMinute:
      Number.isFinite(rateLimitEnv) && rateLimitEnv >= 1
        ? Math.floor(rateLimitEnv)
        : 20,
  };
}

function checkUserSttRateLimit(userId: string, limitPerMinute: number): {
  allowed: boolean;
  retryAfterSeconds: number;
} {
  const now = Date.now();
  const windowMs = 60_000;
  const recent = (sttRateBuckets.get(userId) ?? []).filter((ts) => now - ts < windowMs);
  if (recent.length >= limitPerMinute) {
    const oldest = recent[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    sttRateBuckets.set(userId, recent);
    return { allowed: false, retryAfterSeconds };
  }
  recent.push(now);
  sttRateBuckets.set(userId, recent);
  // Prevent unbounded growth on long-running single-instance servers
  if (sttRateBuckets.size > 2000) {
    for (const [k, timestamps] of sttRateBuckets) {
      if (timestamps.every((ts) => now - ts >= windowMs)) {
        sttRateBuckets.delete(k);
      }
    }
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

/**
 * Computes true duration in seconds directly from a RIFF/WAVE header when possible,
 * preventing clients from bypassing the server duration cap by spoofing durationMs.
 */
function parseWavDurationSeconds(buf: Buffer): number | null {
  if (buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let offset = 12;
  let byteRate = 0;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && bodyStart + 12 <= buf.length) {
      byteRate = buf.readUInt32LE(bodyStart + 8);
    } else if (chunkId === 'data') {
      dataSize = chunkSize;
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }
  if (byteRate <= 0 || dataSize <= 0) return null;
  return dataSize / byteRate;
}

function parseRetryAfterSeconds(header: string | null): number | null {
  if (!header) return null;
  const asNum = Number(header.trim());
  if (Number.isFinite(asNum) && asNum > 0) return Math.ceil(asNum);
  const asDate = Date.parse(header);
  if (Number.isFinite(asDate)) {
    const delta = Math.ceil((asDate - Date.now()) / 1000);
    return delta > 0 ? delta : null;
  }
  return null;
}

function mimeToExt(baseMime: string): string {
  switch (baseMime) {
    case 'audio/ogg':
      return 'ogg';
    case 'audio/wav':
    case 'audio/x-wav':
    case 'audio/wave':
      return 'wav';
    case 'audio/mpeg':
    case 'audio/mp3':
      return 'mp3';
    case 'audio/mp4':
    case 'audio/m4a':
    case 'audio/x-m4a':
      return 'm4a';
    case 'audio/flac':
      return 'flac';
    default:
      return 'webm';
  }
}

interface SttAttemptResult {
  ok: true;
  transcript: string;
  provider: string;
  model: string;
  durationSeconds: number | null;
}

interface SttAttemptError {
  ok: false;
  code:
    | 'STT_QUOTA_EXCEEDED'
    | 'STT_UNAVAILABLE'
    | 'STT_TIMEOUT'
    | 'STT_DURATION_EXCEEDED'
    | 'STT_PROVIDER_ERROR';
  statusCode: number;
  message: string;
  retryAfterSeconds: number | null;
}

async function callOpenAiCompatibleStt(params: {
  targetUrl: string;
  providerLabel: string;
  modelName: string;
  bearerKey: string | null;
  audioBuffer: Buffer;
  baseMime: string;
  effectiveLang: 'auto' | 'english' | 'hindi' | 'hinglish';
  timeoutMs: number;
}): Promise<SttAttemptResult | SttAttemptError> {
  const form = new FormData();
  form.append(
    'file',
    new Blob([params.audioBuffer], { type: params.baseMime }),
    `voice-clip.${mimeToExt(params.baseMime)}`,
  );
  form.append('model', params.modelName);
  form.append('response_format', 'json');
  form.append('temperature', '0');

  if (params.effectiveLang === 'hindi') {
    form.append('language', 'hi');
    form.append('prompt', STT_PROMPT_HI);
  } else if (params.effectiveLang === 'english') {
    form.append('language', 'en');
    form.append('prompt', STT_PROMPT_EN);
  } else {
    // Omit language for Hinglish / auto so Whisper preserves mixed Hindi-English code-switching
    form.append('prompt', STT_PROMPT_HINGLISH);
  }

  const headers: Record<string, string> = {};
  if (params.bearerKey) {
    headers.Authorization = `Bearer ${params.bearerKey}`;
  }

  let res: Response;
  try {
    res = await fetch(params.targetUrl, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(params.timeoutMs),
    });
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      ok: false,
      code: isTimeout ? 'STT_TIMEOUT' : 'STT_UNAVAILABLE',
      statusCode: isTimeout ? 504 : 503,
      message: isTimeout
        ? `${params.providerLabel} speech transcription timed out. Your cart and chat are safe.`
        : `${params.providerLabel} speech-to-text endpoint could not be reached. Your cart and chat are safe.`,
      retryAfterSeconds: null,
    };
  }

  if (res.status === 429) {
    const retryAfterSeconds = parseRetryAfterSeconds(res.headers.get('retry-after'));
    return {
      ok: false,
      code: 'STT_QUOTA_EXCEEDED',
      statusCode: 429,
      message: retryAfterSeconds
        ? `${params.providerLabel} free speech-to-text rate/quota limit reached (retry in ~${retryAfterSeconds}s). This is a voice transcription limit — NOT your Genie LLM chat quota. Your cart and chat are preserved.`
        : `${params.providerLabel} free speech-to-text rate/quota limit reached. This is a voice transcription limit — NOT your Genie LLM chat quota. Your cart and chat are preserved.`,
      retryAfterSeconds,
    };
  }

  if (res.status === 400) {
    const payload = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    if (payload.error === 'duration_exceeded') {
      return {
        ok: false,
        code: 'STT_DURATION_EXCEEDED',
        statusCode: 400,
        message: payload.message ?? 'Audio duration exceeds the maximum allowed limit.',
        retryAfterSeconds: null,
      };
    }
    return {
      ok: false,
      code: 'STT_PROVIDER_ERROR',
      statusCode: 400,
      message: `${params.providerLabel} could not decode this audio clip. Please record again or type manually.`,
      retryAfterSeconds: null,
    };
  }

  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      code: 'STT_PROVIDER_ERROR',
      statusCode: 502,
      message: `${params.providerLabel} speech-to-text authentication failed. Check server-side credentials. No paid fallback was called.`,
      retryAfterSeconds: null,
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      code: res.status >= 500 ? 'STT_UNAVAILABLE' : 'STT_PROVIDER_ERROR',
      statusCode: 502,
      message: `${params.providerLabel} speech-to-text failed (HTTP ${res.status}). No paid fallback was called. Please retry or edit text manually.`,
      retryAfterSeconds: null,
    };
  }

  const json = (await res.json()) as { text?: string; duration_seconds?: number };
  return {
    ok: true,
    transcript: typeof json.text === 'string' ? json.text.trim() : '',
    provider: params.providerLabel,
    model: params.modelName,
    durationSeconds:
      typeof json.duration_seconds === 'number' ? json.duration_seconds : null,
  };
}

function resolveFreeSttChain() {
  const groqKey =
    process.env.STT_DISABLE_GROQ === 'true' ? '' : (process.env.GROQ_API_KEY?.trim() ?? '');
  const sttApiUrl = process.env.STT_API_URL?.trim() ?? '';
  const groqUrl = process.env.GROQ_STT_API_URL?.trim() || GROQ_STT_URL;
  const groqModel = process.env.GROQ_STT_MODEL?.trim() || process.env.STT_MODEL?.trim() || GROQ_DEFAULT_STT_MODEL;
  const customKey = process.env.STT_API_KEY?.trim() || null;
  const customModel = process.env.WHISPER_MODEL?.trim() || process.env.STT_MODEL?.trim() || 'small';
  return { groqKey, groqUrl, groqModel, sttApiUrl, customKey, customModel };
}

async function probeCustomSttHealth(sttApiUrl: string): Promise<{
  reachable: boolean;
  provider: string;
  model: string | null;
}> {
  try {
    const parsed = new URL(sttApiUrl);
    const res = await fetch(`${parsed.origin}/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (res.ok) {
      const data = (await res.json().catch(() => ({}))) as {
        provider?: string;
        model?: string;
      };
      return {
        reachable: true,
        provider: data.provider ?? 'local-faster-whisper',
        model: data.model ?? null,
      };
    }
  } catch {
    // Configured self-hosted endpoint is offline right now
  }
  return { reachable: false, provider: 'configured-offline', model: null };
}

export async function registerFeatureRoutes(app: FastifyInstance): Promise<void> {
  // G2: Personal Food Preference Memory
  app.get('/api/preferences/memory', async (request) => {
    const auth = await requireAuth(request);
    return getUserPreferenceSummary(auth);
  });

  app.post('/api/preferences/memory', async (request, reply) => {
    const auth = await requireAuth(request);
    const input = UpsertExplicitPreferenceSchema.parse(request.body);
    const saved = await upsertExplicitPreference(auth, input);
    return reply.status(201).send({ preference: saved });
  });

  app.post('/api/preferences/memory/recall', async (request) => {
    const auth = await requireAuth(request);
    const body = z
      .object({
        restaurantQuery: z.string().trim().min(1).optional(),
        mealSlot: MealSlotSchema.optional(),
        avoidLastRestaurant: z.boolean().optional(),
      })
      .parse(request.body ?? {});
    return recallRevalidatedUsualOrders(auth, body);
  });

  app.delete('/api/preferences/memory/:id', async (request) => {
    const auth = await requireAuth(request);
    const params = z.object({ id: z.string().min(1) }).parse(request.params);
    return deleteUserPreference(auth, params.id);
  });

  app.delete('/api/preferences/memory', async (request) => {
    const auth = await requireAuth(request);
    return clearAllUserPreferences(auth);
  });

  // Privacy, Language & Personalization Settings
  app.patch('/api/preferences/settings', async (request) => {
    const auth = await requireAuth(request);
    const body = z
      .object({
        memoryOptOut: z.boolean().optional(),
        preferredLanguage: PreferredLanguageSchema.optional(),
        enableContextualRecommendations: z.boolean().optional(),
        enableWeatherRecommendations: z.boolean().optional(),
      })
      .strict()
      .parse(request.body ?? {});

    let updated = auth.profile;
    if (body.memoryOptOut !== undefined) {
      updated = await setMemoryOptOut(auth, body.memoryOptOut);
    }

    if (
      body.preferredLanguage !== undefined ||
      body.enableContextualRecommendations !== undefined ||
      body.enableWeatherRecommendations !== undefined
    ) {
      updated = await updateUserProfile(auth, {
        ...(body.preferredLanguage !== undefined
          ? { preferredLanguage: body.preferredLanguage }
          : {}),
        ...(body.enableContextualRecommendations !== undefined
          ? { enableContextualRecommendations: body.enableContextualRecommendations }
          : {}),
        ...(body.enableWeatherRecommendations !== undefined
          ? { enableWeatherRecommendations: body.enableWeatherRecommendations }
          : {}),
      });
    }

    return { profile: updated };
  });

  // Bonus 4 & 5: IST Time-of-Day + Weather Contextual Recommendations
  app.get('/api/recommendations/contextual', async (request) => {
    const auth = await requireAuth(request);
    const q = z
      .object({
        maxBudget: z.coerce.number().int().positive().optional(),
        limit: z.coerce.number().int().min(1).max(12).optional(),
      })
      .parse(request.query ?? {});
    return getContextualRecommendations(auth, q);
  });

  app.get('/api/weather', async (request) => {
    const auth = await requireAuth(request);
    const q = z
      .object({ city: z.string().trim().min(1).optional() })
      .parse(request.query ?? {});

    if (!auth.profile.enableWeatherRecommendations) {
      return {
        enabled: false,
        weather: null,
        message: 'Weather recommendations are disabled in your preferences.',
      };
    }

    const weather = await getCityWeather(q.city ?? auth.profile.city);
    return { enabled: true, weather };
  });

  // Bonus 1 & 2: Deterministic Voice Transcript & Hinglish/Devanagari Constraint Helper
  app.post('/api/voice/normalize', async (request) => {
    const auth = await requireAuth(request);
    const body = z
      .object({
        transcript: z.string().max(1500),
      })
      .parse(request.body ?? {});

    const constraints = extractNormalizedFoodConstraints(body.transcript);
    const approvalSafety = evaluateVoiceTranscriptApproval(body.transcript);
    const targetReplyLanguage = resolveTargetReplyLanguage({
      preferredLanguage: auth.profile.preferredLanguage,
      latestMessageText: body.transcript,
    });

    return {
      transcript: body.transcript,
      detectedLanguage: constraints.detectedLanguage,
      targetReplyLanguage,
      voiceLocale: getVoiceRecognitionLocale(targetReplyLanguage),
      constraints,
      approvalSafety,
    };
  });

  // Bonus 1: Live availability check for the STRICTLY FREE STT provider chain:
  //   1) Groq Free API (whisper-large-v3-turbo) when GROQ_API_KEY is set
  //   2) Self-hosted Faster-Whisper / IndicConformer (STT_API_URL)
  //   3) Browser Web Speech API (client-side fallback)
  // Paid OpenAI / Google / Sarvam transcription providers are intentionally NOT integrated.
  app.get('/api/voice/status', async () => {
    const limits = getSttLimits();
    const chain = resolveFreeSttChain();
    const customHealth = chain.sttApiUrl
      ? await probeCustomSttHealth(chain.sttApiUrl)
      : { reachable: false, provider: null, model: null };

    if (chain.groqKey) {
      return {
        serverSttAvailable: true,
        primaryProvider: 'groq',
        provider: 'groq',
        model: chain.groqModel,
        fallbackAvailable: customHealth.reachable,
        fallbackProvider: customHealth.reachable ? customHealth.provider : null,
        fallbackModel: customHealth.reachable ? customHealth.model : null,
        browserFallbackSupported: true,
        paidProvidersDisabled: true,
        maxFileSizeBytes: limits.maxBytes,
        maxDurationSeconds: limits.maxDurationSeconds,
        rateLimitPerMinute: limits.rateLimitPerMinute,
        supportedLocales: ['en-IN', 'hi-IN'],
      };
    }

    if (chain.sttApiUrl) {
      return {
        serverSttAvailable: customHealth.reachable,
        primaryProvider: customHealth.provider ?? 'configured-offline',
        provider: customHealth.provider ?? 'configured-offline',
        model: customHealth.reachable ? (customHealth.model ?? chain.customModel) : null,
        fallbackAvailable: false,
        fallbackProvider: null,
        fallbackModel: null,
        browserFallbackSupported: true,
        paidProvidersDisabled: true,
        maxFileSizeBytes: limits.maxBytes,
        maxDurationSeconds: limits.maxDurationSeconds,
        rateLimitPerMinute: limits.rateLimitPerMinute,
        supportedLocales: ['en-IN', 'hi-IN'],
      };
    }

    return {
      serverSttAvailable: false,
      primaryProvider: null,
      provider: null,
      model: null,
      fallbackAvailable: false,
      fallbackProvider: null,
      fallbackModel: null,
      browserFallbackSupported: true,
      paidProvidersDisabled: true,
      maxFileSizeBytes: limits.maxBytes,
      maxDurationSeconds: limits.maxDurationSeconds,
      rateLimitPerMinute: limits.rateLimitPerMinute,
      supportedLocales: ['en-IN', 'hi-IN'],
    };
  });

  // Bonus 1: Authenticated Server-Side Speech-to-Text (FREE providers only!)
  // Priority:
  //   1) Groq Free API (whisper-large-v3-turbo) via GROQ_API_KEY
  //   2) Self-hosted Faster-Whisper / IndicConformer via STT_API_URL
  // Paid OpenAI / Google / Sarvam transcription services are strictly excluded.
  app.post(
    '/api/voice/transcribe',
    { bodyLimit: 10 * 1024 * 1024 },
    async (request, reply) => {
      const auth = await requireAuth(request);
      const limits = getSttLimits();

      // Per-user rate limit keyed strictly to authenticated userId
      const rl = checkUserSttRateLimit(auth.userId, limits.rateLimitPerMinute);
      if (!rl.allowed) {
        void reply.header('retry-after', String(rl.retryAfterSeconds));
        return reply.status(429).send({
          error: 'STT_RATE_LIMITED',
          source: 'stt',
          retryAfterSeconds: rl.retryAfterSeconds,
          message: `Voice transcription rate limit reached (${limits.rateLimitPerMinute} requests/minute). Please wait ${rl.retryAfterSeconds}s or type your request manually. Your cart and chat are safe.`,
        });
      }

      const body = z
        .object({
          audioBase64: z.string().min(1).max(14_000_000),
          mimeType: z
            .string()
            .trim()
            .regex(/^audio\/[a-z0-9.+-]+(?:\s*;.*)?$/i)
            .default('audio/webm'),
          language: PreferredLanguageSchema.optional(),
          durationMs: z.number().finite().nonnegative().max(600_000).optional(),
        })
        .parse(request.body ?? {});

      const baseMime = (body.mimeType.split(';')[0] ?? 'audio/webm').trim().toLowerCase();
      if (!ALLOWED_AUDIO_MIMES.has(baseMime)) {
        return reply.status(400).send({
          error: 'STT_UNSUPPORTED_MIME',
          source: 'stt',
          message: `Unsupported audio format (${baseMime}). Record with WebM, OGG, WAV, MP3, M4A, or FLAC.`,
        });
      }

      const audioBuffer = Buffer.from(body.audioBase64, 'base64');
      if (audioBuffer.length < 200) {
        return reply.status(400).send({
          error: 'STT_EMPTY_AUDIO',
          source: 'stt',
          message: 'Audio clip is empty or too short to contain speech. Please record again or type manually.',
        });
      }
      if (audioBuffer.length > limits.maxBytes) {
        return reply.status(413).send({
          error: 'STT_INVALID_AUDIO_SIZE',
          source: 'stt',
          maxFileSizeBytes: limits.maxBytes,
          message: `Audio clip exceeds the ${Math.round(limits.maxBytes / (1024 * 1024))} MB upload limit.`,
        });
      }

      const maxDurationMs = limits.maxDurationSeconds * 1000;
      if (body.durationMs !== undefined && body.durationMs > maxDurationMs) {
        return reply.status(400).send({
          error: 'STT_DURATION_EXCEEDED',
          source: 'stt',
          maxDurationSeconds: limits.maxDurationSeconds,
          message: `Audio clip exceeds the ${limits.maxDurationSeconds}-second recording limit.`,
        });
      }
      const wavDurationSec = parseWavDurationSeconds(audioBuffer);
      if (wavDurationSec !== null && wavDurationSec > limits.maxDurationSeconds) {
        return reply.status(400).send({
          error: 'STT_DURATION_EXCEEDED',
          source: 'stt',
          maxDurationSeconds: limits.maxDurationSeconds,
          durationSeconds: Number(wavDurationSec.toFixed(1)),
          message: `Audio clip duration (${wavDurationSec.toFixed(1)}s) exceeds the ${limits.maxDurationSeconds}-second limit.`,
        });
      }

      const chain = resolveFreeSttChain();
      if (!chain.groqKey && !chain.sttApiUrl) {
        throw new AppError(
          'STT_UNCONFIGURED',
          503,
          'No free server-side speech-to-text provider is configured. Set GROQ_API_KEY (free tier, whisper-large-v3-turbo) or STT_API_URL (self-hosted Faster-Whisper via scripts/local-stt-server.py), or use Browser Web Speech API dictation.',
          {
            source: 'stt',
            paidProvidersDisabled: true,
            supportedLocales: ['en-IN', 'hi-IN'],
          },
        );
      }

      const effectiveLang = body.language ?? auth.profile.preferredLanguage;
      const timeoutMs = Number(process.env.STT_TIMEOUT_MS ?? 25000);

      let result: SttAttemptResult | null = null;
      let fallbackUsed = false;
      let primaryProvider: string | null = null;
      let primaryErrorCode: string | null = null;
      let fallbackNotice: string | null = null;

      // Priority 1: Groq Free API (whisper-large-v3-turbo)
      if (chain.groqKey) {
        primaryProvider = 'groq';
        const groqAttempt = await callOpenAiCompatibleStt({
          targetUrl: chain.groqUrl,
          providerLabel: 'groq',
          modelName: chain.groqModel,
          bearerKey: chain.groqKey,
          audioBuffer,
          baseMime,
          effectiveLang,
          timeoutMs,
        });

        if (groqAttempt.ok) {
          result = groqAttempt;
        } else {
          primaryErrorCode = groqAttempt.code;
          const canTrySelfHosted =
            Boolean(chain.sttApiUrl) &&
            (groqAttempt.code === 'STT_QUOTA_EXCEEDED' ||
              groqAttempt.code === 'STT_UNAVAILABLE' ||
              groqAttempt.code === 'STT_TIMEOUT' ||
              (groqAttempt.code === 'STT_PROVIDER_ERROR' && groqAttempt.statusCode >= 500));

          if (canTrySelfHosted) {
            const localAttempt = await callOpenAiCompatibleStt({
              targetUrl: chain.sttApiUrl,
              providerLabel: 'local-faster-whisper',
              modelName: chain.customModel,
              bearerKey: chain.customKey,
              audioBuffer,
              baseMime,
              effectiveLang,
              timeoutMs,
            });
            if (localAttempt.ok) {
              result = localAttempt;
              fallbackUsed = true;
              fallbackNotice =
                groqAttempt.code === 'STT_QUOTA_EXCEEDED'
                  ? 'Groq free STT quota reached — transcribed automatically via local Faster-Whisper fallback.'
                  : 'Groq STT unavailable — transcribed automatically via local Faster-Whisper fallback.';
            } else {
              if (groqAttempt.retryAfterSeconds) {
                void reply.header('retry-after', String(groqAttempt.retryAfterSeconds));
              }
              return reply.status(groqAttempt.statusCode).send({
                error: groqAttempt.code,
                source: 'stt',
                primaryProvider: 'groq',
                fallbackAttempted: true,
                fallbackError: localAttempt.code,
                retryAfterSeconds: groqAttempt.retryAfterSeconds,
                message: `${groqAttempt.message} Local Faster-Whisper fallback also failed (${localAttempt.code}).`,
              });
            }
          } else {
            if (groqAttempt.retryAfterSeconds) {
              void reply.header('retry-after', String(groqAttempt.retryAfterSeconds));
            }
            return reply.status(groqAttempt.statusCode).send({
              error: groqAttempt.code,
              source: 'stt',
              primaryProvider: 'groq',
              retryAfterSeconds: groqAttempt.retryAfterSeconds,
              message: groqAttempt.message,
            });
          }
        }
      } else if (chain.sttApiUrl) {
        // Priority 2: Self-hosted Faster-Whisper / optional IndicConformer
        primaryProvider = 'local-faster-whisper';
        const localAttempt = await callOpenAiCompatibleStt({
          targetUrl: chain.sttApiUrl,
          providerLabel: 'local-faster-whisper',
          modelName: chain.customModel,
          bearerKey: chain.customKey,
          audioBuffer,
          baseMime,
          effectiveLang,
          timeoutMs,
        });
        if (localAttempt.ok) {
          result = localAttempt;
        } else {
          return reply.status(localAttempt.statusCode).send({
            error: localAttempt.code,
            source: 'stt',
            primaryProvider: 'local-faster-whisper',
            message: localAttempt.message,
          });
        }
      }

      if (!result) {
        return reply.status(503).send({
          error: 'STT_UNAVAILABLE',
          source: 'stt',
          message: 'No free STT provider succeeded. Your cart and chat are safe.',
        });
      }

      const transcript = result.transcript;
      const constraints = extractNormalizedFoodConstraints(transcript);
      const approvalSafety = evaluateVoiceTranscriptApproval(transcript);

      return {
        transcript,
        detectedLanguage: constraints.detectedLanguage,
        voiceLocale: getVoiceRecognitionLocale(
          effectiveLang === 'auto' ? constraints.detectedLanguage : effectiveLang,
        ),
        constraints,
        approvalSafety,
        provider: result.provider,
        model: result.model,
        durationSeconds: result.durationSeconds ?? wavDurationSec ?? null,
        fallbackUsed,
        primaryProvider,
        primaryErrorCode,
        notice: fallbackNotice,
        source: 'stt',
      };
    },
  );
}
