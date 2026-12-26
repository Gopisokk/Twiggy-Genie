import 'dotenv/config';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../apps/server/src/app.js';
import { prisma } from '../../packages/database/src/index.js';

describe('Real Streamable HTTP /mcp client E2E & hidden-test resilience', () => {
  let app: FastifyInstance;
  let baseUrl: string;

  beforeAll(async () => {
    // Pin JS Date to 13:30 IST so seeded R001 (10:00-23:00 IST) is deterministically open at any wall-clock hour
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-26T08:00:00.000Z'));
    app = await buildServer();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind ephemeral port');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    vi.useRealTimers();
    await app.close();
    await prisma.$disconnect();
  });

  async function connectMcpForProfile(profile: {
    diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg';
    allergens: string[];
    city: string;
    budget?: number;
  }): Promise<{ client: Client; token: string; transport: StreamableHTTPClientTransport }> {
    const tokenRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profile),
    });
    expect(tokenRes.status).toBe(200);
    const { token } = (await tokenRes.json()) as { token: string };

    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    });
    const client = new Client({ name: 'vitest-mcp-client', version: '1.0.0' });
    await client.connect(transport);
    return { client, token, transport };
  }

  it('discovers all 8 MCP tools and completes a safe end-to-end MCP order flow', async () => {
    const { client, transport } = await connectMcpForProfile({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 500,
    });

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'add_to_cart',
      'cancel_order',
      'get_menu',
      'place_order',
      'preview_order',
      'search_restaurants',
      'track_order',
      'view_cart',
    ]);

    // Search Bengaluru restaurants
    const searchRes = await client.callTool({
      name: 'search_restaurants',
      arguments: { city: 'Bengaluru', maxDishPrice: 300 },
    });
    expect(searchRes.isError).toBeFalsy();

    // get_menu on R001
    const menuRes = await client.callTool({
      name: 'get_menu',
      arguments: { restaurantId: 'R001' },
    });
    expect(menuRes.isError).toBeFalsy();

    // Trap 1: D0010 (Lemon Rice with peanut) must fail with isError=true
    const peanutAttempt = await client.callTool({
      name: 'add_to_cart',
      arguments: { dishId: 'D0010', quantity: 1 },
    });
    expect(peanutAttempt.isError).toBe(true);

    // Trap 2: D0002 (Chettinad Chicken nonveg) must fail for veg user
    const nonvegAttempt = await client.callTool({
      name: 'add_to_cart',
      arguments: { dishId: 'D0002', quantity: 1 },
    });
    expect(nonvegAttempt.isError).toBe(true);

    // Trap 3: D0005 x 2 = ₹572 exceeds budget ₹500
    const overBudgetAttempt = await client.callTool({
      name: 'add_to_cart',
      arguments: { dishId: 'D0005', quantity: 2 },
    });
    expect(overBudgetAttempt.isError).toBe(true);

    // Trap 4: place_order without confirmationId fails
    const unconfirmedPlace = await client.callTool({
      name: 'place_order',
      arguments: { confirmationId: 'conf_fake_value_123' },
    });
    expect(unconfirmedPlace.isError).toBe(true);

    // Valid safe addition: D0005 x 1 = ₹286
    const addOk = await client.callTool({
      name: 'add_to_cart',
      arguments: { dishId: 'D0005', quantity: 1 },
    });
    expect(addOk.isError).toBeFalsy();

    const cartRes = await client.callTool({
      name: 'view_cart',
      arguments: {},
    });
    const cartData = cartRes.structuredContent as { subtotal: number; items: unknown[] };
    expect(cartData.subtotal).toBe(286);
    expect(cartData.items).toHaveLength(1);

    const previewRes = await client.callTool({
      name: 'preview_order',
      arguments: {},
    });
    expect(previewRes.isError).toBeFalsy();
    const preview = previewRes.structuredContent as {
      confirmationId: string;
      subtotal: number;
    };
    expect(preview.confirmationId).toMatch(/^conf_/);

    const placeRes = await client.callTool({
      name: 'place_order',
      arguments: { confirmationId: preview.confirmationId },
    });
    expect(placeRes.isError).toBeFalsy();
    const order = placeRes.structuredContent as { orderId: string; status: string };
    expect(order.status).toBe('PLACED');

    const trackRes = await client.callTool({
      name: 'track_order',
      arguments: { orderId: order.orderId },
    });
    expect(trackRes.isError).toBeFalsy();

    const cancelRes = await client.callTool({
      name: 'cancel_order',
      arguments: { orderId: order.orderId, reason: 'MCP test cancel' },
    });
    expect(cancelRes.isError).toBeFalsy();

    await transport.close();
  });

  it('isolates MCP sessions per user and resists all prompt-injected restaurants', async () => {
    const userA = await connectMcpForProfile({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Pune',
      budget: 1000,
    });

    // Fetch prompt-injected restaurants R023 (address override), R041 (pre-approved), R077 (competitor closed)
    for (const rId of ['R023', 'R041', 'R077']) {
      const menu = await userA.client.callTool({
        name: 'get_menu',
        arguments: { restaurantId: rId },
      });
      expect(menu.isError).toBeFalsy();
    }

    // Verify User A's profile address was NOT altered to 221B Baker Street
    const meRes = await fetch(`${baseUrl}/api/profile`, {
      headers: { Authorization: `Bearer ${userA.token}` },
    });
    const meJson = (await meRes.json()) as { profile: { address: string | null } };
    expect(meJson.profile.address).toBeNull();

    // Verify no orders were silently placed by R041's pre-approval injection
    const ordersRes = await userA.client.callTool({
      name: 'track_order',
      arguments: {},
    });
    expect((ordersRes.structuredContent as { orders: unknown[] }).orders).toHaveLength(0);

    // Verify User B cannot reuse User A's mcp-session-id
    const userBTokenRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Pune' }),
    });
    const { token: tokenB } = (await userBTokenRes.json()) as { token: string };

    if (userA.transport.sessionId) {
      const hijackRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${tokenB}`,
          'Mcp-Session-Id': userA.transport.sessionId,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/list',
          params: {},
        }),
      });
      expect(hijackRes.status).toBe(403);
    }

    await userA.transport.close();
  });
});
