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

  // Bonus 1: Live availability check for backend Speech-to-Text fallback
  app.get('/api/voice/status', async () => {
    const sttApiUrl = process.env.STT_API_URL?.trim();
    const sttProvider = (process.env.STT_PROVIDER ?? '').trim().toLowerCase();
    const groqKey = process.env.GROQ_API_KEY?.trim();
    const geminiKey =
      process.env.GEMINI_API_KEY?.trim() ||
      process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();

    if (sttApiUrl) {
      try {
        const parsed = new URL(sttApiUrl);
        const healthUrl = `${parsed.origin}/health`;
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1200) });
        if (res.ok) {
          const data = (await res.json().catch(() => ({}))) as {
            provider?: string;
            model?: string;
          };
          return {
            serverSttAvailable: true,
            provider: data.provider ?? 'local-whisper',
            model: data.model ?? process.env.STT_MODEL ?? 'whisper',
            supportedLocales: ['en-IN', 'hi-IN'],
          };
        }
      } catch {
        // Endpoint configured but currently unreachable; report honestly as unavailable
      }
      return {
        serverSttAvailable: false,
        provider: 'configured-offline',
        model: null,
        supportedLocales: ['en-IN', 'hi-IN'],
      };
    }

    if (sttProvider === 'groq' && groqKey) {
      return {
        serverSttAvailable: true,
        provider: 'groq',
        model: process.env.STT_MODEL?.trim() || 'whisper-large-v3-turbo',
        supportedLocales: ['en-IN', 'hi-IN'],
      };
    }

    if (sttProvider === 'gemini' && geminiKey) {
      return {
        serverSttAvailable: true,
        provider: 'gemini',
        model:
          process.env.STT_GEMINI_MODEL?.trim() ||
          process.env.GEMINI_MODEL?.trim() ||
          'gemini-2.5-flash',
        supportedLocales: ['en-IN', 'hi-IN'],
      };
    }

    return {
      serverSttAvailable: false,
      provider: null,
      model: null,
      supportedLocales: ['en-IN', 'hi-IN'],
    };
  });

  // Bonus 1: Server-Side Speech-to-Text fallback (zero paid deps added).
  // Supports:
  //   1) STT_API_URL (e.g. local scripts/local-stt-server.py running faster-whisper offline)
  //   2) STT_PROVIDER=groq + GROQ_API_KEY
  //   3) STT_PROVIDER=gemini + GEMINI_API_KEY (native inline audio transcription)
  // Always preserves spoken Hindi/Devanagari & Hinglish verbatim without forced translation.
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

    const audioBuffer = Buffer.from(body.audioBase64, 'base64');
    if (audioBuffer.length === 0 || audioBuffer.length > 5 * 1024 * 1024) {
      throw new AppError(
        'INVALID_AUDIO_SIZE',
        400,
        'Audio clip must be non-empty and under 5 MB.',
      );
    }

    const sttApiUrl = process.env.STT_API_URL?.trim();
    const sttProvider = (process.env.STT_PROVIDER ?? '').trim().toLowerCase();
    const groqKey = process.env.GROQ_API_KEY?.trim();
    const geminiKey =
      process.env.GEMINI_API_KEY?.trim() ||
      process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();
    const effectiveLang = body.language ?? auth.profile.preferredLanguage;
    const timeoutMs = Number(process.env.STT_TIMEOUT_MS ?? 25000);

    // Optional native Gemini inline audio transcription (only when explicitly enabled via STT_PROVIDER=gemini)
    if (!sttApiUrl && sttProvider === 'gemini' && geminiKey) {
      const modelName =
        process.env.STT_GEMINI_MODEL?.trim() ||
        process.env.GEMINI_MODEL?.trim() ||
        'gemini-2.5-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;
      const instruction =
        effectiveLang === 'hindi'
          ? 'Transcribe this spoken audio verbatim in Hindi Devanagari script. Do NOT translate or answer the request. Output only the exact spoken words.'
          : effectiveLang === 'hinglish'
            ? 'Transcribe this spoken English/Hindi/Hinglish food order verbatim without translating or answering. Output only the exact spoken words.'
            : 'Transcribe this spoken audio verbatim without translating or answering. Output only the exact spoken words.';

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': geminiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: instruction },
                {
                  inlineData: {
                    mimeType: body.mimeType.split(';')[0] ?? 'audio/webm',
                    data: body.audioBase64,
                  },
                },
              ],
            },
          ],
          generationConfig: { temperature: 0 },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status === 429) {
        return reply.status(429).send({
          error: 'STT_QUOTA_EXCEEDED',
          message: 'Gemini speech-to-text quota reached. Use local Whisper STT (scripts/local-stt-server.py) or type manually.',
        });
      }
      if (!res.ok) {
        return reply.status(502).send({
          error: 'STT_PROVIDER_ERROR',
          message: 'Gemini speech-to-text failed. Please retry or type manually.',
        });
      }

      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const transcript =
        data.candidates?.[0]?.content?.parts
          ?.map((p) => p.text ?? '')
          .join(' ')
          .trim() ?? '';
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
        provider: 'gemini',
      };
    }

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
        'Server-side speech-to-text fallback is not configured on this server. Configure STT_API_URL (e.g. local scripts/local-stt-server.py) or STT_PROVIDER=groq/gemini in .env, use Chrome/Edge for browser dictation, or edit your message manually.',
        {
          supportedLocales: ['en-IN', 'hi-IN'],
        },
      );
    }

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
      new Blob([audioBuffer], { type: body.mimeType.split(';')[0] ?? body.mimeType }),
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

    let res: Response;
    try {
      res = await fetch(targetUrl, {
        method: 'POST',
        headers,
        body: form,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return reply.status(503).send({
        error: 'STT_UNAVAILABLE',
        message: 'Local or configured speech-to-text server could not be reached. Please start scripts/local-stt-server.py or type manually.',
      });
    }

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
