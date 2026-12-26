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
    delete process.env.STT_PROVIDER;
    const statusUnconfigured = await fetch(`${baseUrl}/api/voice/status`);
    expect(statusUnconfigured.status).toBe(200);
    expect((await statusUnconfigured.json()) as { serverSttAvailable: boolean }).toMatchObject({
      serverSttAvailable: false,
      provider: null,
    });

    const sttRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        audioBase64: Buffer.from('fake-webm-audio-bytes-for-unconfigured-check').toString('base64'),
        mimeType: 'audio/webm',
        language: 'hindi',
      }),
    });
    expect(sttRes.status).toBe(503);
    const sttJson = (await sttRes.json()) as { error?: string };
    expect(sttJson.error).toBe('STT_UNCONFIGURED');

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
          audioBase64: Buffer.from('mock-audio-bytes-dead-port-check').toString('base64'),
          mimeType: 'audio/webm',
          language: 'english',
        }),
      });
      expect(deadRes.status).toBe(503);
      expect(((await deadRes.json()) as { error?: string }).error).toBe('STT_UNAVAILABLE');
    } finally {
      delete process.env.STT_API_URL;
    }

    // Configured STT server: verifies /api/voice/status health, Hindi Devanagari preservation, Hinglish, English & voice safety gate
    const { createServer } = await import('node:http');
    let nextTranscript = 'मुझे बिना मूंगफली का तीखा पनीर खाना चाहिए';
    let lastLanguageField = '';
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
    await new Promise<void>((resolve) => sttMock.listen(0, '127.0.0.1', resolve));
    const sttAddr = sttMock.address() as { port: number };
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
          audioBase64: Buffer.from('mock-hindi-audio-bytes-012345').toString('base64'),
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
          audioBase64: Buffer.from('mock-hinglish-audio-bytes-012345').toString('base64'),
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
          audioBase64: Buffer.from('mock-en-audio-bytes-012345').toString('base64'),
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
    } finally {
      delete process.env.STT_API_URL;
      await new Promise<void>((resolve) => sttMock.close(() => resolve()));
    }
  });
});
