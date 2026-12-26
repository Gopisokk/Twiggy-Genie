import {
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
      constraints,
      approvalSafety,
    };
  });
}
