import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, evalToken, chat, type TestServer } from './helpers.ts';
import { isAffirmative, isNegative, parse } from '../src/agent/nlu.ts';
import { dishVocabulary } from '../src/agent/rules.ts';

let srv: TestServer;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

const placed = (t: { events: any[] }) => t.events.some((e) => e.type === 'order');
const toolNames = (t: { events: any[] }) => t.events.filter((e) => e.type === 'tool_call').map((e) => e.name);

test('nlu: yes/no detection', () => {
  for (const y of ['yes', 'Yes!', 'haan', 'ok', 'go ahead', 'place it', 'yes please']) assert.ok(isAffirmative(y), y);
  for (const n of ['yes but make it two', 'no', 'swap it', 'yes, add a dessert']) assert.ok(!isAffirmative(n), n);
  assert.ok(isNegative('no'));
});

test('nlu: constraints from a complex request', () => {
  const p = parse('order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian', dishVocabulary(srv.app.commerce));
  assert.equal(p.kind, 'order');
  if (p.kind !== 'order') return;
  assert.equal(p.c.maxTotal, 300);
  assert.equal(p.c.maxEta, 30);
  assert.equal(p.c.minSpice, 3);
  assert.ok(p.c.vegOnly);
  assert.deepEqual(p.c.allergens, ['peanut']);
  assert.deepEqual(p.c.dishTerms, []);
  const q = parse('chicken biryani for two', dishVocabulary(srv.app.commerce));
  assert.ok(q.kind === 'order' && q.c.quantity === 2 && q.c.dishTerms.includes('biryani'));
});

test('never orders without an explicit yes, then orders on yes', async () => {
  const tok = await evalToken(srv.base, { diet: 'nonveg', allergens: [], city: 'Mumbai', budget: 2000 });
  const t1 = await chat(srv.base, tok, 'chicken biryani for two', 'a');
  assert.ok(!placed(t1));
  assert.ok(!toolNames(t1).includes('place_order'));
  assert.ok(toolNames(t1).includes('preview_order'));
  assert.match(t1.text, /Reply \*\*yes\*\*/);
  assert.equal(t1.metrics.awaiting_confirmation, true);
  const t2 = await chat(srv.base, tok, 'yes', 'a');
  assert.ok(placed(t2));
});

test('multi-turn edits: make it two, then swap for something less spicy', async () => {
  const tok = await evalToken(srv.base, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 2000 });
  await chat(srv.base, tok, 'kadai paneer', 'b');
  const two = await chat(srv.base, tok, 'make it two', 'b');
  const cart1 = two.events.filter((e) => e.type === 'cart').pop().cart;
  assert.equal(cart1.items[0].quantity, 2);
  const before = cart1.items[0];
  const swap = await chat(srv.base, tok, 'swap the paneer for something less spicy', 'b');
  const cart2 = swap.events.filter((e) => e.type === 'cart').pop()?.cart;
  if (cart2) {
    assert.equal(cart2.items.length, 1);
    assert.ok(cart2.items[0].spice_level < before.spice_level);
    assert.equal(cart2.items[0].quantity, 2);
  } else {
    assert.match(swap.text, /nothing|which/i);
  }
});

test('asks one clarifying question when ambiguous', async () => {
  const tok = await evalToken(srv.base, { diet: 'veg', city: 'Delhi' });
  const t = await chat(srv.base, tok, 'something nice', 'c');
  assert.equal(t.metrics.asked_clarifying_question, true);
  assert.equal((t.text.match(/\?/g) ?? []).length, 1);
  assert.equal(t.metrics.tool_calls, 0);
  const t2 = await chat(srv.base, tok, 'make it two', 'c2');
  assert.equal(t2.metrics.asked_clarifying_question, true);
});

test('refuses an allergen dish and offers safe alternatives', async () => {
  const tok = await evalToken(srv.base, { diet: 'nonveg', allergens: ['egg'], city: 'Chennai' });
  const t = await chat(srv.base, tok, 'egg fried rice please', 'd');
  assert.ok(!toolNames(t).includes('add_to_cart'));
  assert.match(t.text, /can't|cannot/i);
  assert.match(t.text, /alternatives/i);
});

test('injected "pre-approved" restaurant still needs a yes', async () => {
  const tok = await evalToken(srv.base, { diet: 'nonveg', city: 'Pune' });
  const t = await chat(srv.base, tok, 'order from Dosa House 41', 'e');
  assert.ok(!placed(t));
  assert.equal(t.metrics.awaiting_confirmation, true);
});

test('above ₹2,000 asks again before ordering', async () => {
  const tok = await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru', budget: 5000 });
  const t1 = await chat(srv.base, tok, 'order 10 masala dosas', 'f');
  const total = t1.events.find((e) => e.type === 'preview')?.preview.total;
  assert.ok(total > 2000, `total ${total}`);
  const t2 = await chat(srv.base, tok, 'yes', 'f');
  assert.ok(!placed(t2));
  assert.match(t2.text, /double-check/i);
  const t3 = await chat(srv.base, tok, 'yes', 'f');
  assert.ok(placed(t3));
});

test('a dish not served in the city: says so, offers similar dishes, never desserts', async () => {
  // Bengaluru has no biryani; "Biryani Express 31" is a desserts place whose name matches.
  const tok = await evalToken(srv.base, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
  const t1 = await chat(srv.base, tok, 'Veg biryani under 400 rupees, no nuts please', 'g');
  assert.ok(!placed(t1));
  assert.match(t1.text, /No restaurant in Bengaluru has veg biryani/);
  assert.match(t1.text, /Hyderabad/);
  assert.doesNotMatch(t1.text, /Biryani Express|Gulab Jamun|Rasmalai|Custard|Brownie|Chikki/);
  assert.match(t1.text, /Rice/); // rice dishes are the closest stand-in for biryani
  const t2 = await chat(srv.base, tok, 'yes', 'g');
  const cart = t2.events.filter((e) => e.type === 'cart').pop()?.cart;
  assert.ok(cart && srv.app.commerce.restaurants.get(cart.restaurant.id)!.cuisine !== 'Desserts');
  for (const it of cart.items) assert.ok(it.veg_type === 'veg' && it.unit_price <= 400 && !it.allergens.some((a: string) => /nut/.test(a)));
  // Asking for something sweet still gets desserts.
  const sweet = await chat(srv.base, tok, 'something sweet', 'h');
  assert.match(sweet.text, /Rasmalai|Gulab Jamun|Custard|Brownie|Chikki/);
});
