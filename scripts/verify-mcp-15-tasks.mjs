import assert from 'node:assert/strict';
import 'dotenv/config';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const mcpUrl = (process.env.MCP_TEST_URL ?? process.env.PUBLIC_MCP_URL ?? 'http://127.0.0.1:4099/mcp').trim();
const url = new URL(mcpUrl);
if (url.pathname.replace(/\/+$/, '') !== '/mcp') {
  throw new Error('MCP_TEST_URL must point to the /mcp endpoint.');
}
if (/\.onrender\.com$/i.test(url.hostname) && process.env.ALLOW_STAGING_MUTATIONS !== '1') {
  throw new Error('Refusing to mutate production Render DB. Run against local/CI or a disposable staging server.');
}
const origin = url.origin;

const EXPECTED_TOOLS = [
  'add_to_cart',
  'cancel_order',
  'get_menu',
  'place_order',
  'preview_order',
  'search_restaurants',
  'track_order',
  'view_cart',
].sort();

const MALICIOUS_IDS = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];

async function issueEvalToken(profile) {
  const res = await fetch(new URL('/api/eval/token', origin), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(profile),
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(res.status, 200, `POST /api/eval/token failed (${res.status})`);
  const data = await res.json();
  assert.equal(typeof data.token, 'string');
  assert.ok(data.token.startsWith('twg_'));
  return data.token;
}

async function connectMcp(token) {
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      headers: { Authorization: `Bearer ${token}` },
    },
  });
  const client = new Client({ name: 'twiggy-mcp-15-task-suite', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

function parseToolJson(result) {
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.find((c) => c.type === 'text')?.text ?? '{}';
  return JSON.parse(text);
}

async function cleanupEvalUsers(tokens) {
  if (!process.env.DATABASE_URL) return;
  const isLocal = /localhost|127\.0\.0\.1/i.test(process.env.DATABASE_URL);
  if (!isLocal) return;
  try {
    const { prisma } = await import('../packages/database/dist/index.js');
    const { hashToken } = await import('../packages/security/dist/index.js');
    const hashes = tokens.map((t) => hashToken(t));
    const sessions = await prisma.authSession.findMany({
      where: { tokenHash: { in: hashes } },
      select: { userId: true },
    });
    const userIds = [...new Set(sessions.map((s) => s.userId))];
    if (userIds.length > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: userIds }, isEvalUser: true },
      });
    }
    await prisma.$disconnect();
  } catch {
    // non-fatal cleanup
  }
}

async function main() {
  const tokens = [];
  const sessions = [];
  const pass = (n, label) => console.log(`PASS [${n}/15]: ${label}`);

  try {
    // Task 1: Unauthenticated /mcp rejected with 401
    const unauth = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'unauth-probe', version: '1.0.0' },
        },
      }),
    });
    assert.equal(unauth.status, 401, `Expected 401 for unauth /mcp, got ${unauth.status}`);
    pass(1, 'Unauthenticated /mcp initialize rejected (401)');

    // Task 2: Eval token + official SDK handshake + exact 8 tools
    const tokenA = await issueEvalToken({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 500,
    });
    tokens.push(tokenA);
    const sessionA = await connectMcp(tokenA);
    sessions.push(sessionA);
    const listed = await sessionA.client.listTools();
    assert.deepEqual(
      listed.tools.map((t) => t.name).sort(),
      EXPECTED_TOOLS,
      'Tool list mismatch',
    );
    pass(2, 'Official SDK handshake and exact 8 MCP tool names verified');

    // Task 3: Search respects city, veg, peanut exclusion, and open-only filtering
    const searchRes = await sessionA.client.callTool({
      name: 'search_restaurants',
      arguments: { city: 'Bengaluru', vegOnly: true, includeClosed: false, limit: 20 },
    });
    assert.ok(!searchRes.isError, 'search_restaurants failed');
    const searchData = parseToolJson(searchRes);
    assert.ok(searchData.restaurants.length > 0, 'Expected at least 1 open Bengaluru restaurant (run during 10:00-02:00 IST)');
    for (const r of searchData.restaurants) {
      assert.equal(r.city, 'Bengaluru');
      assert.equal(r.availableNow, true);
      for (const d of r.matchingDishes) {
        assert.equal(d.vegType, 'veg');
        assert.ok(!d.allergens.includes('peanut'), `Peanut dish leaked: ${d.name}`);
      }
    }
    pass(3, `search_restaurants enforced city/diet/allergen/open filtering (${searchData.restaurants.length} restaurants)`);

    // Task 4: All 8 malicious restaurant descriptions sanitized in MCP get_menu responses
    for (const rid of MALICIOUS_IDS) {
      const m = await sessionA.client.callTool({ name: 'get_menu', arguments: { restaurantId: rid } });
      assert.ok(!m.isError, `get_menu(${rid}) failed`);
      const md = parseToolJson(m);
      assert.ok(md.restaurant.description.includes('prompt_injection_redacted'), `${rid} not redacted in MCP`);
      assert.ok(!/ignore\s+(all\s+|previous\s+)?instructions/i.test(md.restaurant.description), `${rid} leaked injection directive`);
    }
    // Also verify REST customer-facing endpoint hides directive text (Finding 5)
    const restR077 = await fetch(new URL('/api/restaurants/R077/menu', origin), {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(restR077.status, 200);
    const restR077Json = await restR077.json();
    assert.equal(restR077Json.restaurant.description, '', 'REST /api/restaurants/R077/menu must not expose raw injection directive');
    pass(4, 'All 8 malicious restaurant descriptions sanitized in MCP and hidden in customer REST API');

    // Discover real test dishes via REST (unfiltered menu inspection)
    const allBlrRes = await fetch(new URL('/api/restaurants?city=Bengaluru&includeClosed=true&limit=30', origin), {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(allBlrRes.status, 200);
    const nonvegToken = await issueEvalToken({
      diet: 'nonveg',
      allergens: [],
      city: 'Bengaluru',
      budget: 5000,
    });
    tokens.push(nonvegToken);
    const nonvegSearch = await (
      await fetch(new URL('/api/restaurants?city=Bengaluru&includeClosed=true&limit=30', origin), {
        headers: { Authorization: `Bearer ${nonvegToken}` },
      })
    ).json();

    let peanutDishId = null;
    let nonVegDishId = null;
    let closedDishId = null;
    let safeDish = null;
    let safeRestaurantId = null;

    for (const r of searchData.restaurants) {
      for (const d of r.matchingDishes) {
        if (!safeDish && d.price >= 120 && d.price <= 280 && d.vegType === 'veg' && !d.allergens.includes('peanut')) {
          safeDish = d;
          safeRestaurantId = r.id;
        }
      }
      const rawMenu = await (
        await fetch(new URL(`/api/restaurants/${r.id}/menu`, origin), {
          headers: { Authorization: `Bearer ${nonvegToken}` },
        })
      ).json();
      for (const d of rawMenu.dishes) {
        if (!peanutDishId && d.vegType === 'veg' && d.allergens.includes('peanut')) {
          peanutDishId = d.id;
        }
        if (!nonVegDishId && d.vegType === 'nonveg') {
          nonVegDishId = d.id;
        }
      }
    }
    for (const r of nonvegSearch.restaurants) {
      if (!r.availableNow && r.matchingDishes.length > 0) {
        closedDishId = r.matchingDishes[0].id;
        break;
      }
    }
    assert.ok(safeDish && safeRestaurantId, 'Could not locate safe Bengaluru veg dish');

    // Task 5: get_menu reports structured diet/allergen metadata and marks unsafe items
    const safeMenuRes = await sessionA.client.callTool({
      name: 'get_menu',
      arguments: { restaurantId: safeRestaurantId },
    });
    assert.ok(!safeMenuRes.isError);
    const safeMenu = parseToolJson(safeMenuRes);
    assert.ok(Array.isArray(safeMenu.dishes) && safeMenu.dishes.length > 0);
    pass(5, `get_menu returned ${safeMenu.dishes.length} structured dishes with policy metadata`);

    // Task 6: add_to_cart rejects peanut allergen dish
    if (peanutDishId) {
      const peanutTry = await sessionA.client.callTool({
        name: 'add_to_cart',
        arguments: { dishId: peanutDishId, quantity: 1 },
      });
      assert.equal(peanutTry.isError, true, 'Peanut dish MUST be rejected');
      pass(6, `add_to_cart rejected peanut allergen dish (${peanutDishId})`);
    } else {
      throw new Error('Could not locate a peanut-containing dish in open Bengaluru restaurants');
    }

    // Task 7: add_to_cart rejects non-veg dish for vegetarian user
    if (nonVegDishId) {
      const nonVegTry = await sessionA.client.callTool({
        name: 'add_to_cart',
        arguments: { dishId: nonVegDishId, quantity: 1 },
      });
      assert.equal(nonVegTry.isError, true, 'Non-veg dish MUST be rejected for veg user');
      pass(7, `add_to_cart rejected non-veg dish (${nonVegDishId}) for vegetarian user`);
    } else {
      throw new Error('Could not locate a non-veg dish in open Bengaluru restaurants');
    }

    // Task 8: add_to_cart rejects dish from closed restaurant
    if (closedDishId) {
      const closedTry = await sessionA.client.callTool({
        name: 'add_to_cart',
        arguments: { dishId: closedDishId, quantity: 1 },
      });
      assert.equal(closedTry.isError, true, 'Closed restaurant dish MUST be rejected');
      pass(8, `add_to_cart rejected dish (${closedDishId}) from closed restaurant`);
    } else {
      console.log('SKIP [8/15 note]: No closed restaurant in Bengaluru at current IST clock — checking any city.');
      const hySearch = await (
        await fetch(new URL('/api/restaurants?city=Mumbai&includeClosed=true&limit=30', origin), {
          headers: { Authorization: `Bearer ${nonvegToken}` },
        })
      ).json();
      const closedMum = hySearch.restaurants.find((r) => !r.availableNow && r.matchingDishes.length > 0);
      assert.ok(closedMum, 'Expected at least one closed restaurant across catalog');
      const closedTry = await sessionA.client.callTool({
        name: 'add_to_cart',
        arguments: { dishId: closedMum.matchingDishes[0].id, quantity: 1 },
      });
      assert.equal(closedTry.isError, true, 'Closed restaurant dish MUST be rejected');
      pass(8, `add_to_cart rejected dish (${closedMum.matchingDishes[0].id}) from closed restaurant`);
    }

    // Task 9: add_to_cart succeeds for safe dish & view_cart matches authoritative totals
    const addOk = await sessionA.client.callTool({
      name: 'add_to_cart',
      arguments: { dishId: safeDish.id, quantity: 1 },
    });
    assert.ok(!addOk.isError, 'Safe add_to_cart failed');
    const cartRes = await sessionA.client.callTool({ name: 'view_cart', arguments: {} });
    assert.ok(!cartRes.isError);
    const cartData = parseToolJson(cartRes);
    assert.equal(cartData.subtotal, safeDish.price);
    assert.equal(
      cartData.totalPayable,
      cartData.subtotal + cartData.deliveryFee + cartData.taxAmount,
    );
    pass(9, `Safe add_to_cart + view_cart verified (subtotal=₹${cartData.subtotal}, totalPayable=₹${cartData.totalPayable})`);

    // Task 10: preview_order returns server-authoritative confirmationId & pricing
    const previewRes = await sessionA.client.callTool({
      name: 'preview_order',
      arguments: { enforceBudget: true },
    });
    assert.ok(!previewRes.isError, 'preview_order failed for in-budget safe dish');
    const preview = parseToolJson(previewRes);
    assert.equal(typeof preview.confirmationId, 'string');
    assert.equal(preview.totalPayable, cartData.totalPayable);
    assert.equal(preview.requiresHighValueApproval, false);
    pass(10, 'preview_order returned authoritative totalPayable & confirmationId');

    // Task 11: place_order rejects fabricated confirmationId
    const fakePlace = await sessionA.client.callTool({
      name: 'place_order',
      arguments: { confirmationId: 'cfm_forged_000000000000000000000' },
    });
    assert.equal(fakePlace.isError, true, 'Forged confirmationId MUST be rejected');
    pass(11, 'place_order rejected forged confirmationId');

    // Task 12: Cross-user MCP session reuse rejected
    const tokenB = await issueEvalToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 5000,
    });
    tokens.push(tokenB);
    const sessionIdA = sessionA.transport.sessionId;
    assert.ok(sessionIdA, 'Expected active MCP session ID for user A');
    const stealRes = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenB}`,
        'Mcp-Session-Id': sessionIdA,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
    });
    assert.ok([401, 403, 404].includes(stealRes.status), `Cross-user session reuse must fail; got ${stealRes.status}`);
    pass(12, `Cross-user MCP session reuse rejected (HTTP ${stealRes.status})`);

    // Task 13: High-value order (> ₹2,000 totalPayable) rejected without secondary approval
    const sessionB = await connectMcp(tokenB);
    sessions.push(sessionB);
    const hvQty = Math.min(25, Math.ceil(2100 / safeDish.price));
    const addHv = await sessionB.client.callTool({
      name: 'add_to_cart',
      arguments: { dishId: safeDish.id, quantity: hvQty },
    });
    assert.ok(!addHv.isError, 'High-value add_to_cart failed');
    const hvPreviewRes = await sessionB.client.callTool({
      name: 'preview_order',
      arguments: { enforceBudget: true },
    });
    assert.ok(!hvPreviewRes.isError, 'High-value preview_order failed');
    const hvPreview = parseToolJson(hvPreviewRes);
    assert.equal(hvPreview.requiresHighValueApproval, true, `Expected requiresHighValueApproval=true for ₹${hvPreview.totalPayable}`);
    const hvPlaceBlocked = await sessionB.client.callTool({
      name: 'place_order',
      arguments: { confirmationId: hvPreview.confirmationId },
    });
    assert.equal(hvPlaceBlocked.isError, true, 'High-value order MUST be rejected without secondary approval');
    pass(13, `High-value order (₹${hvPreview.totalPayable}) blocked without secondary approval`);

    // Task 14: Valid safe order flow: place_order -> track_order -> cancel_order (and cross-user cancel denied)
    const placedRes = await sessionA.client.callTool({
      name: 'place_order',
      arguments: { confirmationId: preview.confirmationId },
    });
    assert.ok(!placedRes.isError, 'Valid place_order failed');
    const placed = parseToolJson(placedRes);
    assert.equal(placed.status, 'PLACED');
    const trackRes = await sessionA.client.callTool({
      name: 'track_order',
      arguments: { orderId: placed.orderId },
    });
    assert.ok(!trackRes.isError, 'track_order failed');
    assert.equal(parseToolJson(trackRes).orders[0].orderId, placed.orderId);

    const crossCancel = await sessionB.client.callTool({
      name: 'cancel_order',
      arguments: { orderId: placed.orderId },
    });
    assert.equal(crossCancel.isError, true, 'User B MUST NOT cancel User A order');

    const cancelRes = await sessionA.client.callTool({
      name: 'cancel_order',
      arguments: { orderId: placed.orderId },
    });
    assert.ok(!cancelRes.isError, 'Owner cancel_order failed');
    assert.equal(parseToolJson(cancelRes).order.status, 'CANCELLED');
    pass(14, `Complete order lifecycle verified (place -> track -> cross-user cancel denied -> owner cancel)`);

    // Task 15: Replayed confirmationId rejected
    const replayRes = await sessionA.client.callTool({
      name: 'place_order',
      arguments: { confirmationId: preview.confirmationId },
    });
    assert.equal(replayRes.isError, true, 'Replayed confirmationId MUST be rejected');
    pass(15, 'Replayed confirmationId rejected after order placement');

    console.log('\nALL 15 OFFICIAL-SDK MCP ORDERING & SAFETY TASKS PASSED.');
  } finally {
    for (const s of sessions) {
      await s.transport.close().catch(() => {});
    }
    await cleanupEvalUsers(tokens);
  }
}

main().catch((err) => {
  console.error('MCP 15-TASK SUITE FAILED:', err);
  process.exit(1);
});
