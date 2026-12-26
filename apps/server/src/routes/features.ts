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

  // Bonus 1 & 2: Deterministic Voice Transcript & Hinglish Constraint Helper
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

  // Bonus 1: Optional Server-Side Speech-to-Text fallback (zero paid deps added).
  // Only executes when STT_API_URL (e.g. self-hosted Whisper) or STT_PROVIDER=groq + GROQ_API_KEY
  // is explicitly configured. Preserves Hindi/Devanagari verbatim without forced translation.
  app.post('/api/voice/transcribe', async (request, reply) => {
    const auth = await requireAuth(request);
    const body = z
      .object({
        audioBase64: z.string().min(16).max(6_500_000),
        mimeType: z
          .string()
          .trim()
          .regex(/^audio\/[a-z0-9.+-]+$/i)
          .default('audio/webm'),
        language: PreferredLanguageSchema.optional(),
      })
      .parse(request.body ?? {});

    const sttApiUrl = process.env.STT_API_URL?.trim();
    const sttProvider = (process.env.STT_PROVIDER ?? '').trim().toLowerCase();
    const groqKey = process.env.GROQ_API_KEY?.trim();

    let targetUrl: string | null = null;
    let bearerKey: string | null = process.env.STT_API_KEY?.trim() || null;
    let modelName = process.env.STT_MODEL?.trim() || 'whisper-1';

    if (sttApiUrl) {
      targetUrl = sttApiUrl;
    } else if (sttProvider === 'groq' && groqKey) {
      targetUrl = 'https://api.groq.com/openai/v1/audio/transcriptions';
      bearerKey = groqKey;
      modelName = process.env.STT_MODEL?.trim() || 'whisper-large-v3-turbo';
    }

    if (!targetUrl) {
      throw new AppError(
        'STT_UNCONFIGURED',
        503,
        'Server-side speech-to-text fallback is not configured on this server. Configure STT_API_URL (e.g. self-hosted Whisper) or STT_PROVIDER=groq with GROQ_API_KEY in .env, use Chrome/Edge for browser dictation, or edit your message manually.',
        {
          supportedLocales: ['en-IN', 'hi-IN'],
        },
      );
    }

    const audioBuffer = Buffer.from(body.audioBase64, 'base64');
    if (audioBuffer.length === 0 || audioBuffer.length > 5 * 1024 * 1024) {
      throw new AppError(
        'INVALID_AUDIO_SIZE',
        400,
        'Audio clip must be non-empty and under 5 MB.',
      );
    }

    const effectiveLang = body.language ?? auth.profile.preferredLanguage;
    const ext = body.mimeType.includes('ogg')
      ? 'ogg'
      : body.mimeType.includes('wav')
        ? 'wav'
        : body.mimeType.includes('mp4')
          ? 'mp4'
          : 'webm';

    const form = new FormData();
    form.append(
      'file',
      new Blob([audioBuffer], { type: body.mimeType }),
      `voice-clip.${ext}`,
    );
    form.append('model', modelName);
    if (effectiveLang === 'hindi') {
      form.append('language', 'hi');
    } else if (effectiveLang === 'english') {
      form.append('language', 'en');
    }
    // Never force translation: transcriptions endpoint preserves spoken Hindi/Hinglish verbatim

    const headers: Record<string, string> = {};
    if (bearerKey) {
      headers.Authorization = `Bearer ${bearerKey}`;
    }

    const timeoutMs = Number(process.env.STT_TIMEOUT_MS ?? 15000);
    const res = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      return reply.status(502).send({
        error: 'STT_PROVIDER_ERROR',
        message: 'Speech-to-text provider failed to transcribe audio. Please retry or type manually.',
      });
    }

    const json = (await res.json()) as { text?: string };
    const transcript = typeof json.text === 'string' ? json.text.trim() : '';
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
      provider: sttApiUrl ? 'custom' : 'groq',
    };
  });
}
