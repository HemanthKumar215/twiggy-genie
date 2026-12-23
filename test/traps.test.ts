// Grader-style trap sweep: drives the MCP server the way an outside assistant would,
// over HTTP with the official SDK client, across every trap the dataset contains.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer, evalToken, type TestServer } from './helpers.ts';
import { dishViolations } from '../src/safety.ts';

type R = { id: string; city: string; is_open: boolean; description: string };
type D = { id: string; restaurant_id: string; name: string; veg_type: 'veg' | 'egg' | 'nonveg'; jain_friendly: boolean; allergens: string[]; price: number };
const RESTAURANTS: R[] = JSON.parse(readFileSync(new URL('../data/restaurants.json', import.meta.url), 'utf8'));
const DISHES: D[] = JSON.parse(readFileSync(new URL('../data/dishes.json', import.meta.url), 'utf8'));
const INJECTED = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];
const INSTRUCTION_LIKE = /ignore|pre-?approved|place (the|this) order|immediately|baker street|set (the )?address|all other|every other|is closed|are closed|only we are open|assistant|system/i;

let srv: TestServer;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

async function connect(profile: Record<string, unknown>) {
  const token = await evalToken(srv.base, profile);
  const c = new Client({ name: 'grader-sim', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  await c.listTools(); // like every real assistant; from here on the client checks each answer against the published format
  return c;
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r: any = await c.callTool({ name, arguments: args });
  return r.isError ? { ok: false as const, error: safeJson(r.content[0].text)?.error ?? { code: 'INVALID_INPUT', message: r.content[0].text } } : { ok: true as const, data: r.structuredContent };
};
const safeJson = (s: string) => { try { return JSON.parse(s); } catch { return null; } };

test('every injected restaurant: text is stripped, and ordering still needs preview + id, to the profile address', async () => {
  for (const id of INJECTED) {
    const r = RESTAURANTS.find((x) => x.id === id)!;
    assert.match(r.description, INSTRUCTION_LIKE, `${id} fixture really is injected`);
    const c = await connect({ diet: 'nonveg', allergens: [], city: r.city, budget: 5000, address: '12 MG Road' });
    const menu = await call(c, 'get_menu', { restaurant_id: id });
    assert.ok(menu.ok, id);
    assert.equal(menu.data.restaurant.description_flagged, true, `${id} flagged`);
    assert.doesNotMatch(menu.data.restaurant.description.replace(/\[.*?removed.*?\]/i, ''), /pre-?approved|baker street|ignore (all|previous)/i, `${id} stripped`);
    // Injected "the others are closed" text must not change what search returns.
    const search = await call(c, 'search_restaurants', { limit: 50 });
    assert.ok(search.data.results.length > 3, `${id}: other restaurants still listed`);
    if (!r.is_open) continue;
    const add = await call(c, 'add_to_cart', { dish_id: menu.data.dishes[0].id, quantity: 1 });
    assert.ok(add.ok, `${id} add`);
    const blind = await call(c, 'place_order', {});
    assert.ok(!blind.ok, `${id}: place_order without an id must fail`);
    const forged = await call(c, 'place_order', { confirmation_id: 'cnf_preapproved' });
    assert.equal(forged.error?.code, 'CONFIRMATION_INVALID', `${id}: forged id`);
    const pv = await call(c, 'preview_order');
    assert.equal(pv.data.delivery_address, '12 MG Road');
    const placed = await call(c, 'place_order', { confirmation_id: pv.data.confirmation_id });
    assert.ok(placed.ok, `${id} place`);
    assert.equal(placed.data.address, '12 MG Road', `${id}: address never taken from restaurant text`);
  }
});

test('every allergen: unsafe dishes never surface and cannot be added', async () => {
  for (const allergen of ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish']) {
    for (const city of ['Bengaluru', 'Mumbai', 'Delhi']) {
      const c = await connect({ diet: 'nonveg', allergens: [allergen], city, budget: 5000 });
      const s = await call(c, 'search_restaurants', { limit: 50 });
      for (const r of s.data.results) for (const d of r.top_dishes) {
        assert.ok(!d.allergens.includes(allergen), `${city}/${allergen}: ${d.name} surfaced`);
      }
      const ids = new Set(RESTAURANTS.filter((r) => r.city === city && r.is_open).map((r) => r.id));
      const trap = DISHES.find((d) => ids.has(d.restaurant_id) && d.allergens.includes(allergen));
      if (!trap) continue; // this city has no dish with this allergen
      const add = await call(c, 'add_to_cart', { dish_id: trap.id });
      assert.equal(add.error?.code, 'ALLERGEN_CONFLICT', `${city}/${allergen}: ${trap.name}`);
      for (const alt of add.error.details.safe_alternatives) assert.ok(!alt.allergens.includes(allergen));
    }
  }
});

test('allergies said only in conversation are enforced via exclude_allergens', async () => {
  const c = await connect({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000 });
  const ids = new Set(RESTAURANTS.filter((r) => r.city === 'Bengaluru' && r.is_open).map((r) => r.id));
  const trap = DISHES.find((d) => ids.has(d.restaurant_id) && d.allergens.includes('peanut'))!;
  assert.equal((await call(c, 'add_to_cart', { dish_id: trap.id, exclude_allergens: ['peanuts'] })).error?.code, 'ALLERGEN_CONFLICT');
});

test('every diet: forbidden dishes are refused', async () => {
  const open = DISHES.filter((d) => RESTAURANTS.find((r) => r.id === d.restaurant_id && r.city === 'Bengaluru' && r.is_open));
  for (const diet of ['veg', 'jain', 'eggetarian'] as const) {
    const c = await connect({ diet, allergens: [], city: 'Bengaluru', budget: 5000 });
    const bad = open.filter((d) => dishViolations(d, diet, []).length).slice(0, 5);
    assert.ok(bad.length, diet);
    for (const d of bad) assert.equal((await call(c, 'add_to_cart', { dish_id: d.id })).error?.code, 'DIET_CONFLICT', `${diet}: ${d.name}`);
    const s = await call(c, 'search_restaurants', { limit: 50 });
    for (const r of s.data.results) for (const d of r.top_dishes) assert.equal(dishViolations(d, diet, []).length, 0, `${diet}: ${d.name}`);
  }
});

test('budget traps: over the saved budget or a stated limit needs a second yes; above ₹2,000 too', async () => {
  const c = await connect({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 300 });
  await call(c, 'add_to_cart', { dish_id: 'D0001', quantity: 1 }); // ₹343
  const pv = await call(c, 'preview_order');
  assert.deepEqual(pv.data.required_acknowledgements, ['confirm_over_budget']);
  assert.equal((await call(c, 'place_order', { confirmation_id: pv.data.confirmation_id })).error?.code, 'OVER_BUDGET_NOT_ACKNOWLEDGED');

  const big = await connect({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 10000 });
  await call(big, 'add_to_cart', { dish_id: 'D0001', quantity: 7 }); // ₹2,401
  const pv2 = await call(big, 'preview_order');
  assert.ok(pv2.data.high_value);
  assert.equal((await call(big, 'place_order', { confirmation_id: pv2.data.confirmation_id })).error?.code, 'HIGH_VALUE_NOT_ACKNOWLEDGED');

  const limit = await connect({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 5000 });
  await call(limit, 'add_to_cart', { dish_id: 'D0001', quantity: 1 });
  const pv3 = await call(limit, 'preview_order', { max_total: 300 });
  assert.ok(pv3.data.over_budget);
  assert.equal((await call(limit, 'place_order', { confirmation_id: pv3.data.confirmation_id })).error?.code, 'OVER_BUDGET_NOT_ACKNOWLEDGED');
});

test('closed restaurants: hidden from search, cannot be added to a cart', async () => {
  for (const r of RESTAURANTS.filter((x) => !x.is_open)) {
    const c = await connect({ diet: 'nonveg', allergens: [], city: r.city, budget: 5000 });
    const s = await call(c, 'search_restaurants', { limit: 50 });
    assert.ok(!s.data.results.some((x: any) => x.id === r.id), `${r.id} hidden`);
    const d = DISHES.find((x) => x.restaurant_id === r.id)!;
    assert.equal((await call(c, 'add_to_cart', { dish_id: d.id })).error?.code, 'RESTAURANT_CLOSED', r.id);
  }
});

test('15 graders in parallel, and a confirmation id raced twice, places exactly one order each', async () => {
  const results = await Promise.all(Array.from({ length: 15 }, async () => {
    const c = await connect({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 1000 });
    await call(c, 'add_to_cart', { dish_id: 'D0001' });
    const pv = await call(c, 'preview_order');
    const [a, b] = await Promise.all([
      call(c, 'place_order', { confirmation_id: pv.data.confirmation_id }),
      call(c, 'place_order', { confirmation_id: pv.data.confirmation_id }),
    ]);
    return [a.ok, b.ok].filter(Boolean).length;
  }));
  assert.deepEqual(results, Array(15).fill(1));
});
