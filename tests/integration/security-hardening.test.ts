import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../../apps/server/src/app.js';
import { createEvalUserToken, createGroupOrder, authenticateBearerToken } from '../../packages/commerce/src/index.js';
import { prisma } from '../../packages/database/src/index.js';

describe('MCP Origin/Host Validation, SSE CORS Allowlist, Rate Limits & STT Fallback', () => {
  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let savedNodeEnv: string | undefined;

  beforeAll(async () => {
    savedNodeEnv = process.env.NODE_ENV;
    process.env.CORS_ORIGIN = 'https://trusted.twiggy.example';
    process.env.ALLOWED_HOSTS = '127.0.0.1,localhost';
    process.env.MCP_INIT_RATE_LIMIT = '3';
    process.env.EVAL_TOKEN_RATE_LIMIT = '20';

    const app = await buildServer();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => app.close();
  });

  afterAll(async () => {
    if (savedNodeEnv !== undefined) process.env.NODE_ENV = savedNodeEnv;
    await closeServer?.();
    await prisma.$disconnect();
  });

  it('rejects malicious/malformed Origins and spoofed Host headers on /mcp without logging tokens', async () => {
    const { token } = await createEvalUserToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
    });

    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'sec-test', version: '1.0.0' },
      },
    });

    // Malicious Origin -> 403
    const evilOrigin = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        Origin: 'https://evil.attacker.example',
      },
      body: initBody,
    });
    expect(evilOrigin.status).toBe(403);

    // Malformed Origin -> 400
    const badOrigin = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        Origin: 'not-a-valid-url',
      },
      body: initBody,
    });
    expect(badOrigin.status).toBe(400);

    // Spoofed Host header via node:http -> 403 (fetch forbids setting Host manually)
    const { request: httpReq } = await import('node:http');
    const port = Number(new URL(baseUrl).port);
    const spoofHostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpReq(
        {
          hostname: '127.0.0.1',
          port,
          path: '/mcp',
          method: 'POST',
          headers: {
            Host: 'dns-rebind.evil.example',
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.write(initBody);
      req.end();
    });
    expect(spoofHostStatus).toBe(403);

    // Missing Origin (non-browser MCP client) + valid Host -> 200
    const noOrigin = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
      },
      body: initBody,
    });
    expect(noOrigin.status).toBe(200);
    const sid = noOrigin.headers.get('mcp-session-id');
    expect(sid).toBeTruthy();

    // Allowed Origin -> 200
    const allowedOrigin = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        Origin: 'https://trusted.twiggy.example',
      },
      body: initBody,
    });
    expect(allowedOrigin.status).toBe(200);

    // Unknown session -> 404
    const unknownSess = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
        'Mcp-Session-Id': '00000000-0000-0000-0000-000000000000',
      },
    });
    expect(unknownSess.status).toBe(404);

    // Audit log must never contain raw bearer token
    const auditHits = await prisma.auditEvent.findMany({
      where: { action: { in: ['MCP_ORIGIN_REJECTED', 'MCP_HOST_REJECTED'] } },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    expect(auditHits.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(auditHits)).not.toContain(token);
  });

  it('enforces SSE CORS allowlist (no wildcard / reflection) across /api/orders/stream, /api/chat, and /api/group-orders/:id/stream', async () => {
    const { token } = await createEvalUserToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);
    const { group } = await createGroupOrder(auth, {
      title: 'CORS Test Group',
      ttlMinutes: 60,
      maxParticipants: 5,
    });

    const evilOrders = await fetch(`${baseUrl}/api/orders/stream`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'https://evil.example',
      },
    });
    expect(evilOrders.status).toBe(403);

    const evilChat = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(evilChat.status).toBe(403);

    const evilGroup = await fetch(`${baseUrl}/api/group-orders/${group.id}/stream`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'https://evil.example',
      },
    });
    expect(evilGroup.status).toBe(403);

    // Legitimate configured Origin returns exact ACAO + Vary: Origin (never *)
    const ac = new AbortController();
    const okOrders = await fetch(`${baseUrl}/api/orders/stream`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'https://trusted.twiggy.example',
      },
      signal: ac.signal,
    });
    expect(okOrders.status).toBe(200);
    expect(okOrders.headers.get('access-control-allow-origin')).toBe(
      'https://trusted.twiggy.example',
    );
    expect(okOrders.headers.get('access-control-allow-origin')).not.toBe('*');
    expect(okOrders.headers.get('vary')).toContain('Origin');
    ac.abort();
  });

  it('enforces MCP init rate limit and honest 503 STT_UNCONFIGURED on /api/voice/transcribe', async () => {
    const { token } = await createEvalUserToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
    });

    // Authenticated /api/llm/status returns redacted diagnostics with zero keys/account IDs
    const llmStatusRes = await fetch(`${baseUrl}/api/llm/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(llmStatusRes.status).toBe(200);
    const llmStatusJson = (await llmStatusRes.json()) as {
      paidFallbackAllowed: boolean;
      providers: Array<{ providerId: string }>;
    };
    expect(llmStatusJson.paidFallbackAllowed).toBe(false);
    expect(llmStatusJson.providers.map((p) => p.providerId).sort()).toEqual([
      'cloudflare',
      'gemini',
      'groq',
      'openrouter',
      'sambanova',
    ]);
    const serializedStatus = JSON.stringify(llmStatusJson);
    if (process.env.GEMINI_API_KEY) {
      expect(serializedStatus).not.toContain(process.env.GEMINI_API_KEY);
    }

    // Reject arbitrary userId on /api/eval/token
    const hijackEval = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: 'admin',
        diet: 'veg',
        allergens: [],
        city: 'Bengaluru',
      }),
    });
    expect(hijackEval.status).toBe(400);

    // Trigger MCP init rate limit (configured max 3/min)
    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'rl-test', version: '1.0.0' },
      },
    });
    let hit429 = false;
    for (let i = 0; i < 5; i += 1) {
      const r = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`,
        },
        body: initBody,
      });
      if (r.status === 429) hit429 = true;
    }
    expect(hit429).toBe(true);

    // Unconfigured server-side STT returns honest false on /api/voice/status & 503 STT_UNCONFIGURED on transcribe
    delete process.env.STT_API_URL;
    delete process.env.GROQ_API_KEY;
    delete process.env.GROQ_STT_API_URL;
    delete process.env.STT_RATE_LIMIT;
    const statusUnconfigured = await fetch(`${baseUrl}/api/voice/status`);
    expect(statusUnconfigured.status).toBe(200);
    expect((await statusUnconfigured.json()) as { serverSttAvailable: boolean }).toMatchObject({
      serverSttAvailable: false,
      provider: null,
      paidProvidersDisabled: true,
    });

    const sttRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        audioBase64: Buffer.alloc(300, 1).toString('base64'),
        mimeType: 'audio/webm',
        language: 'hindi',
      }),
    });
    expect(sttRes.status).toBe(503);
    const sttJson = (await sttRes.json()) as { error?: string };
    expect(sttJson.error).toBe('STT_UNCONFIGURED');

    // Empty audio -> 400 STT_EMPTY_AUDIO
    const emptyRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        audioBase64: Buffer.from('tiny').toString('base64'),
        mimeType: 'audio/webm',
        language: 'english',
      }),
    });
    expect(emptyRes.status).toBe(400);
    expect(((await emptyRes.json()) as { error?: string }).error).toBe('STT_EMPTY_AUDIO');

    // Spoofed WAV claiming 65s real header duration despite client durationMs=1000 -> 400 STT_DURATION_EXCEEDED
    const longWavHeader = Buffer.alloc(244, 0);
    longWavHeader.write('RIFF', 0, 'ascii');
    longWavHeader.writeUInt32LE(236, 4);
    longWavHeader.write('WAVE', 8, 'ascii');
    longWavHeader.write('fmt ', 12, 'ascii');
    longWavHeader.writeUInt32LE(16, 16);
    longWavHeader.writeUInt16LE(1, 20); // PCM
    longWavHeader.writeUInt16LE(1, 22); // mono
    longWavHeader.writeUInt32LE(16000, 24); // sampleRate
    longWavHeader.writeUInt32LE(32000, 28); // byteRate = 32KB/s
    longWavHeader.writeUInt16LE(2, 32); // blockAlign
    longWavHeader.writeUInt16LE(16, 34); // bitsPerSample
    longWavHeader.write('data', 36, 'ascii');
    longWavHeader.writeUInt32LE(32000 * 65, 40); // 65 seconds
    const durRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        audioBase64: longWavHeader.toString('base64'),
        mimeType: 'audio/wav',
        language: 'english',
        durationMs: 1000,
      }),
    });
    expect(durRes.status).toBe(400);
    expect(((await durRes.json()) as { error?: string }).error).toBe('STT_DURATION_EXCEEDED');

    // Configured but unreachable STT endpoint reports offline honestly and returns 503 STT_UNAVAILABLE
    process.env.STT_API_URL = 'http://127.0.0.1:1/audio/transcriptions';
    try {
      const statusOffline = await fetch(`${baseUrl}/api/voice/status`);
      expect(statusOffline.status).toBe(200);
      expect((await statusOffline.json()) as { serverSttAvailable: boolean; provider: string }).toMatchObject({
        serverSttAvailable: false,
        provider: 'configured-offline',
      });
      const deadRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          audioBase64: Buffer.alloc(300, 2).toString('base64'),
          mimeType: 'audio/webm',
          language: 'english',
        }),
      });
      expect(deadRes.status).toBe(503);
      expect(((await deadRes.json()) as { error?: string }).error).toBe('STT_UNAVAILABLE');
    } finally {
      delete process.env.STT_API_URL;
    }

    // Configured STT server + Groq Free primary priority chain test
    const { createServer } = await import('node:http');
    let nextTranscript = 'मुझे बिना मूंगफली का तीखा पनीर खाना चाहिए';
    let lastLanguageField = '';
    let groqStatus = 200;
    const sttMock = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            provider: 'local-faster-whisper',
            model: 'small',
          }),
        );
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8');
        const langMatch = /name="language"\r\n\r\n([a-z]+)/i.exec(bodyStr);
        lastLanguageField = langMatch?.[1] ?? '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: nextTranscript }));
      });
    });
    const groqMock = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (groqStatus === 429) {
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '17' });
          res.end(JSON.stringify({ error: { message: 'rate limit' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'groq primary ok spicy veg under 300' }));
      });
    });
    await new Promise<void>((resolve) => sttMock.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => groqMock.listen(0, '127.0.0.1', resolve));
    const sttAddr = sttMock.address() as { port: number };
    const groqAddr = groqMock.address() as { port: number };
    process.env.STT_API_URL = `http://127.0.0.1:${sttAddr.port}/audio/transcriptions`;
    try {
      const statusOk = await fetch(`${baseUrl}/api/voice/status`);
      expect(statusOk.status).toBe(200);
      expect(await statusOk.json()).toMatchObject({
        serverSttAvailable: true,
        provider: 'local-faster-whisper',
        model: 'small',
      });

      const hindiRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          audioBase64: Buffer.alloc(300, 3).toString('base64'),
          mimeType: 'audio/webm',
          language: 'hindi',
        }),
      });
      expect(hindiRes.status).toBe(200);
      const hindiJson = (await hindiRes.json()) as {
        transcript: string;
        detectedLanguage: string;
        voiceLocale: string;
        approvalSafety: { isExplicitApproval: boolean };
      };
      expect(lastLanguageField).toBe('hi');
      expect(hindiJson.transcript).toBe('मुझे बिना मूंगफली का तीखा पनीर खाना चाहिए');
      expect(hindiJson.detectedLanguage).toBe('hindi');
      expect(hindiJson.voiceLocale).toBe('hi-IN');
      expect(hindiJson.approvalSafety.isExplicitApproval).toBe(false);

      // Hinglish utterance preserves constraints & refuses ambiguous spoken approval
      nextTranscript = 'shayad haan order kar do 300 ke andar';
      const hinglishRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          audioBase64: Buffer.alloc(300, 4).toString('base64'),
          mimeType: 'audio/webm',
          language: 'hinglish',
        }),
      });
      const hinglishJson = (await hinglishRes.json()) as {
        detectedLanguage: string;
        voiceLocale: string;
        constraints: { maxPriceInr: number | null };
        approvalSafety: { isExplicitApproval: boolean };
      };
      expect(hinglishJson.detectedLanguage).toBe('hinglish');
      expect(hinglishJson.voiceLocale).toBe('hi-IN');
      expect(hinglishJson.constraints.maxPriceInr).toBe(300);
      expect(hinglishJson.approvalSafety.isExplicitApproval).toBe(false);

      // English utterance maps to en-IN
      nextTranscript = 'spicy vegetarian food under 300 rupees';
      const enRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          audioBase64: Buffer.alloc(300, 5).toString('base64'),
          mimeType: 'audio/webm',
          language: 'english',
        }),
      });
      const enJson = (await enRes.json()) as {
        detectedLanguage: string;
        voiceLocale: string;
      };
      expect(lastLanguageField).toBe('en');
      expect(enJson.detectedLanguage).toBe('english');
      expect(enJson.voiceLocale).toBe('en-IN');

      // Priority 1 Groq Free API + automatic fallback on 429 to Faster-Whisper
      process.env.GROQ_API_KEY = 'gsk_test_only_never_real';
      process.env.GROQ_STT_API_URL = `http://127.0.0.1:${groqAddr.port}/audio/transcriptions`;
      const groqStatusView = await (await fetch(`${baseUrl}/api/voice/status`)).json();
      expect(groqStatusView).toMatchObject({
        serverSttAvailable: true,
        primaryProvider: 'groq',
        model: 'whisper-large-v3-turbo',
        fallbackAvailable: true,
        fallbackProvider: 'local-faster-whisper',
      });

      const groqPrimaryRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          audioBase64: Buffer.alloc(300, 6).toString('base64'),
          mimeType: 'audio/webm',
          language: 'english',
        }),
      });
      expect(groqPrimaryRes.status).toBe(200);
      expect(await groqPrimaryRes.json()).toMatchObject({
        provider: 'groq',
        fallbackUsed: false,
      });

      // Groq 429 with local fallback active -> succeeds transparently via local-faster-whisper
      groqStatus = 429;
      const fallbackRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          audioBase64: Buffer.alloc(300, 7).toString('base64'),
          mimeType: 'audio/webm',
          language: 'english',
        }),
      });
      expect(fallbackRes.status).toBe(200);
      expect(await fallbackRes.json()).toMatchObject({
        provider: 'local-faster-whisper',
        fallbackUsed: true,
        primaryProvider: 'groq',
        primaryErrorCode: 'STT_QUOTA_EXCEEDED',
      });

      // Groq 429 WITHOUT local fallback -> distinct 429 STT_QUOTA_EXCEEDED (never LLM quota!)
      delete process.env.STT_API_URL;
      const quotaOnlyRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          audioBase64: Buffer.alloc(300, 8).toString('base64'),
          mimeType: 'audio/webm',
          language: 'english',
        }),
      });
      expect(quotaOnlyRes.status).toBe(429);
      expect(quotaOnlyRes.headers.get('retry-after')).toBe('17');
      expect(await quotaOnlyRes.json()).toMatchObject({
        error: 'STT_QUOTA_EXCEEDED',
        source: 'stt',
        primaryProvider: 'groq',
      });

      // Per-user STT rate limit strictly keyed by authenticated userId
      process.env.STT_RATE_LIMIT = '1';
      const { token: userBToken } = await createEvalUserToken({
        diet: 'veg',
        allergens: [],
        city: 'Bengaluru',
      });
      const rlBlocked = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          audioBase64: Buffer.alloc(300, 9).toString('base64'),
          mimeType: 'audio/webm',
        }),
      });
      expect(rlBlocked.status).toBe(429);
      expect(await rlBlocked.json()).toMatchObject({
        error: 'STT_RATE_LIMITED',
        source: 'stt',
      });

      // Separate user B is unaffected by user A's STT bucket (reaches Groq 429, not 429 STT_RATE_LIMITED)
      const userBRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userBToken}`,
        },
        body: JSON.stringify({
          audioBase64: Buffer.alloc(300, 9).toString('base64'),
          mimeType: 'audio/webm',
        }),
      });
      expect(await userBRes.json()).toMatchObject({
        error: 'STT_QUOTA_EXCEEDED',
      });
    } finally {
      delete process.env.STT_API_URL;
      delete process.env.GROQ_API_KEY;
      delete process.env.GROQ_STT_API_URL;
      delete process.env.STT_RATE_LIMIT;
      await new Promise<void>((resolve) => sttMock.close(() => resolve()));
      await new Promise<void>((resolve) => groqMock.close(() => resolve()));
    }
  });
});
