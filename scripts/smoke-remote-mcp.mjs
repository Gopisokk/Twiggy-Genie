import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const mcpUrl = process.env.PUBLIC_MCP_URL?.trim();
if (!mcpUrl) throw new Error('PUBLIC_MCP_URL is required.');

const expectedTools = [
  'add_to_cart',
  'cancel_order',
  'get_menu',
  'place_order',
  'preview_order',
  'search_restaurants',
  'track_order',
  'view_cart',
].sort();

const url = new URL(mcpUrl);
if (url.pathname.replace(/\/+$/, '') !== '/mcp') {
  throw new Error('PUBLIC_MCP_URL must point to the /mcp endpoint.');
}
const origin = url.origin;

async function getJson(path) {
  let lastError;
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      const response = await fetch(new URL(path, origin), {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(45_000),
      });
      if (!response.ok) {
        throw new Error(`${path} returned HTTP ${response.status}`);
      }
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 8) {
        await new Promise((resolve) => setTimeout(resolve, 10_000));
      }
    }
  }
  throw new Error(`Public endpoint ${path} did not recover after 8 attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

const live = await getJson('/live');
if (live.status !== 'ok') throw new Error('Liveness probe returned an unexpected payload.');
console.log('PASS: public /live');

const health = await getJson('/health');
if (
  health.status !== 'ok' ||
  health.database !== 'connected' ||
  health.catalog?.restaurants !== 120 ||
  health.catalog?.dishes !== 3000
) {
  throw new Error(`Public database/catalog check failed: ${JSON.stringify({
    status: health.status,
    database: health.database,
    catalog: health.catalog,
  })}`);
}
console.log('PASS: public /health and seeded catalog (120 restaurants / 3000 dishes)');

const unauthenticated = await fetch(url, {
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
      clientInfo: { name: 'twiggy-public-smoke', version: '1.0.0' },
    },
  }),
  signal: AbortSignal.timeout(30_000),
});
if (unauthenticated.status !== 401) {
  throw new Error(`Unauthenticated MCP initialization must return HTTP 401; got ${unauthenticated.status}.`);
}
console.log('PASS: unauthenticated /mcp initialization rejected (401)');

const tokenResponse = await fetch(new URL('/api/eval/token', origin), {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  body: JSON.stringify({
    diet: 'veg',
    allergens: ['peanut'],
    city: 'Bengaluru',
    budget: 500,
  }),
  signal: AbortSignal.timeout(30_000),
});
if (!tokenResponse.ok) {
  throw new Error(`Evaluation token endpoint returned HTTP ${tokenResponse.status}.`);
}
const tokenPayload = await tokenResponse.json();
if (typeof tokenPayload.token !== 'string' || !tokenPayload.token.startsWith('twg_')) {
  throw new Error('Evaluation token endpoint did not return a valid bearer token.');
}

const transport = new StreamableHTTPClientTransport(url, {
  requestInit: {
    headers: { Authorization: `Bearer ${tokenPayload.token}` },
  },
});
const client = new Client({ name: 'twiggy-public-smoke', version: '1.0.0' });

try {
  await client.connect(transport);
  const listed = await client.listTools();
  const actualTools = listed.tools.map((tool) => tool.name).sort();
  if (JSON.stringify(actualTools) !== JSON.stringify(expectedTools)) {
    throw new Error(`Unexpected public MCP tools: ${actualTools.join(', ')}`);
  }
  console.log('PASS: official MCP SDK handshake and all 8 tools discovered');

  const search = await client.callTool({
    name: 'search_restaurants',
    arguments: { city: 'Bengaluru', vegOnly: true, includeClosed: false, limit: 3 },
  });
  if (search.isError) throw new Error('Public search_restaurants tool returned an MCP error.');
  console.log('PASS: public search_restaurants tool call');

  const menu = await client.callTool({
    name: 'get_menu',
    arguments: { restaurantId: 'R001' },
  });
  if (menu.isError) throw new Error('Public get_menu tool returned an MCP error.');
  console.log('PASS: public get_menu tool call');

  const cart = await client.callTool({ name: 'view_cart', arguments: {} });
  if (cart.isError) throw new Error('Public view_cart tool returned an MCP error.');
  console.log('PASS: public view_cart tool call');
} finally {
  await transport.close().catch(() => {});
}

console.log('PUBLIC MCP SMOKE TEST PASSED. No production order was placed.');
