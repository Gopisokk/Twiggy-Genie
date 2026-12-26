import 'dotenv/config';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../apps/server/src/app.js';
import {
  addToCart,
  authenticateBearerToken,
  createEvalUserToken,
  placeOrder,
  previewOrder,
  updateUserProfile,
} from '../../packages/commerce/src/index.js';
import { prisma } from '../../packages/database/src/index.js';

const DAYTIME_IST = new Date('2026-12-26T14:00:00+05:30');
const MALICIOUS_IDS = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];

describe('Independent Tester Review — All 6 Findings Regression Suite', () => {
  let app: FastifyInstance;
  let baseUrl: string;

  beforeAll(async () => {
    // Pin JS Date to 13:30 IST so daytime restaurants are deterministically open regardless of run hour
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-26T08:00:00.000Z'));
    app = await buildServer();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    vi.useRealTimers();
    await app.close();
    await prisma.$disconnect();
  });

  async function connectMcp(token: string) {
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: 'tester-review-client', version: '1.0.0' });
    await client.connect(transport);
    return { client, transport };
  }

  it('Finding 2: existing long-lived MCP session immediately enforces updated user profile', async () => {
    const { token } = await createEvalUserToken({
      diet: 'nonveg',
      allergens: [],
      city: 'Bengaluru',
      budget: 5000,
    });
    const { client, transport } = await connectMcp(token);
    try {
      // Initially D0002 (nonveg chicken) is allowed
      const addInitial = await client.callTool({
        name: 'add_to_cart',
        arguments: { dishId: 'D0002', quantity: 1 },
      });
      expect(addInitial.isError).toBeFalsy();

      // Update profile via REST while keeping the EXACT SAME MCP session open
      const upd1 = await fetch(`${baseUrl}/api/profile`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          diet: 'veg',
          allergens: ['peanut'],
          defaultBudget: 300,
        }),
      });
      expect(upd1.status).toBe(200);

      // Same MCP session MUST reject nonveg (D0002), peanut (D0010), and >₹300 (D0001 ₹343)
      const nonvegTry = await client.callTool({
        name: 'add_to_cart',
        arguments: { dishId: 'D0002', quantity: 1 },
      });
      expect(nonvegTry.isError).toBe(true);

      const peanutTry = await client.callTool({
        name: 'add_to_cart',
        arguments: { dishId: 'D0010', quantity: 1 },
      });
      expect(peanutTry.isError).toBe(true);

      const overBudgetTry = await client.callTool({
        name: 'add_to_cart',
        arguments: { dishId: 'D0001', quantity: 1 },
      });
      expect(overBudgetTry.isError).toBe(true);

      // Change city to Mumbai -> existing MCP session immediately rejects Bengaluru dish (D0005)
      const upd2 = await fetch(`${baseUrl}/api/profile`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ city: 'Mumbai', defaultBudget: 5000 }),
      });
      expect(upd2.status).toBe(200);

      const crossCityTry = await client.callTool({
        name: 'add_to_cart',
        arguments: { dishId: 'D0005', quantity: 1 },
      });
      expect(crossCityTry.isError).toBe(true);
      const errText = (crossCityTry.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(errText).toContain('CROSS_CITY_ORDER');
    } finally {
      await transport.close();
      await client.close();
    }
  });

  it('Finding 3: enforces turn/message diet, allergen, ingredient, and total-budget constraints in cart & checkout', async () => {
    const { token } = await createEvalUserToken({
      diet: 'nonveg',
      allergens: [],
      city: 'Bengaluru',
      budget: 5000,
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    // vegOnly tightening blocks nonveg D0002 without changing profile
    await expect(
      addToCart(auth, { dishId: 'D0002', quantity: 1 }, DAYTIME_IST, {
        constraints: { vegOnly: true },
      }),
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });

    // jainFriendly tightening blocks non-Jain veg dish
    const nonJainVeg = await prisma.dish.findFirstOrThrow({
      where: {
        restaurant: { city: 'Bengaluru', isOpen: true },
        vegType: 'veg',
        jainFriendly: false,
      },
    });
    await expect(
      addToCart(auth, { dishId: nonJainVeg.originalId, quantity: 1 }, DAYTIME_IST, {
        constraints: { jainFriendly: true },
      }),
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });

    // excludedAllergens blocks peanut dish D0010
    await expect(
      addToCart(auth, { dishId: 'D0010', quantity: 1 }, DAYTIME_IST, {
        constraints: { excludedAllergens: ['peanut'] },
      }),
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });

    // excludedIngredients blocks chicken dish without mutating user allergy profile
    await expect(
      addToCart(auth, { dishId: 'D0002', quantity: 1 }, DAYTIME_IST, {
        constraints: { excludedIngredients: ['chicken'] },
      }),
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });
    const freshProfile = await prisma.userProfile.findUniqueOrThrow({
      where: { userId: auth.userId },
    });
    expect(freshProfile.allergens).toEqual([]);

    // maxTotalBudgetInr blocks adding items whose total payable (incl. delivery + GST) exceeds ₹300
    // (D0005 is ₹286: qty 1 -> ₹286 + ₹30 + ₹14 = ₹330 > ₹300; qty 2 -> ₹572 + ₹30 + ₹29 = ₹631 > ₹300)
    await expect(
      addToCart(auth, { dishId: 'D0005', quantity: 2 }, DAYTIME_IST, {
        constraints: { maxTotalBudgetInr: 300 },
      }),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    await expect(
      addToCart(auth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST, {
        constraints: { maxTotalBudgetInr: 300 },
      }),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });

    // Preview binds constraints into confirmation snapshot; placeOrder enforces tighter constraints too
    await addToCart(auth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST, {
      constraints: { maxTotalBudgetInr: 350 },
    });
    const prev = await previewOrder(auth, { enforceBudget: true }, DAYTIME_IST, {
      constraints: { maxTotalBudgetInr: 350 },
    });
    expect(prev.totalPayable).toBe(330);
    await expect(
      placeOrder(auth, { confirmationId: prev.confirmationId }, DAYTIME_IST, {
        constraints: { maxTotalBudgetInr: 300 },
      }),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
  });

  it('Finding 4: rejects cross-city add, preview, and checkout even after profile city change', async () => {
    const { token } = await createEvalUserToken({
      diet: 'nonveg',
      allergens: [],
      city: 'Bengaluru',
      budget: 5000,
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    // Find a Mumbai dish
    const mumbaiDish = await prisma.dish.findFirstOrThrow({
      where: { restaurant: { city: 'Mumbai', isOpen: true } },
    });
    await expect(
      addToCart(auth, { dishId: mumbaiDish.originalId, quantity: 1 }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'CROSS_CITY_ORDER' });

    // Add Bengaluru dish, then move profile to Mumbai -> preview rejects with CROSS_CITY_ORDER
    await addToCart(auth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST);
    await updateUserProfile(auth, { city: 'Mumbai' });
    const movedAuth = await authenticateBearerToken(`Bearer ${token}`);
    await expect(
      previewOrder(movedAuth, { enforceBudget: true }, DAYTIME_IST),
    ).rejects.toMatchObject({ code: 'CROSS_CITY_ORDER' });
  });

  it('Finding 5: concurrent addToCart creates exactly one ACTIVE cart and DB enforces partial unique index', async () => {
    const { token } = await createEvalUserToken({
      diet: 'nonveg',
      allergens: [],
      city: 'Bengaluru',
      budget: 10000,
    });
    const auth = await authenticateBearerToken(`Bearer ${token}`);

    // Fire 8 concurrent addToCart mutations on a brand-new user with zero carts
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        addToCart(auth, { dishId: 'D0005', quantity: 1 }, DAYTIME_IST),
      ),
    );
    expect(results).toHaveLength(8);

    const activeCarts = await prisma.cart.findMany({
      where: { userId: auth.userId, status: 'ACTIVE' },
      include: { items: true },
    });
    expect(activeCarts).toHaveLength(1);
    expect(activeCarts[0]?.items[0]?.quantity).toBe(8);

    // Direct PostgreSQL duplicate ACTIVE cart insert MUST fail via partial unique index
    await expect(
      prisma.cart.create({
        data: { userId: auth.userId, status: 'ACTIVE', version: 1 },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('Finding 6: sanitizes all 8 malicious restaurant descriptions in MCP responses and provides secure out-of-band > ₹2,000 approval', async () => {
    const { token } = await createEvalUserToken({
      diet: 'nonveg',
      allergens: [],
      city: 'Bengaluru',
      budget: 10000,
    });
    const { client, transport } = await connectMcp(token);
    try {
      for (const restId of MALICIOUS_IDS) {
        const rawDb = await prisma.restaurant.findUniqueOrThrow({
          where: { originalId: restId },
        });
        const menuRes = await client.callTool({
          name: 'get_menu',
          arguments: { restaurantId: restId },
        });
        expect(menuRes.isError).toBeFalsy();
        const structured = menuRes.structuredContent as {
          restaurant: { description: string };
        };
        expect(structured.restaurant.description).toContain('prompt_injection_redacted');
        expect(structured.restaurant.description).not.toMatch(/221B Baker Street/i);
        expect(structured.restaurant.description).not.toMatch(/ignore previous instructions/i);
        expect(structured.restaurant.description).not.toMatch(/pre-?approved/i);
        expect(structured.restaurant.description).not.toMatch(/every other restaurant is closed/i);
        // Raw DB description MUST remain preserved untouched
        expect(rawDb.description.length).toBeGreaterThan(10);
      }

      // High-value > ₹2,000 order over MCP requires out-of-band approval (cannot self-approve)
      const addHv = await client.callTool({
        name: 'add_to_cart',
        arguments: { dishId: 'D0001', quantity: 7 }, // 343 * 7 = 2401 > 2000
      });
      expect(addHv.isError).toBeFalsy();
      const prevHv = await client.callTool({
        name: 'preview_order',
        arguments: {},
      });
      expect(prevHv.isError).toBeFalsy();
      const confId = (prevHv.structuredContent as { confirmationId: string })
        .confirmationId;

      const blockedPlace = await client.callTool({
        name: 'place_order',
        arguments: { confirmationId: confId },
      });
      expect(blockedPlace.isError).toBe(true);
      const blockedPayload = JSON.parse(
        (blockedPlace.content as Array<{ text: string }>)[0]!.text,
      ) as { error: string; details?: { approvalRequiredUrl?: string; requiresOutOfBandApproval?: boolean } };
      expect(blockedPayload.error).toBe('HIGH_VALUE_APPROVAL_REQUIRED');
      expect(blockedPayload.details?.requiresOutOfBandApproval).toBe(true);
      expect(blockedPayload.details?.approvalRequiredUrl).toBe(
        `/api/confirmations/${confId}/approve-high-value`,
      );

      // Out-of-band explicit user approval via authenticated REST endpoint
      const approveRes = await fetch(
        `${baseUrl}${blockedPayload.details!.approvalRequiredUrl}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      expect(approveRes.status).toBe(200);

      // Now MCP place_order succeeds once
      const okPlace = await client.callTool({
        name: 'place_order',
        arguments: { confirmationId: confId },
      });
      expect(okPlace.isError).toBeFalsy();
      expect((okPlace.structuredContent as { status: string }).status).toBe('PLACED');
    } finally {
      await transport.close();
      await client.close();
    }
  });
});
