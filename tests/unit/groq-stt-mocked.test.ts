import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from '../../apps/server/src/app.js';

vi.mock('../../apps/server/src/middleware/auth.js', () => ({
  requireAuth: vi.fn(async () => ({
    userId: 'user_mock_stt_test',
    email: 'stt-mock@twiggy.test',
    isEvalUser: true,
    sessionId: 'sess_mock_stt_test',
    profile: {
      userId: 'user_mock_stt_test',
      name: 'STT Mock User',
      address: null,
      city: 'Bengaluru',
      latitude: 12.9716,
      longitude: 77.5946,
      coordinateSource: 'CITY_CENTRE_FALLBACK',
      diet: 'veg',
      allergens: [],
      defaultBudget: 500,
      preferredLanguage: 'auto',
      memoryOptOut: false,
      enableContextualRecommendations: true,
      enableWeatherRecommendations: true,
    },
  })),
}));

const FIXTURE_DIR = resolve(process.cwd(), 'tests/fixtures/audio');
const FAKE_GROQ_SECRET = 'gsk_MockSecretGroqKeyForRedactionTest987654321';

describe('[MOCKED] Groq Whisper STT Integration Tests', () => {
  const savedEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.GROQ_API_KEY = FAKE_GROQ_SECRET;
    process.env.STT_DISABLE_GROQ = 'false';
    process.env.STT_MODEL = 'whisper-large-v3-turbo';
    delete process.env.STT_API_URL;
    process.env.LLM_QUOTA_STORE = 'file';
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('[MOCKED] sends Hindi, Hinglish, and English fixtures with correct Groq parameters and never leaks key', async () => {
    const capturedCalls: Array<{
      url: string;
      authHeader: string | null;
      model: string | null;
      language: string | null;
    }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData;
      const headers = new Headers(init?.headers);
      const lang = form.get('language');
      capturedCalls.push({
        url: String(input),
        authHeader: headers.get('authorization'),
        model: form.get('model') ? String(form.get('model')) : null,
        language: lang ? String(lang) : null,
      });

      const transcript =
        lang === 'hi'
          ? 'मुझे बिना मूंगफली का तीखा शाकाहारी खाना चाहिए।'
          : lang === 'en'
            ? 'Order something spicy under 300 rupees without peanuts.'
            : 'यार, मुझे spicy vegetarian food चाहिए 300 के अंदर.';

      return new Response(JSON.stringify({ text: transcript }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const app = await buildServer();
    try {
      const cases = [
        {
          file: 'hi-spicy-veg-no-peanut.mp3',
          language: 'hindi',
          expectedLangParam: 'hi',
          expectedAllergens: ['peanut'],
        },
        {
          file: 'hl-spicy-veg-300.mp3',
          language: 'hinglish',
          expectedLangParam: null, // omitted for code-switching
          expectedAllergens: [],
        },
        {
          file: 'en-spicy-no-peanut-300.mp3',
          language: 'english',
          expectedLangParam: 'en',
          expectedAllergens: ['peanut'],
        },
      ];

      for (const c of cases) {
        const audioBase64 = readFileSync(resolve(FIXTURE_DIR, c.file)).toString('base64');
        const res = await app.inject({
          method: 'POST',
          url: '/api/voice/transcribe',
          payload: {
            audioBase64,
            mimeType: 'audio/mpeg',
            language: c.language,
          },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.provider).toBe('groq');
        expect(body.model).toBe('whisper-large-v3-turbo');
        expect(body.approvalSafety.isExplicitApproval).toBe(false);
        expect(body.constraints.excludedAllergens).toEqual(c.expectedAllergens);
        expect(JSON.stringify(body)).not.toContain(FAKE_GROQ_SECRET);
      }

      expect(capturedCalls).toHaveLength(3);
      expect(capturedCalls.map((c) => c.language)).toEqual(['hi', null, 'en']);
      expect(capturedCalls.every((c) => c.model === 'whisper-large-v3-turbo')).toBe(true);
      expect(capturedCalls.every((c) => c.url.includes('api.groq.com'))).toBe(true);
      expect(capturedCalls.every((c) => c.authHeader === `Bearer ${FAKE_GROQ_SECRET}`)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('[MOCKED] redacts credentials and separates Groq 401/429/500 STT failures from LLM quota errors', async () => {
    const app = await buildServer();
    try {
      const sampleBase64 = readFileSync(
        resolve(FIXTURE_DIR, 'en-spicy-no-peanut-300.mp3'),
      ).toString('base64');

      // 401 auth error containing secret in body
      globalThis.fetch = vi.fn(
        async () =>
          new Response(`Invalid API key ${FAKE_GROQ_SECRET}`, {
            status: 401,
          }),
      ) as typeof fetch;

      const r401 = await app.inject({
        method: 'POST',
        url: '/api/voice/transcribe',
        payload: { audioBase64: sampleBase64, mimeType: 'audio/mpeg', language: 'english' },
      });
      expect(r401.statusCode).toBe(502);
      expect(r401.json().source).toBe('stt');
      expect(r401.body).not.toContain(FAKE_GROQ_SECRET);
      expect(r401.json().message).toContain('authentication failed');

      // 429 rate limit
      globalThis.fetch = vi.fn(
        async () =>
          new Response(`rate limited key=${FAKE_GROQ_SECRET}`, {
            status: 429,
            headers: { 'retry-after': '17' },
          }),
      ) as typeof fetch;

      const r429 = await app.inject({
        method: 'POST',
        url: '/api/voice/transcribe',
        payload: { audioBase64: sampleBase64, mimeType: 'audio/mpeg', language: 'english' },
      });
      expect(r429.statusCode).toBe(429);
      expect(r429.json().error).toBe('STT_QUOTA_EXCEEDED');
      expect(r429.json().source).toBe('stt');
      expect(r429.json().retryAfterSeconds).toBe(17);
      expect(r429.body).not.toContain(FAKE_GROQ_SECRET);

      // 500 server error must NOT echo raw body/secret
      globalThis.fetch = vi.fn(
        async () =>
          new Response(`upstream crash Bearer ${FAKE_GROQ_SECRET}`, {
            status: 500,
          }),
      ) as typeof fetch;

      const r500 = await app.inject({
        method: 'POST',
        url: '/api/voice/transcribe',
        payload: { audioBase64: sampleBase64, mimeType: 'audio/mpeg', language: 'english' },
      });
      expect(r500.statusCode).toBe(502);
      expect(r500.json().error).toBe('STT_UNAVAILABLE');
      expect(r500.body).not.toContain(FAKE_GROQ_SECRET);

      // Empty audio rejected cleanly
      const rEmpty = await app.inject({
        method: 'POST',
        url: '/api/voice/transcribe',
        payload: { audioBase64: Buffer.from('tiny').toString('base64'), mimeType: 'audio/mpeg' },
      });
      expect(rEmpty.statusCode).toBe(400);
      expect(rEmpty.json().error).toBe('STT_EMPTY_AUDIO');
    } finally {
      await app.close();
    }
  });
});
