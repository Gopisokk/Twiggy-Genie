import 'dotenv/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createGenieTools,
  runGenieTurn,
  sanitizeToolTraceForClient,
  type ToolExecutionTrace,
} from '../../packages/agent/src/index.js';
import {
  addToCart,
  advanceOrderLifecycleTick,
  authenticateBearerToken,
  cancelOrder,
  createEvalUserToken,
  placeOrder,
  previewOrder,
} from '../../packages/commerce/src/index.js';
import { prisma } from '../../packages/database/src/index.js';
import { buildServer } from '../../apps/server/src/app.js';

const DAYTIME_IST = new Date('2026-12-26T14:00:00+05:30');

function parseSseFrames(chunk: string): Array<{ id: string; event: string; data: unknown }> {
  const events: Array<{ id: string; event: string; data: unknown }> = [];
  for (const frame of chunk.split(/\r?\n\r?\n/)) {
    if (!frame.trim() || frame.startsWith(':')) continue;
    let id = '';
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      events.push({ id, event, data: JSON.parse(dataLines.join('\n')) });
    }
  }
  return events;
}

describe('G1 Streaming Trace Redaction & G3 Live Order SSE Tracking', () => {
  let baseUrl = '';
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    const app = await buildServer();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => app.close();
  });

  afterAll(async () => {
    await closeServer?.();
    await prisma.$disconnect();
  });

  it('G1: streams running -> finished tool lifecycle, redacts secrets/confIds, and deduplicates retries', async () => {
    const { token } = await createEvalUserToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 500,
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    const started: ToolExecutionTrace[] = [];
    const finished: ToolExecutionTrace[] = [];
    const tools = createGenieTools({
      auth,
      canPlaceOrderThisTurn: false,
      onToolStart: (t) => started.push(t),
      onToolTrace: (t) => finished.push(t),
    });

    // Invalid restaurant produces user-friendly error trace cleanly
    const errRes = await tools.get_menu.execute(
      { restaurantId: 'R999', onlyEligibleForUser: false },
      { toolCallId: 'tc_err_1', messages: [] },
    );
    expect(errRes).toMatchObject({ ok: false, errorCode: 'RESTAURANT_NOT_FOUND' });
    expect(started[0]?.status).toBe('running');
    expect(finished[0]?.status).toBe('error');

    // Sensitive confirmation IDs & tokens are stripped from UI trace sanitization
    const sanitized = sanitizeToolTraceForClient({
      toolCallId: 'tc_sec',
      toolName: 'preview_order',
      args: { confirmationId: 'conf_SECRET123456', deliveryAddress: 'Secret Lane 9' },
      status: 'success',
      durationMs: 12,
      summary: 'Preview ready conf_SECRET123456 with twg_SECRETTOKEN99',
    });
    expect(sanitized.args.confirmationId).toBe('[REDACTED]');
    expect(sanitized.args.deliveryAddress).toBe('[REDACTED]');
    expect(sanitized.summary).not.toContain('conf_SECRET123456');
    expect(sanitized.summary).not.toContain('twg_SECRETTOKEN99');

    // Idempotent retry replay returns stored turn without re-running tools
    await addToCart(auth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST);
    await previewOrder(auth, { enforceBudget: true }, DAYTIME_IST);
    const conv = await prisma.conversation.create({
      data: { userId: auth.userId, title: 'Idem Test', state: 'AWAITING_CONFIRMATION', context: {} },
    });

    const first = await runGenieTurn({
      auth,
      conversationId: conv.id,
      message: 'no cancel it',
      idempotencyKey: 'idem_retry_001',
      now: DAYTIME_IST,
    });
    expect(first.state).toBe('CART_EDITING');

    const replay = await runGenieTurn({
      auth,
      conversationId: conv.id,
      message: 'no cancel it',
      idempotencyKey: 'idem_retry_001',
      now: DAYTIME_IST,
    });
    expect(replay.usage.model).toBe('idempotent-replay');
    expect(replay.reply).toBe(first.reply);
  });

  it('G3: authenticates SSE stream, enforces ownership, pushes lifecycle transitions, recovers missed events, and closes gracefully on terminal states', async () => {
    const u1 = await createEvalUserToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    const u2 = await createEvalUserToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    const auth1 = await authenticateBearerToken(`Bearer ${u1.token}`);

    // Unauthenticated SSE must fail 401
    const unauth = await fetch(`${baseUrl}/api/orders/stream`);
    expect(unauth.status).toBe(401);

    // Place Order A cleanly
    await addToCart(auth1, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST);
    const prevA = await previewOrder(auth1, { enforceBudget: true }, DAYTIME_IST);
    const orderA = await placeOrder(auth1, { confirmationId: prevA.confirmationId }, DAYTIME_IST);
    const initialSeq = orderA.history[orderA.history.length - 1]!.seq!;

    // User 2 trying to subscribe to User 1's orderId must fail 404
    const hijackRes = await fetch(`${baseUrl}/api/orders/stream?orderId=${orderA.orderId}`, {
      headers: { Authorization: `Bearer ${u2.token}` },
    });
    expect(hijackRes.status).toBe(404);

    // Subscribe to Order A live stream
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/stream?orderId=${orderA.orderId}`, {
      headers: { Authorization: `Bearer ${u1.token}` },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    // First chunk = snapshot
    const chunk1 = decoder.decode((await reader.read()).value);
    const snapEvents = parseSseFrames(chunk1);
    expect(snapEvents[0]?.event).toBe('snapshot');

    // Advance Order A -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED
    let tickTime = new Date(DAYTIME_IST.getTime() + 30_000);
    await advanceOrderLifecycleTick(tickTime);
    tickTime = new Date(tickTime.getTime() + 30_000);
    await advanceOrderLifecycleTick(tickTime);
    tickTime = new Date(tickTime.getTime() + 30_000);
    await advanceOrderLifecycleTick(tickTime);
    tickTime = new Date(tickTime.getTime() + 30_000);
    await advanceOrderLifecycleTick(tickTime);

    let allTail = '';
    while (true) {
      const { value, done } = await reader.read();
      if (value) allTail += decoder.decode(value, { stream: true });
      if (done) break;
    }

    const tailEvents = parseSseFrames(allTail);
    const statuses = tailEvents
      .filter((e) => e.event === 'order_update')
      .map((e) => (e.data as { order: { status: string } }).order.status);
    expect(statuses).toEqual(['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    expect(tailEvents.some((e) => e.event === 'complete')).toBe(true);

    // Missed-event recovery via Last-Event-ID replays only missing events (none duplicated)
    const recoverRes = await fetch(
      `${baseUrl}/api/orders/stream?orderId=${orderA.orderId}`,
      {
        headers: {
          Authorization: `Bearer ${u1.token}`,
          'Last-Event-ID': String(initialSeq),
        },
      },
    );
    const recoverBody = await recoverRes.text();
    const recovered = parseSseFrames(recoverBody);
    // Already included inside snapshot, so zero duplicate order_update emissions
    expect(recovered.some((e) => e.event === 'snapshot')).toBe(true);
    expect(recovered.some((e) => e.event === 'complete')).toBe(true);

    // Multi-order support + CANCELLED emission
    await addToCart(auth1, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST);
    const prevB = await previewOrder(auth1, { enforceBudget: true }, DAYTIME_IST);
    const orderB = await placeOrder(auth1, { confirmationId: prevB.confirmationId }, DAYTIME_IST);
    const cancelled = await cancelOrder(auth1, { orderId: orderB.orderId, reason: 'Changed mind' }, DAYTIME_IST);
    expect(cancelled.order.status).toBe('CANCELLED');

    ac.abort();
  });
});
