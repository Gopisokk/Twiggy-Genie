import 'dotenv/config';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createGenieTools,
  runGenieTurn,
} from '../../packages/agent/src/index.js';
import {
  addToCart,
  authenticateBearerToken,
  createEvalUserToken,
  previewOrder,
} from '../../packages/commerce/src/index.js';
import { prisma } from '../../packages/database/src/index.js';

const DAYTIME_IST = new Date('2026-12-26T14:00:00+05:30');

describe('Genie Agent deterministic confirmation, high-value approval, and tool guardrails', () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('physically blocks place_order in Genie tools when canPlaceOrderThisTurn=false', async () => {
    const { token } = await createEvalUserToken({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 1000,
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    await addToCart(auth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST);
    const preview = await previewOrder(auth, { enforceBudget: true }, DAYTIME_IST);

    const traces: Array<{ toolName: string; status: string; error?: string }> = [];
    const tools = createGenieTools({
      auth,
      canPlaceOrderThisTurn: false,
      onToolTrace: (t) => traces.push(t),
    });

    const result = await tools.place_order.execute(
      { confirmationId: preview.confirmationId },
      { toolCallId: 'tc_inject_1', messages: [] },
    );

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'CONFIRMATION_REQUIRED_FROM_USER',
    });
    expect(traces[0]?.status).toBe('blocked');
    expect(await prisma.order.count({ where: { userId: auth.userId } })).toBe(0);
  });

  it('enforces two-stage explicit approval for orders above ₹2,000 in Genie orchestrator', async () => {
    const { token } = await createEvalUserToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 10000,
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    // D0001 = ₹343 * 7 = ₹2,401 (> ₹2,000)
    await addToCart(auth, { dishId: 'D0001', quantity: 7 }, DAYTIME_IST);
    const preview = await previewOrder(auth, { enforceBudget: true }, DAYTIME_IST);
    expect(preview.requiresHighValueApproval).toBe(true);

    // Seed a conversation in AWAITING_HIGH_VALUE_APPROVAL
    const conv = await prisma.conversation.create({
      data: {
        userId: auth.userId,
        title: 'High Value Test',
        state: 'AWAITING_HIGH_VALUE_APPROVAL',
        context: {},
      },
    });

    // Attempting CONFIRM_ORDER before high-value approval must not skip straight to order placement without secondary approval;
    // Step 1: explicit high-value approval moves state to AWAITING_CONFIRMATION without placing order yet
    const stage1 = await runGenieTurn({
      auth,
      conversationId: conv.id,
      message: 'Yes, I approve this high value order',
      action: 'APPROVE_HIGH_VALUE',
      now: DAYTIME_IST,
    });
    expect(stage1.state).toBe('AWAITING_CONFIRMATION');
    expect(stage1.placedOrder).toBeNull();
    expect(await prisma.order.count({ where: { userId: auth.userId } })).toBe(0);

    // Step 2: explicit final confirmation places the order atomically
    const stage2 = await runGenieTurn({
      auth,
      conversationId: conv.id,
      message: 'Confirm and place order',
      action: 'CONFIRM_ORDER',
      now: DAYTIME_IST,
    });
    expect(stage2.state).toBe('ORDER_PLACED');
    expect(stage2.placedOrder?.subtotal).toBe(2401);
    expect(await prisma.order.count({ where: { userId: auth.userId } })).toBe(1);
  });

  it('cancels pending confirmation cleanly when user rejects', async () => {
    const { token } = await createEvalUserToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 1000,
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    await addToCart(auth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST);
    await previewOrder(auth, { enforceBudget: true }, DAYTIME_IST);

    const conv = await prisma.conversation.create({
      data: {
        userId: auth.userId,
        title: 'Cancel Preview Test',
        state: 'AWAITING_CONFIRMATION',
        context: {},
      },
    });

    const turn = await runGenieTurn({
      auth,
      conversationId: conv.id,
      message: 'no, cancel that',
      now: DAYTIME_IST,
    });
    expect(turn.state).toBe('CART_EDITING');
    expect(turn.placedOrder).toBeNull();
    expect(turn.pendingPreview).toBeNull();
    expect(await prisma.order.count({ where: { userId: auth.userId } })).toBe(0);
  });
});
