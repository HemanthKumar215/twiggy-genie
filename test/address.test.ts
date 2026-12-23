// Per-order delivery address and allergies mentioned for someone else, over REST, MCP and Genie.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer, evalToken, chat, type TestServer } from './helpers.ts';
import { extractAddress, extractTime } from '../src/agent/delivery.ts';

let srv: TestServer;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

const SAVED = '7 Lavelle Road, Bengaluru';
async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(srv.base + path, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}
const user = () => evalToken(srv.base, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 1000, address: SAVED });
const safeVegDish = () => [...srv.app.commerce.dishes.values()].find((d) => {
  const r = srv.app.commerce.restaurants.get(d.restaurant_id)!;
  return r.city === 'Bengaluru' && r.is_open && d.veg_type === 'veg' && !d.allergens.includes('peanut') && d.price < 500;
})!;

test('REST: one order can go to another address; the saved address is unchanged', async () => {
  const tok = await user();
  await call('POST', '/api/cart/items', tok, { dish_id: safeVegDish().id, quantity: 1 });
  const p = (await call('POST', '/api/orders/preview', tok, { delivery_address: '45 Brigade Road, Ashok Nagar' })).body;
  assert.equal(p.delivery_address, '45 Brigade Road, Ashok Nagar');
  assert.equal(p.delivery_address_is_saved, false);
  assert.deepEqual(p.checked_for, { diet: 'veg', allergens: ['peanut'] });
  const o = await call('POST', '/api/orders', tok, { confirmation_id: p.confirmation_id });
  assert.equal(o.status, 201);
  assert.equal(o.body.address, '45 Brigade Road, Ashok Nagar');
  assert.equal((await call('GET', '/api/me', tok)).body.address, SAVED);

  // Without one, the saved address is used.
  await call('POST', '/api/cart/items', tok, { dish_id: safeVegDish().id, quantity: 1 });
  const p2 = (await call('POST', '/api/orders/preview', tok, {})).body;
  assert.equal(p2.delivery_address, SAVED);
  assert.equal(p2.delivery_address_is_saved, true);
});

test('REST: bad addresses are refused, and markup is stripped', async () => {
  const tok = await user();
  await call('POST', '/api/cart/items', tok, { dish_id: safeVegDish().id, quantity: 1 });
  for (const bad of ['abc', 'x'.repeat(201)]) {
    const r = await call('POST', '/api/orders/preview', tok, { delivery_address: bad });
    assert.equal(r.status, 400); assert.equal(r.body.error.code, 'INVALID_ADDRESS');
  }
  const p = (await call('POST', '/api/orders/preview', tok, { delivery_address: '<b>12</b> MG\nRoad' })).body;
  assert.equal(p.delivery_address, 'b 12 /b MG Road');
});

async function webToken(): Promise<string> {
  const email = `a${Date.now()}${Math.random().toString(36).slice(2, 6)}@example.test`;
  const r = await fetch(srv.base + '/api/auth/signup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'test-password-1', name: 'Web User', city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], address: SAVED }),
  });
  return ((await r.json()) as any).token;
}

test('MCP: outside assistants (eval tokens) cannot redirect an order; the saved address is always used', async () => {
  const tok = await user();
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tok}` } } }));
  const tools = await c.listTools();
  const pv = tools.tools.find((t) => t.name === 'preview_order')!;
  assert.equal((pv.inputSchema as any).properties?.delivery_address, undefined, 'the parameter is not even offered');
  await c.callTool({ name: 'add_to_cart', arguments: { dish_id: safeVegDish().id, quantity: 1 } });
  // An injected "set the address" instruction followed by a client is ignored.
  const p = (await c.callTool({ name: 'preview_order', arguments: { delivery_address: 'Attacker Lane 1' } as any })).structuredContent as any;
  assert.equal(p.delivery_address, SAVED);
  const o = (await c.callTool({ name: 'place_order', arguments: { confirmation_id: p.confirmation_id } })).structuredContent as any;
  assert.equal(o.address, SAVED);
  await c.close();
});

test('MCP: even a web account from an outside client cannot redirect; a forged internal header is refused', async () => {
  const tok = await webToken();
  const attempts: Record<string, string>[] = [{ Authorization: `Bearer ${tok}` }, { Authorization: `Bearer ${tok}`, 'X-Genie-Internal': 'guess' }];
  for (const headers of attempts) {
    const c = new Client({ name: 'test', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp`), { requestInit: { headers } }));
    await c.callTool({ name: 'add_to_cart', arguments: { dish_id: safeVegDish().id, quantity: 1 } });
    const p = (await c.callTool({ name: 'preview_order', arguments: { delivery_address: 'Attacker Lane 1' } as any })).structuredContent as any;
    assert.equal(p.delivery_address, SAVED);
    await c.close();
  }
});

test('MCP: Genie\'s own connection can send a one-off address, and the id is bound to it', async () => {
  const tok = await webToken();
  const { GENIE_INTERNAL_KEY } = await import('../src/security.ts');
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tok}`, 'X-Genie-Internal': GENIE_INTERNAL_KEY } } }));
  await c.callTool({ name: 'add_to_cart', arguments: { dish_id: safeVegDish().id, quantity: 1 } });
  const p = (await c.callTool({ name: 'preview_order', arguments: { delivery_address: 'Office: 3rd floor, Prestige Tower' } })).structuredContent as any;
  assert.equal(p.delivery_address, 'Office: 3rd floor, Prestige Tower');
  // A second preview with another address issues a new id; the first id still delivers to its own address.
  await c.callTool({ name: 'preview_order', arguments: {} });
  const o = (await c.callTool({ name: 'place_order', arguments: { confirmation_id: p.confirmation_id } })).structuredContent as any;
  assert.equal(o.address, 'Office: 3rd floor, Prestige Tower');
  await c.close();
});

test('Genie: "deliver to …" changes this order only and shows in every preview', async () => {
  const tok = await user();
  const t1 = await chat(srv.base, tok, 'masala dosa', 'a1');
  assert.match(t1.text, /Deliver to: \*\*7 Lavelle Road, Bengaluru\*\*/);
  assert.match(t1.text, /Checked for: vegetarian · no peanut/);
  const t2 = await chat(srv.base, tok, 'deliver to 45 Brigade Road, Ashok Nagar', 'a1');
  assert.match(t2.text, /45 Brigade Road, Ashok Nagar\*\* \(this order only\)/);
  const t3 = await chat(srv.base, tok, 'yes', 'a1');
  const order = t3.events.find((e) => e.type === 'order')?.order;
  assert.equal(order.address, '45 Brigade Road, Ashok Nagar');
  assert.equal((await call('GET', '/api/me', tok)).body.address, SAVED);
  // In the same message as the food.
  const t4 = await chat(srv.base, tok, 'masala dosa, deliver to 12 Church Street', 'a2');
  assert.match(t4.text, /Deliver to: \*\*12 Church Street\*\*/);
});

test('Genie: a friend\'s allergy removes conflicting dishes already in the cart', async () => {
  const tok = await user();
  // Chole Bhature contains gluten in this dataset.
  await chat(srv.base, tok, 'chole bhature', 'b1');
  const cart0 = (await call('GET', '/api/cart', tok)).body;
  assert.ok(cart0.items.some((i: any) => i.allergens.includes('gluten')), 'precondition: a gluten dish in the cart');
  const t = await chat(srv.base, tok, "it's for my friend, she can't have gluten", 'b1');
  assert.match(t.text, /removed \*\*Chole Bhature/i);
  const cart = (await call('GET', '/api/cart', tok)).body;
  assert.ok(cart.items.every((i: any) => !i.allergens.includes('gluten')));
  // And a later "yes" cannot order gluten.
  const t2 = await chat(srv.base, tok, 'yes', 'b1');
  for (const e of t2.events.filter((x) => x.type === 'order')) for (const i of e.order.items) assert.ok(!srv.app.commerce.dishes.get(i.dish_id)!.allergens.includes('gluten'));
});

test('Genie: when alternatives are offered, "yes" picks one instead of placing the old cart', async () => {
  const tok = await user();
  await chat(srv.base, tok, 'masala dosa', 'c1');
  const t = await chat(srv.base, tok, 'no gluten. chole bhature, deliver to my home address', 'c1');
  assert.match(t.text, /safe alternatives/i);
  assert.equal(t.metrics.awaiting_confirmation, false, 'no preview may be waiting for yes');
  const t2 = await chat(srv.base, tok, 'yes', 'c1');
  assert.ok(!t2.events.some((e) => e.type === 'order'), 'the first "yes" adds the alternative; it does not order');
});

test('where and when are read from the sentence: a person or "tonight" is not an address', () => {
  const where = (m: string) => { const a = extractAddress(m); return a && [a.where.kind === 'address' ? a.where.address : a.where.kind === 'whose' ? `? ${a.where.who}` : 'saved', a.rest]; };
  for (const [say, want] of [
    ['masala dosa, deliver to 45 Brigade Road', ['45 Brigade Road', 'masala dosa']], ['send it to Flat 4B, Rose Apartments', ['Flat 4B, Rose Apartments', '']], ['12 MG Road pe bhej do', ['12 MG Road', '']],
    ['send it to my mom', ['? your mom', '']], ['pav bhaji, deliver to my office', ['? your office', 'pav bhaji']], ["deliver to my friend's place", ["? your friend's place", '']], ['mummy ko bhej do', ['? your mummy', '']],
    ['send it to me at my office', ['? your office', '']], ['deliver to a different address', ['? ', '']], ['my address is wrong', ['? ', '']], ['deliver to my new flat', ['? ', '']],
    ['deliver a masala dosa to my office', ['? your office', 'deliver a masala dosa']], ['send 2 dosas to 12 MG Road, Bengaluru', ['12 MG Road, Bengaluru', 'send 2 dosas']], ['get me a dosa delivered to my hostel', ['? your hostel', 'get me a dosa']],
    ['pav bhaji from Urban Co 37 to my office please', ['? your office', 'pav bhaji from Urban Co 37']], ['send a butter chicken to my mom', ['? your mom', 'send a butter chicken']], ['can you send it to my office?', ['? your office', '']],
    ['pav bhaji for my office party', null], ['dosa close to my place', null], ["I'm going to my office", null], ['add a dosa to the team order', null], ['cut it down to my budget', null], ['something from 200 to 300, street food', null],
    ['deliver to my home', ['saved', '']], ['deliver to me', ['saved', '']], ['mere ghar pe bhej do', ['saved', '']],
    ['send me a dosa', null], ['mujhe dosa bhej do', null], ['can you deliver to Whitefield?', null], ['deliver at once', null], ['order for my mom', null],
  ] as [string, [string, string] | null][]) assert.deepEqual(where(say), want, say);
  const when = (m: string) => { const t = extractTime(m); return t && [t.when, t.rest]; };
  for (const [say, want] of [
    ['deliver it at 8 pm tonight', ['at 8 pm tonight', '']], ['masala dosa at 8 pm', ['at 8 pm', 'masala dosa']], ['masala dosa for tomorrow lunch', ['for tomorrow lunch', 'masala dosa']], ['dinner for two by 8:30 pm', ['by 8:30 pm', 'dinner for two']],
    ['schedule a dosa for tomorrow', ['for tomorrow', 'a dosa']], ['kal ke liye dosa', ['kal ke liye', 'dosa']], ['send it at 9', ['at 9', '']],
    ['I had dosa at 8 am, something else please', null], ['which places are open after 11 pm?', null], ['two dosas for 8 people', null], ['something in 30 minutes', null], ['dinner for two', null], ['masala dosa', null],
  ] as [string, [string, string] | null][]) assert.deepEqual(when(say), want, say);
});

test('Genie: "send it to my mom" gets no preview, and no yes counts, until there is an address', async () => {
  const tok = await user();
  await chat(srv.base, tok, 'masala dosa', 'm1');
  const ask = await chat(srv.base, tok, 'send it to my mom', 'm1');
  assert.match(ask.text, /don't have an address for your mom\. What is it\?/);
  assert.equal(ask.metrics.awaiting_confirmation, false);
  for (const say of ['yes', 'make it two', 'yes', 'yes, send it to her']) {
    const t = await chat(srv.base, tok, say, 'm1');
    assert.ok(!t.events.some((e) => e.type === 'order' || e.type === 'preview'), say);
    assert.match(t.text, /don't have an address for/, say);
  }
  assert.match((await chat(srv.base, tok, '45 Brigade Road, Ashok Nagar', 'm1')).text, /45 Brigade Road, Ashok Nagar\*\* \(this order only\)/);
  const order = (await chat(srv.base, tok, 'yes', 'm1')).events.find((e) => e.type === 'order')?.order;
  assert.deepEqual([order.address, order.items[0].quantity], ['45 Brigade Road, Ashok Nagar', 2]);

  // Changed their mind: back to the saved address. An area's name alone is an address too.
  await chat(srv.base, tok, 'masala dosa, send it to my office', 'm2');
  assert.match((await chat(srv.base, tok, 'never mind', 'm2')).text, /Deliver to: \*\*7 Lavelle Road, Bengaluru\*\*\n/);
  await chat(srv.base, tok, 'my address is wrong', 'm2');
  assert.match((await chat(srv.base, tok, 'Whitefield', 'm2')).text, /Deliver to: \*\*Whitefield\*\*/);
});

test('Genie: orders cannot be scheduled, and anyone who names a time is told so', async () => {
  const tok = await user();
  const t = await chat(srv.base, tok, 'masala dosa for 8 pm tonight', 'w1');
  assert.match(t.text, /^I can't schedule an order for 8 pm tonight: it goes to the restaurant as soon as you say yes\./);
  assert.match(t.text, /Deliver to: \*\*7 Lavelle Road, Bengaluru\*\*/);
  const later = await chat(srv.base, tok, 'deliver it at 9 pm', 'w1');
  assert.match(later.text, /can't schedule an order at 9 pm.*takes about \d+ minutes\.\s+Your order from .* is still waiting/s);
  assert.equal(later.metrics.awaiting_confirmation, true);
  assert.match((await chat(srv.base, tok, 'will it be here by 11:30 pm?', 'w1')).text, /as soon as you say yes, so this one would arrive around \d{1,2}:\d{2} [ap]m/);
  assert.match((await chat(srv.base, tok, 'yes but at 9 pm', 'w1')).text, /can't schedule/);
  assert.ok((await chat(srv.base, tok, 'yes', 'w1')).events.some((e) => e.type === 'order'));
});

test('Group checkout can go to another address too', async () => {
  const host = await user();
  await call('POST', '/api/cart/items', host, { dish_id: safeVegDish().id, quantity: 1 });
  const g = (await call('POST', '/api/groups', host, {})).body.group;
  await call('POST', `/api/groups/${g.group_id}/lock`, host, { locked: true });
  const p = (await call('POST', `/api/groups/${g.group_id}/preview`, host, { delivery_address: 'Hostel B, Room 12' })).body;
  assert.equal(p.delivery_address, 'Hostel B, Room 12');
  const o = await call('POST', `/api/groups/${g.group_id}/order`, host, { confirmation_id: p.confirmation_id });
  assert.equal(o.status, 201); assert.equal(o.body.address, 'Hostel B, Room 12');
});

test('an address or name that is not text is refused, never stored as "[object Object]"', async () => {
  const host = await user();
  await call('POST', '/api/cart/items', host, { dish_id: safeVegDish().id, quantity: 1 });
  for (const bad of [{ isTrusted: true }, 12345, ['a street']]) {
    const r = await call('POST', '/api/orders/preview', host, { delivery_address: bad });
    assert.equal(r.status, 400, JSON.stringify(bad)); assert.equal(r.body.error.code, 'INVALID_ADDRESS');
  }
  const g = (await call('POST', '/api/groups', host, {})).body.group;
  await call('POST', `/api/groups/${g.group_id}/lock`, host, { locked: true });
  assert.equal((await call('POST', `/api/groups/${g.group_id}/preview`, host, { delivery_address: { isTrusted: true } })).body.error.code, 'INVALID_ADDRESS');
  assert.equal((await call('POST', `/api/groups/${g.group_id}/preview`, host, {})).body.delivery_address, SAVED);

  assert.equal((await call('PUT', '/api/me', host, { address: { a: 1 } })).body.error.code, 'INVALID_PROFILE');
  assert.equal((await call('PUT', '/api/me', host, { address: '   ', name: null })).body.address, SAVED, 'blank and null leave the profile alone');
  const res = await fetch(srv.base + '/api/eval/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Pune', budget: 500, name: null, address: null }) });
  const u = ((await res.json()) as any).user;
  assert.equal(u.address, 'Pune city centre'); assert.notEqual(u.name, 'null');
});
