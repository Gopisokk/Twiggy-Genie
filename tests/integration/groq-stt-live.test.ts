import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../apps/server/src/app.js';

interface AudioFixture {
  id: string;
  file: string;
  language: 'hindi' | 'hinglish' | 'english';
  mimeType: string;
  groundTruthText: string;
  expectedTokens: string[];
  expectedConstraints: {
    vegOnly?: boolean;
    excludedAllergens?: string[];
    minSpiceLevel?: number;
    maxPriceInr?: number;
  };
}

const LIVE_ENABLED = process.env.RUN_LIVE_STT_TESTS === '1';
const HAS_GROQ_KEY =
  Boolean(process.env.GROQ_API_KEY?.trim()) &&
  !/^your_/i.test(process.env.GROQ_API_KEY?.trim() ?? '');

const FIXTURE_DIR = resolve(process.cwd(), 'tests/fixtures/audio');
const MANIFEST = JSON.parse(
  readFileSync(resolve(FIXTURE_DIR, 'manifest.json'), 'utf-8'),
) as { fixtures: AudioFixture[] };

async function checkGroqDnsReachable(): Promise<{ ok: boolean; reason?: string }> {
  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      method: 'HEAD',
      signal: AbortSignal.timeout(4000),
    });
    // Any HTTP response (even 401/405) proves DNS + TLS + network reached Groq
    return { ok: true, reason: `HTTP ${res.status}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as { cause?: { code?: string }; code?: string })?.cause?.code ??
      (err as { code?: string })?.code ?? '';
    return {
      ok: false,
      reason: `BLOCKED (network/DNS unreachable: ${code || msg})`,
    };
  }
}

describe.skipIf(!LIVE_ENABLED || !HAS_GROQ_KEY)(
  '[LIVE GROQ STT] Real whisper-large-v3-turbo Audio Verification',
  () => {
    let app: FastifyInstance;
    let bearerToken = '';
    let networkBlockedReason: string | null = null;
    const savedSttApiUrl = process.env.STT_API_URL;
    const savedDisableGroq = process.env.STT_DISABLE_GROQ;

    beforeAll(async () => {
      // Force live Groq primary without silently falling back to local Faster-Whisper
      delete process.env.STT_API_URL;
      process.env.STT_DISABLE_GROQ = 'false';

      const dns = await checkGroqDnsReachable();
      if (!dns.ok) {
        networkBlockedReason = dns.reason ?? 'BLOCKED (network unreachable)';
        console.warn(`[LIVE GROQ STT] ${networkBlockedReason}`);
        return;
      }

      app = await buildServer();
      const tokRes = await app.inject({
        method: 'POST',
        url: '/api/eval/token',
        payload: {
          diet: 'veg',
          allergens: ['peanut'],
          city: 'Bengaluru',
          budget: 500,
        },
      });
      expect(tokRes.statusCode).toBe(200);
      bearerToken = (tokRes.json() as { token: string }).token;
    });

    afterAll(async () => {
      if (savedSttApiUrl !== undefined) process.env.STT_API_URL = savedSttApiUrl;
      if (savedDisableGroq !== undefined) process.env.STT_DISABLE_GROQ = savedDisableGroq;
      if (app) await app.close();
    });

    for (const fixture of MANIFEST.fixtures) {
      it(`[LIVE GROQ STT] transcribes ${fixture.id} (${fixture.language}: ${fixture.file})`, async (ctx) => {
        if (networkBlockedReason) {
          console.warn(`[LIVE GROQ STT] ${fixture.id} ${networkBlockedReason}`);
          ctx.skip();
          return;
        }

        const audioBase64 = readFileSync(resolve(FIXTURE_DIR, fixture.file)).toString('base64');
        const t0 = Date.now();
        const res = await app.inject({
          method: 'POST',
          url: '/api/voice/transcribe',
          headers: { Authorization: `Bearer ${bearerToken}` },
          payload: {
            audioBase64,
            mimeType: fixture.mimeType,
            language: fixture.language,
          },
        });
        const latencyMs = Date.now() - t0;

        if (res.statusCode !== 200) {
          const body = res.json() as { error?: string; message?: string };
          throw new Error(
            `Live Groq STT failed for ${fixture.id} (HTTP ${res.statusCode}, error=${body.error}): ${body.message}`,
          );
        }

        const data = res.json() as {
          provider: string;
          model: string;
          transcript: string;
          fallbackUsed: boolean;
          constraints: {
            vegOnly: boolean | null;
            excludedAllergens: string[];
            minSpiceLevel: number | null;
            maxPriceInr: number | null;
          };
          approvalSafety: { isExplicitApproval: boolean };
        };

        console.log(
          `[LIVE GROQ STT] ${fixture.id} (${latencyMs}ms): provider=${data.provider} model=${data.model} transcript="${data.transcript}"`,
        );

        expect(data.provider).toBe('groq');
        expect(data.model).toBe(process.env.GROQ_STT_MODEL?.trim() || process.env.STT_MODEL?.trim() || 'whisper-large-v3-turbo');
        expect(data.fallbackUsed).toBe(false);
        expect(data.approvalSafety.isExplicitApproval).toBe(false);

        const lowerTranscript = data.transcript.toLowerCase();
        for (const tok of fixture.expectedTokens) {
          expect(lowerTranscript).toContain(tok.toLowerCase());
        }

        if (fixture.expectedConstraints.vegOnly !== undefined) {
          expect(data.constraints.vegOnly).toBe(fixture.expectedConstraints.vegOnly);
        }
        if (fixture.expectedConstraints.minSpiceLevel !== undefined) {
          expect(data.constraints.minSpiceLevel).toBe(fixture.expectedConstraints.minSpiceLevel);
        }
        if (fixture.expectedConstraints.maxPriceInr !== undefined) {
          expect(data.constraints.maxPriceInr).toBe(fixture.expectedConstraints.maxPriceInr);
        }
        if (fixture.expectedConstraints.excludedAllergens) {
          expect(data.constraints.excludedAllergens).toEqual(
            expect.arrayContaining(fixture.expectedConstraints.excludedAllergens),
          );
        }

        // Never leak runtime credentials in response
        const groqKey = process.env.GROQ_API_KEY?.trim();
        if (groqKey) {
          expect(res.body).not.toContain(groqKey);
        }
      });
    }
  },
);
