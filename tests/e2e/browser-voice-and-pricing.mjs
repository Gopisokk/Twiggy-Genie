/**
 * Real headless Chrome / Edge CDP verification for PR #7 tester findings:
 *   - Finding 1: Discard vs Stop & Transcribe; abort pending /api/voice/transcribe; no upload on unmount
 *   - Finding 3: /cart and /chat display subtotal, delivery fee, GST, totalPayable and use totalPayable in buttons + high-value warnings
 *   - Finding 6: Synchronous lock prevents concurrent getUserMedia / MediaRecorder starts on double-click
 *   - Finding 7: MediaRecorder picks supported MIME type (e.g. audio/mp4) or omits mimeType for browser default
 *
 * Requires running frontend on WEB_URL (default http://localhost:3000) and backend on API_URL (default http://localhost:4000).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WEB_URL = process.env.WEB_URL ?? 'http://localhost:3000';
const API_URL = process.env.API_URL ?? 'http://localhost:4000';

function findBrowserBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? null;
}

async function waitForJson(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class CdpSession {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page JS exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  close() {
    this.ws.close();
  }
}

async function waitForPage(cdp, predicateExpr, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await cdp.eval(`Boolean(${predicateExpr})`);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  const snippet = await cdp.eval('document.body.innerText.slice(0, 600)');
  throw new Error(`Timed out waiting for: ${predicateExpr}\nPage text:\n${snippet}`);
}

const VOICE_MOCK_INIT_SCRIPT = (mode) => `
(() => {
  window.__voiceTest = {
    getUserMediaCalls: 0,
    trackStops: 0,
    recorderCtorCalls: [],
    recorderStops: 0,
    transcribeCalls: 0,
    transcribeAborted: 0,
    holdTranscribe: false,
    holdGetUserMedia: false,
    releaseGetUserMedia: null,
    releaseTranscribe: null,
  };

  const makeStream = () => ({
    getTracks: () => [{
      readyState: 'live',
      stop() {
        this.readyState = 'ended';
        window.__voiceTest.trackStops += 1;
        sessionStorage.setItem('__vt_track_stops', String(Number(sessionStorage.getItem('__vt_track_stops') || '0') + 1));
      },
    }],
  });

  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: () => {
        window.__voiceTest.getUserMediaCalls += 1;
        if (window.__voiceTest.holdGetUserMedia) {
          return new Promise((resolve) => {
            window.__voiceTest.releaseGetUserMedia = () => resolve(makeStream());
          });
        }
        return Promise.resolve(makeStream());
      },
    },
  });

  class FakeMediaRecorder {
    static isTypeSupported(mime) {
      if (${JSON.stringify(mode)} === 'mp4-only') return mime === 'audio/mp4';
      if (${JSON.stringify(mode)} === 'none') return false;
      return mime === 'audio/webm;codecs=opus';
    }
    constructor(stream, opts) {
      window.__voiceTest.recorderCtorCalls.push(opts === undefined ? { omitted: true } : { mimeType: opts.mimeType });
      this.stream = stream;
      this.mimeType = opts && opts.mimeType ? opts.mimeType : 'audio/mp4';
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onstop = null;
    }
    start() {
      this.state = 'recording';
    }
    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      window.__voiceTest.recorderStops += 1;
      const bytes = new Uint8Array(600);
      bytes.fill(42);
      const data = new Blob([bytes], { type: this.mimeType });
      queueMicrotask(() => {
        if (typeof this.ondataavailable === 'function') this.ondataavailable({ data });
        if (typeof this.onstop === 'function') this.onstop();
      });
    }
  }
  window.MediaRecorder = FakeMediaRecorder;

  const origFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.endsWith('/api/voice/status')) {
      return new Response(JSON.stringify({
        serverSttAvailable: true,
        provider: 'groq',
        model: 'whisper-large-v3-turbo',
        maxFileSizeBytes: 5242880,
        maxDurationSeconds: 60,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/api/voice/transcribe')) {
      window.__voiceTest.transcribeCalls += 1;
      sessionStorage.setItem('__vt_transcribe_calls', String(Number(sessionStorage.getItem('__vt_transcribe_calls') || '0') + 1));
      const sig = init && init.signal;
      if (sig) {
        sig.addEventListener('abort', () => {
          window.__voiceTest.transcribeAborted += 1;
        });
      }
      if (window.__voiceTest.holdTranscribe) {
        return new Promise((resolve, reject) => {
          if (sig) {
            if (sig.aborted) {
              reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            sig.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          }
          window.__voiceTest.releaseTranscribe = () => resolve(new Response(JSON.stringify({
            transcript: 'late transcript should never appear',
            provider: 'groq',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        });
      }
      return new Response(JSON.stringify({
        transcript: 'paneer dosa',
        provider: 'groq',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return origFetch(input, init);
  };
})();
`;

async function main() {
  const browserPath = findBrowserBinary();
  if (!browserPath) {
    console.error('No Chrome/Edge binary found.');
    process.exit(1);
  }
  const userDataDir = mkdtempSync(join(tmpdir(), 'twiggy-cdp-'));
  const debugPort = 9333 + Math.floor(Math.random() * 400);
  const proc = spawn(
    browserPath,
    [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let cdp;
  try {
    await waitForJson(`http://127.0.0.1:${debugPort}/json/version`);
    const targetRes = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, {
      method: 'PUT',
    });
    const target = await targetRes.json();
    cdp = new CdpSession(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    // Create a real eval user + token on the live backend
    const tokRes = await fetch(`${API_URL}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        diet: 'veg',
        allergens: [],
        city: 'Bengaluru',
        budget: 10000,
      }),
    });
    assert.equal(tokRes.status, 200, 'eval/token failed');
    const { token } = await tokRes.json();

    // Helper to load /chat with a specific MediaRecorder MIME mock mode and pre-seeded auth token
    const loadChatWithMode = async (mode) => {
      if (loadChatWithMode.prevScript) {
        await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {
          identifier: loadChatWithMode.prevScript,
        });
      }
      const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          if (location.origin === ${JSON.stringify(WEB_URL)}) {
            localStorage.setItem('twiggy_genie_token', ${JSON.stringify(token)});
          }
          ${VOICE_MOCK_INIT_SCRIPT(mode)}
        `,
      });
      loadChatWithMode.prevScript = identifier;
      await cdp.send('Page.navigate', { url: `${WEB_URL}/chat` });
      await waitForPage(
        cdp,
        'location.pathname === "/chat" && document.querySelector("button[title*=\\"Voice ordering\\"]") !== null',
      );
      await new Promise((r) => setTimeout(r, 300));
    };

    // TEST 1 & 6: Finding 6 (sync lock on double-click) + Finding 1a (Discard prevents upload)
    await loadChatWithMode('default');

    // TTS ("Read replies aloud") defaults ON and persists mute/unmute across reloads
    const initialTtsLabel = await cdp.eval(`(() => {
      const btn = document.querySelector('button[aria-label="Mute replies"], button[aria-label="Read replies aloud"]');
      return btn ? btn.getAttribute('aria-label') : null;
    })()`);
    assert.equal(initialTtsLabel, 'Mute replies', `Expected TTS to default ON (aria-label="Mute replies"), got ${initialTtsLabel}`);
    await cdp.eval(`document.querySelector('button[aria-label="Mute replies"]').click();`);
    await waitForPage(cdp, `document.querySelector('button[aria-label="Read replies aloud"]') !== null`);
    await cdp.send('Page.reload');
    await waitForPage(cdp, `location.pathname === "/chat" && document.querySelector('button[aria-label="Read replies aloud"]') !== null`);
    const persistedMuted = await cdp.eval(`localStorage.getItem('twiggy_genie_tts_enabled')`);
    assert.equal(persistedMuted, 'false', `Expected muted preference persisted as "false", got ${persistedMuted}`);
    await cdp.eval(`document.querySelector('button[aria-label="Read replies aloud"]').click();`);
    await waitForPage(cdp, `document.querySelector('button[aria-label="Mute replies"]') !== null`);
    await cdp.send('Page.reload');
    await waitForPage(cdp, `location.pathname === "/chat" && document.querySelector('button[aria-label="Mute replies"]') !== null`);
    const persistedOn = await cdp.eval(`localStorage.getItem('twiggy_genie_tts_enabled')`);
    assert.equal(persistedOn, 'true', `Expected unmuted preference persisted as "true", got ${persistedOn}`);
    console.log('PASS: TTS defaults ON on first visit and persists mute/unmute across reloads');

    await cdp.eval('window.__voiceTest.holdGetUserMedia = true;');
    await cdp.eval(`
      const btn = document.querySelector('button[title*="Voice ordering"]');
      btn.click();
      btn.click();
    `);
    await new Promise((r) => setTimeout(r, 100));
    const lockStats = await cdp.eval('window.__voiceTest.getUserMediaCalls');
    assert.equal(lockStats, 1, `Expected synchronous lock to keep getUserMediaCalls=1, got ${lockStats}`);

    await cdp.eval('window.__voiceTest.releaseGetUserMedia();');
    await waitForPage(cdp, 'document.body.innerText.includes("Stop & Transcribe")');
    await cdp.eval(`
      [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Discard').click();
    `);
    await new Promise((r) => setTimeout(r, 200));
    const discardStats = await cdp.eval('({ transcribeCalls: window.__voiceTest.transcribeCalls, trackStops: window.__voiceTest.trackStops })');
    assert.equal(discardStats.transcribeCalls, 0, 'Discard must NOT upload audio to /api/voice/transcribe');
    assert.ok(discardStats.trackStops >= 1, 'Discard must stop microphone tracks');
    console.log('PASS: Finding 1a (Discard prevents upload & stops mic) + Finding 6 (sync lock prevents concurrent mic starts)');

    // TEST 1b: Discard aborts an in-flight /api/voice/transcribe upload
    await cdp.eval('window.__voiceTest.holdGetUserMedia = false; window.__voiceTest.holdTranscribe = true;');
    await cdp.eval(`document.querySelector('button[title*="Voice ordering"]').click();`);
    await waitForPage(cdp, 'document.body.innerText.includes("Stop & Transcribe")');
    await cdp.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('Stop & Transcribe')).click();`);
    await waitForPage(cdp, 'window.__voiceTest.transcribeCalls === 1');
    await cdp.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Discard').click();`);
    await new Promise((r) => setTimeout(r, 200));
    const abortStats = await cdp.eval(`({
      aborted: window.__voiceTest.transcribeAborted,
      val: (document.querySelector('input[placeholder*="Edit recognized speech"]') || {}).value || ''
    })`);
    assert.equal(abortStats.aborted, 1, 'Discard must abort pending /api/voice/transcribe fetch');
    assert.equal(abortStats.val, '', 'Aborted transcription must not populate transcript');
    console.log('PASS: Finding 1b (Discard aborts pending transcription request)');

    // TEST 1c: Unmounting /chat while recording stops mic and prevents upload
    await cdp.eval(`(() => {
      window.__voiceTest.transcribeCalls = 0;
      window.__voiceTest.trackStops = 0;
      window.__voiceTest.recorderStops = 0;
      window.__voiceTest.holdTranscribe = false;
      sessionStorage.setItem('__vt_track_stops', '0');
      sessionStorage.setItem('__vt_transcribe_calls', '0');
      sessionStorage.setItem('__vt_pagehide', '0');
      window.addEventListener('pagehide', () => sessionStorage.setItem('__vt_pagehide', '1'));
    })()`);
    await cdp.eval(`document.querySelector('button[title*="Voice ordering"]').click();`);
    await waitForPage(cdp, 'document.body.innerText.includes("Stop & Transcribe")');
    // Wait for Next.js Link hydration so we exercise client-side React unmount directly
    await waitForPage(cdp, `(() => {
      const link = [...document.querySelectorAll('a')].find(a => a.getAttribute('href') === '/cart');
      return Boolean(link && Object.keys(link).some(k => k.startsWith('__reactProps')));
    })()`);
    // Navigate via real navbar <Link href="/cart"> so Next.js unmounts /chat (and triggers pagehide if hard-navigating)
    const found = await cdp.eval(`(() => { const link = [...document.querySelectorAll('a')].find(a => a.getAttribute('href') === '/cart'); if (link) { link.click(); return true; } return false; })()`);
    assert.equal(found, true, 'Navbar /cart link must exist');
    await waitForPage(cdp, 'window.location.pathname === "/cart" && document.body.innerText.includes("Cart & Order Confirmation")');
    await new Promise((r) => setTimeout(r, 400));
    const unmountStats = await cdp.eval(`({
      transcribeCalls: Number(sessionStorage.getItem('__vt_transcribe_calls') || '0'),
      trackStops: Number(sessionStorage.getItem('__vt_track_stops') || '0'),
      sameDocument: window.__voiceTest.getUserMediaCalls > 0,
      pagehideFired: sessionStorage.getItem('__vt_pagehide') === '1',
    })`);
    assert.equal(unmountStats.transcribeCalls, 0, 'Unmount must NOT upload audio to /api/voice/transcribe');
    assert.ok(
      unmountStats.trackStops >= 1,
      `Unmount/pagehide must explicitly stop mic tracks; got ${JSON.stringify(unmountStats)}`,
    );
    console.log(`PASS: Finding 1c (${unmountStats.sameDocument ? 'SPA unmount' : 'full nav pagehide'}, trackStops=${unmountStats.trackStops}, transcribeCalls=${unmountStats.transcribeCalls})`);

    // TEST 7a: Safari-like audio/mp4 only
    await loadChatWithMode('mp4-only');
    await cdp.eval(`document.querySelector('button[title*="Voice ordering"]').click();`);
    await waitForPage(cdp, 'window.__voiceTest.recorderCtorCalls.length === 1');
    const mp4Call = await cdp.eval('window.__voiceTest.recorderCtorCalls[0]');
    assert.deepEqual(mp4Call, { mimeType: 'audio/mp4' }, `Expected audio/mp4 mimeType, got ${JSON.stringify(mp4Call)}`);
    await cdp.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Discard').click();`);

    // TEST 7b: None supported -> omit options so browser chooses default
    await loadChatWithMode('none');
    await cdp.eval(`document.querySelector('button[title*="Voice ordering"]').click();`);
    await waitForPage(cdp, 'window.__voiceTest.recorderCtorCalls.length === 1');
    const defaultCall = await cdp.eval('window.__voiceTest.recorderCtorCalls[0]');
    assert.deepEqual(defaultCall, { omitted: true }, `Expected omitted options (browser default), got ${JSON.stringify(defaultCall)}`);
    await cdp.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Discard').click();`);
    console.log('PASS: Finding 7 (supported MIME audio/mp4 & omitted default fallback)');

    // TEST 3: High-value (> ₹2,000) AND approved confirm pricing breakdown on BOTH /chat and /cart
    // Uses live backend if a restaurant is open right now; otherwise uses real PostgreSQL cart/preview pinned to 13:30 IST.
    let previewPayload = null;
    let cartPayload = null;
    let useInjectedDbSnapshot = false;
    const searchRes = await fetch(`${API_URL}/api/restaurants?city=Bengaluru&vegOnly=true&limit=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(searchRes.status, 200);
    const searchBody = await searchRes.json();
    if (searchBody.restaurants && searchBody.restaurants.length > 0) {
      const dish = searchBody.restaurants[0].matchingDishes[0];
      const qty = Math.max(1, Math.ceil(2050 / dish.price));
      const addRes = await fetch(`${API_URL}/api/cart/items`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ dishId: dish.id, quantity: qty }),
      });
      assert.equal(addRes.status, 200);
      cartPayload = (await addRes.json()).cart;
      const prevRes = await fetch(`${API_URL}/api/orders/preview`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enforceBudget: true }),
      });
      assert.equal(prevRes.status, 200);
      previewPayload = (await prevRes.json()).preview;
    } else {
      // Current IST wall clock has all catalog restaurants closed (e.g. 04:20 IST).
      // Construct an authentic preview + cart directly from real PostgreSQL dish metadata pinned to 13:30 IST.
      useInjectedDbSnapshot = true;
      const { execFileSync } = await import('node:child_process');
      const snapshotJson = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
import 'dotenv/config';
const { prisma } = await import('./packages/database/dist/index.js');
const { authenticateBearerToken, addToCart, previewOrder } = await import('./packages/commerce/dist/index.js');
const daytime = new Date('2026-12-27T08:00:00.000Z');
const auth = await authenticateBearerToken(${JSON.stringify(`Bearer ${token}`)});
const dish = await prisma.dish.findFirstOrThrow({ where: { vegType: 'veg', restaurant: { originalId: 'R001', isOpen: true } }, orderBy: { price: 'desc' } });
const qty = Math.max(1, Math.ceil(2050 / dish.price));
const cart = await addToCart(auth, { dishId: dish.originalId, quantity: qty }, daytime);
const preview = await previewOrder(auth, { enforceBudget: true }, daytime);
console.log(JSON.stringify({ cart, preview }));
await prisma.$disconnect();
          `,
        ],
        { encoding: 'utf8' },
      );
      const parsed = JSON.parse(snapshotJson.trim().split(/\r?\n/).pop());
      cartPayload = parsed.cart;
      previewPayload = parsed.preview;
      console.log(`NOTE: Current IST time has 0 open restaurants; using real PostgreSQL cart/preview pinned to 13:30 IST (subtotal=₹${previewPayload.subtotal}, totalPayable=₹${previewPayload.totalPayable})`);
    }

    assert.ok(previewPayload.requiresHighValueApproval, 'Preview should require high-value approval');
    assert.ok(previewPayload.totalPayable > previewPayload.subtotal, 'totalPayable must exceed subtotal');

    const attachSnapshotInterceptor = async (previewObj) => {
      if (!useInjectedDbSnapshot) return;
      if (attachSnapshotInterceptor.prevScript) {
        await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {
          identifier: attachSnapshotInterceptor.prevScript,
        });
      }
      const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          const orig = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url.endsWith('/api/cart')) {
              return new Response(JSON.stringify({ cart: ${JSON.stringify(cartPayload)}, pendingConfirmation: ${JSON.stringify(previewObj)} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (url.endsWith('/api/auth/me')) {
              const res = await orig(input, init);
              const data = await res.json();
              data.cart = ${JSON.stringify(cartPayload)};
              data.pendingConfirmation = ${JSON.stringify(previewObj)};
              return new Response(JSON.stringify(data), { status: res.status, headers: { 'Content-Type': 'application/json' } });
            }
            return orig(input, init);
          };
        })();`,
      });
      attachSnapshotInterceptor.prevScript = identifier;
    };

    // Unapproved high-value state on /cart and /chat
    await attachSnapshotInterceptor(previewPayload);
    for (const route of ['/cart', '/chat']) {
      await cdp.send('Page.navigate', { url: `${WEB_URL}${route}` });
      await waitForPage(cdp, `document.body.innerText.includes("Order Preview Ready") || document.body.innerText.includes("Order Confirmation Required")`);
      const text = await cdp.eval('document.body.innerText');
      assert.ok(text.includes(`₹${previewPayload.subtotal}`), `${route} missing subtotal ₹${previewPayload.subtotal}`);
      assert.ok(text.includes(`₹${previewPayload.deliveryFee}`), `${route} missing delivery fee ₹${previewPayload.deliveryFee}`);
      assert.ok(text.includes(`GST (${previewPayload.taxRatePercent}%)`), `${route} missing GST label`);
      assert.ok(text.includes(`₹${previewPayload.taxAmount}`), `${route} missing GST amount ₹${previewPayload.taxAmount}`);
      assert.ok(text.includes(`₹${previewPayload.totalPayable}`), `${route} missing totalPayable ₹${previewPayload.totalPayable}`);

      const hvText = await cdp.eval(`(() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('Approve High-Value Order'));
        return btn ? { btnText: btn.textContent, warningText: btn.parentElement.parentElement.innerText } : null;
      })()`);
      assert.ok(hvText, `${route} missing Approve High-Value Order button`);
      assert.ok(hvText.btnText.includes(`₹${previewPayload.totalPayable}`), `${route} button missing totalPayable ₹${previewPayload.totalPayable}: ${hvText.btnText}`);
      assert.ok(hvText.warningText.includes(`₹${previewPayload.totalPayable}`), `${route} warning missing totalPayable ₹${previewPayload.totalPayable}: ${hvText.warningText}`);
    }

    // Approved final confirmation button on /cart and /chat
    const approvedPreview = { ...previewPayload, highValueApproved: true };
    await attachSnapshotInterceptor(approvedPreview);
    if (!useInjectedDbSnapshot) {
      await fetch(`${API_URL}/api/confirmations/${previewPayload.confirmationId}/approve-high-value`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
    }
    for (const route of ['/cart', '/chat']) {
      await cdp.send('Page.navigate', { url: `${WEB_URL}${route}` });
      await waitForPage(cdp, `document.body.innerText.includes("Confirm & Place Order")`);
      const confirmBtn = await cdp.eval(`(() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('Confirm & Place Order'));
        return btn ? btn.textContent : '';
      })()`);
      assert.ok(confirmBtn.includes(`₹${previewPayload.totalPayable}`), `${route} confirm button missing totalPayable ₹${previewPayload.totalPayable}: ${confirmBtn}`);
    }
    console.log(`PASS: Finding 3 (/cart and /chat display subtotal=₹${previewPayload.subtotal}, delivery=₹${previewPayload.deliveryFee}, GST=₹${previewPayload.taxAmount}, totalPayable=₹${previewPayload.totalPayable} in warnings, high-value button & confirm button)`);

    // TEST 4: Order History (/orders) displays subtotal, delivery fee, GST, and total payable from real backend + DB
    let placedOrderPayload = null;
    if (!useInjectedDbSnapshot) {
      const placeRes = await fetch(`${API_URL}/api/orders`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ confirmationId: previewPayload.confirmationId }),
      });
      assert.ok(placeRes.status === 200 || placeRes.status === 201, `order placement failed (HTTP ${placeRes.status})`);
      placedOrderPayload = (await placeRes.json()).order;
    } else {
      const { execFileSync } = await import('node:child_process');
      const orderJson = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
import 'dotenv/config';
const { prisma } = await import('./packages/database/dist/index.js');
const { authenticateBearerToken, approveHighValueConfirmation, placeOrder } = await import('./packages/commerce/dist/index.js');
const daytime = new Date('2026-12-27T08:00:00.000Z');
const auth = await authenticateBearerToken(${JSON.stringify(`Bearer ${token}`)});
await approveHighValueConfirmation(auth, ${JSON.stringify(previewPayload.confirmationId)}, 'EXPLICIT_USER_BUTTON', daytime);
const placed = await placeOrder(auth, { confirmationId: ${JSON.stringify(previewPayload.confirmationId)} }, daytime);
console.log('__ORDER_JSON__:' + JSON.stringify(placed));
await prisma.$disconnect();
          `,
        ],
        { encoding: 'utf8' },
      );
      const orderLine = orderJson.split(/\r?\n/).find((l) => l.startsWith('__ORDER_JSON__:'));
      assert.ok(orderLine, `Missing __ORDER_JSON__ line in: ${orderJson}`);
      placedOrderPayload = JSON.parse(orderLine.slice('__ORDER_JSON__:'.length));
    }

    assert.ok(placedOrderPayload?.orderId, 'Missing placed orderId');
    // Remove snapshot interceptor so /orders fetches directly from the live backend API
    if (attachSnapshotInterceptor.prevScript) {
      await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {
        identifier: attachSnapshotInterceptor.prevScript,
      });
      attachSnapshotInterceptor.prevScript = null;
    }
    await cdp.send('Page.navigate', { url: `${WEB_URL}/orders` });
    await waitForPage(cdp, `document.body.innerText.includes(${JSON.stringify(placedOrderPayload.restaurantName)})`);
    const ordersText = await cdp.eval('document.body.innerText');
    assert.ok(ordersText.includes('Subtotal'), '/orders missing Subtotal label');
    assert.ok(ordersText.includes(`₹${placedOrderPayload.subtotal}`), `/orders missing subtotal ₹${placedOrderPayload.subtotal}`);
    assert.ok(ordersText.includes('Delivery fee'), '/orders missing Delivery fee label');
    assert.ok(ordersText.includes(`₹${placedOrderPayload.deliveryFee}`), `/orders missing delivery fee ₹${placedOrderPayload.deliveryFee}`);
    assert.ok(ordersText.includes(`GST (${placedOrderPayload.taxRatePercent}%)`), '/orders missing GST label');
    assert.ok(ordersText.includes(`₹${placedOrderPayload.taxAmount}`), `/orders missing GST amount ₹${placedOrderPayload.taxAmount}`);
    assert.ok(ordersText.includes('Total payable'), '/orders missing Total payable label');
    assert.ok(ordersText.includes(`₹${placedOrderPayload.totalPayable}`), `/orders missing totalPayable ₹${placedOrderPayload.totalPayable}`);
    console.log(`PASS: Order history (/orders) displays subtotal=₹${placedOrderPayload.subtotal}, delivery=₹${placedOrderPayload.deliveryFee}, GST=₹${placedOrderPayload.taxAmount}, totalPayable=₹${placedOrderPayload.totalPayable}`);

    // Verify /group route is completely removed (404)
    const groupRes = await fetch(`${WEB_URL}/group`);
    assert.equal(groupRes.status, 404, `Expected /group to return 404 after removal, got ${groupRes.status}`);
    const groupApiRes = await fetch(`${API_URL}/api/group-orders`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(groupApiRes.status, 404, `Expected /api/group-orders to return 404 after removal, got ${groupApiRes.status}`);
    console.log('PASS: Group ordering web (/group) and API (/api/group-orders) both return 404');
  } finally {
    cdp?.close();
    proc.kill();
    await new Promise((r) => setTimeout(r, 300));
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Windows handle release delay
    }
  }
}

main().catch((err) => {
  console.error('BROWSER E2E FAILED:', err);
  process.exit(1);
});
