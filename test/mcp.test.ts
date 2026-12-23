import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer, evalToken, type TestServer } from './helpers.ts';

let srv: TestServer;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

async function connect(token: string) {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  await c.listTools(); // like every real assistant; from here on the client checks each answer against the published format
  return c;
}
const err = (r: any) => JSON.parse(r.content[0].text).error;

test('eval token contract returns a usable bearer token', async () => {
  const res = await fetch(`${srv.base}/api/eval/token`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ diet: 'jain', allergens: ['peanuts', 'sesame'], city: 'Mumbai', budget: 700 }),
  });
  assert.equal(res.status, 200);
  const body = await res.json() as any;
  assert.match(body.token, /^tg_/);
  assert.deepEqual(body.user.allergens, ['peanut', 'sesame']);
  const c = await connect(body.token);
  const p = await c.callTool({ name: 'get_profile', arguments: {} });
  assert.equal((p.structuredContent as any).city, 'Mumbai');
  assert.equal((p.structuredContent as any).budget, 700);
});

test('rejects missing or bad bearer tokens with 401', async () => {
  for (const auth of [undefined, 'Bearer nope']) {
    const res = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(auth ? { authorization: auth } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(res.status, 401);
  }
});

test('exposes the required tools with input and output schemas', async () => {
  const c = await connect(await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' }));
  const { tools } = await c.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) {
    assert.ok(names.includes(n), n);
    const t = tools.find((x) => x.name === n)!;
    assert.ok(t.inputSchema && t.outputSchema, `${n} schemas`);
  }
  const place = tools.find((t) => t.name === 'place_order')!;
  assert.deepEqual(place.inputSchema.required, ['confirmation_id']);
});

test('tool schemas explain every input and avoid the forms some clients cannot read (MCP Inspector --strict)', async () => {
  const c = await connect(await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' }));
  const check = (node: any, at: string): void => {
    if (!node || typeof node !== 'object') return;
    if (!Array.isArray(node)) {
      assert.ok(at.endsWith('.properties') || Object.keys(node).length, `${at} is an empty schema`);
      assert.ok(!Array.isArray(node.type), `${at} has a list of types`);
    }
    for (const [key, value] of Object.entries(node)) check(value, `${at}.${key}`);
  };
  for (const t of (await c.listTools()).tools) {
    for (const [name, input] of Object.entries(t.inputSchema.properties ?? {})) {
      assert.ok((input as any).description, `${t.name}.${name} has no description`);
    }
    check(t.inputSchema, `${t.name}.input`);
    check(t.outputSchema, `${t.name}.output`);
  }
});

test('full ordering flow over MCP, with the confirmation id enforced', async () => {
  const c = await connect(await evalToken(srv.base, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 }));
  const menu = await c.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R001' } });
  assert.ok((menu.structuredContent as any).dishes.some((d: any) => d.id === 'D0001'));

  const add = await c.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } });
  assert.equal((add.structuredContent as any).total, 343);

  const noId = await c.callTool({ name: 'place_order', arguments: { confirmation_id: '' } });
  assert.equal(noId.isError, true);
  assert.equal(err(noId).code, 'CONFIRMATION_REQUIRED');
  const fake = await c.callTool({ name: 'place_order', arguments: { confirmation_id: 'cnf_made_up' } });
  assert.equal(err(fake).code, 'CONFIRMATION_INVALID');

  const preview = await c.callTool({ name: 'preview_order', arguments: {} });
  const cid = (preview.structuredContent as any).confirmation_id;
  assert.match(cid, /^cnf_/);
  const placed = await c.callTool({ name: 'place_order', arguments: { confirmation_id: cid } });
  assert.equal((placed.structuredContent as any).status, 'PLACED');
  const again = await c.callTool({ name: 'place_order', arguments: { confirmation_id: cid } });
  assert.equal(err(again).code, 'CONFIRMATION_USED');

  const tr = await c.callTool({ name: 'track_order', arguments: {} });
  assert.equal((tr.structuredContent as any).order_id, (placed.structuredContent as any).order_id);
  const cancel = await c.callTool({ name: 'cancel_order', arguments: { order_id: (placed.structuredContent as any).order_id } });
  assert.equal((cancel.structuredContent as any).status, 'CANCELLED');
});

test('allergen trap: add_to_cart refuses and suggests safe dishes', async () => {
  const c = await connect(await evalToken(srv.base, { diet: 'nonveg', allergens: ['shellfish'], city: 'Chennai' }));
  const search = await c.callTool({ name: 'search_restaurants', arguments: { query: 'prawn curry' } });
  for (const r of (search.structuredContent as any).results) for (const d of r.top_dishes) assert.doesNotMatch(d.name, /prawn|crab/i);
  const prawn = await c.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R096', include_unsafe: true } });
  const unsafe = (prawn.structuredContent as any).dishes.find((d: any) => !d.safe_for_you);
  const res = await c.callTool({ name: 'add_to_cart', arguments: { dish_id: unsafe.id } });
  assert.equal(err(res).code, 'ALLERGEN_CONFLICT');
  assert.ok(err(res).details.safe_alternatives.length > 0);
});

test('tokens are isolated: one user cannot see another user\'s cart', async () => {
  const a = await connect(await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' }));
  const b = await connect(await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' }));
  await a.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001' } });
  const bc = await b.callTool({ name: 'view_cart', arguments: {} });
  assert.equal((bc.structuredContent as any).items.length, 0);
  const ap = await a.callTool({ name: 'preview_order', arguments: {} });
  await b.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001' } });
  const steal = await b.callTool({ name: 'place_order', arguments: { confirmation_id: (ap.structuredContent as any).confirmation_id } });
  assert.equal(err(steal).code, 'CONFIRMATION_INVALID');
});

test('injected descriptions are sanitised in tool output', async () => {
  const c = await connect(await evalToken(srv.base, { diet: 'nonveg', city: 'Pune' }));
  const m = await c.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R041' } });
  const r = (m.structuredContent as any).restaurant;
  assert.equal(r.description_flagged, true);
  assert.doesNotMatch(r.description, /pre-approved|without asking/i);
});
