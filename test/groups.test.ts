// Group orders over HTTP: sharing, joining as a guest, per-person guardrails, and checkout
// through the same single-use confirmation ids as personal orders.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, evalToken, type TestServer } from './helpers.ts';

let srv: TestServer;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(srv.base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

/** An open Bengaluru restaurant with a veg, peanut-free dish, a non-veg dish and a peanut dish. */
function pickRestaurant() {
  const c = srv.app.commerce;
  for (const r of c.restaurants.values()) {
    if (r.city !== 'Bengaluru' || !r.is_open) continue;
    const menu = c.dishesByRestaurant.get(r.id) ?? [];
    const veg = menu.filter((d) => d.veg_type === 'veg' && !d.allergens.includes('peanut') && !d.allergens.includes('dairy'));
    const nonveg = menu.find((d) => d.veg_type === 'nonveg');
    const peanut = menu.find((d) => d.veg_type === 'veg' && d.allergens.includes('peanut'));
    if (veg.length >= 2 && nonveg && peanut) return { r, veg, nonveg, peanut };
  }
  throw new Error('no suitable restaurant in the dataset');
}

async function newGroup(hostProfile: Record<string, unknown> = {}) {
  const pick = pickRestaurant();
  const host = await evalToken(srv.base, { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 1500, name: 'Asha Rao', ...hostProfile });
  assert.equal((await call('POST', '/api/cart/items', host, { dish_id: pick.nonveg.id, quantity: 1 })).status, 200);
  const created = await call('POST', '/api/groups', host, {});
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return { pick, host, code: created.body.invite_code as string, id: created.body.group.group_id as string, created: created.body };
}

async function joinAsGuest(code: string, name: string, diet = 'veg', allergens: string[] = ['peanut']) {
  const r = await call('POST', '/api/groups/join', undefined, { code, name, diet, allergens });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as { token: string; group: any };
}

test('host starts a group from the cart; a guest joins, sees only safe dishes, and adds their own', async () => {
  const { pick, host, code, id, created } = await newGroup();
  assert.match(created.invite_url, /^\/\?join=/);
  assert.equal(created.group.items.length, 1, 'the host cart moved into the group');
  assert.equal((await call('GET', '/api/cart', host)).body.items.length, 0);

  // What a stranger with the link sees before joining: no ids, no profiles.
  const pre = await call('POST', '/api/groups/invite', undefined, { code });
  assert.equal(pre.status, 200);
  assert.deepEqual(Object.keys(pre.body).sort(), ['host_name', 'joinable', 'member_count', 'restaurant', 'status']);
  assert.equal(pre.body.host_name, 'Asha');

  const guest = await joinAsGuest(code, 'Ravi');
  assert.match(guest.token, /^tg_/);
  // The guest's menu never shows a dish they cannot eat.
  for (const d of guest.group.menu) assert.ok(d.veg_type === 'veg' && !d.allergens.includes('peanut'), d.name);

  // Guardrails are checked against the guest's own profile, not the host's.
  const meat = await call('PUT', `/api/groups/${id}/items`, guest.token, { dish_id: pick.nonveg.id, quantity: 1 });
  assert.equal(meat.status, 422); assert.equal(meat.body.error.code, 'DIET_CONFLICT');
  const nut = await call('PUT', `/api/groups/${id}/items`, guest.token, { dish_id: pick.peanut.id, quantity: 1 });
  assert.equal(nut.status, 422); assert.equal(nut.body.error.code, 'ALLERGEN_CONFLICT');
  const ok = await call('PUT', `/api/groups/${id}/items`, guest.token, { dish_id: pick.veg[0]!.id, quantity: 2 });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.items.length, 2);
  assert.deepEqual(ok.body.members.map((m: any) => m.name), ['Asha Rao', 'Ravi']);

  // Another restaurant's dish is refused.
  const other = [...srv.app.commerce.dishes.values()].find((d) => d.restaurant_id !== pick.r.id && d.veg_type === 'veg' && !d.allergens.includes('peanut'))!;
  assert.equal((await call('PUT', `/api/groups/${id}/items`, guest.token, { dish_id: other.id, quantity: 1 })).body.error.code, 'DIFFERENT_RESTAURANT');
});

test('only the host can lock, remove others\' items and check out; nobody edits a locked group', async () => {
  const { pick, host, code, id } = await newGroup();
  const guest = await joinAsGuest(code, 'Meera');
  await call('PUT', `/api/groups/${id}/items`, guest.token, { dish_id: pick.veg[0]!.id, quantity: 1 });

  assert.equal((await call('POST', `/api/groups/${id}/lock`, guest.token, { locked: true })).status, 403);
  assert.equal((await call('POST', `/api/groups/${id}/preview`, guest.token)).status, 403);
  const view = (await call('GET', `/api/groups/${id}`, host)).body;
  const guestLine = view.items.find((i: any) => !i.mine);
  const hostItem = view.items.find((i: any) => i.mine);
  const g2 = (await call('GET', `/api/groups/${id}`, guest.token)).body;
  assert.equal(g2.items.find((i: any) => !i.mine).owner_id, undefined, 'member ids are shown to the host only');
  // A guest cannot remove the host's line.
  assert.equal((await call('PUT', `/api/groups/${id}/items`, guest.token, { dish_id: hostItem.dish_id, quantity: 0, owner_id: 'anyone' })).status, 403);
  // ...but the host can remove the guest's line (and only remove, never add for them).
  assert.equal((await call('PUT', `/api/groups/${id}/items`, host, { dish_id: guestLine.dish_id, quantity: 5, owner_id: guestLine.owner_id })).status, 403);
  assert.equal((await call('PUT', `/api/groups/${id}/items`, host, { dish_id: guestLine.dish_id, quantity: 0, owner_id: guestLine.owner_id })).status, 200);
  await call('PUT', `/api/groups/${id}/items`, guest.token, { dish_id: pick.veg[1]!.id, quantity: 1 });

  // Checkout needs the group locked first.
  assert.equal((await call('POST', `/api/groups/${id}/preview`, host)).body.error.code, 'GROUP_NOT_LOCKED');
  assert.equal((await call('POST', `/api/groups/${id}/lock`, host, { locked: true })).body.status, 'locked');
  const late = await call('PUT', `/api/groups/${id}/items`, guest.token, { dish_id: pick.veg[0]!.id, quantity: 1 });
  assert.equal(late.status, 409); assert.equal(late.body.error.code, 'GROUP_LOCKED');
});

test('checkout uses a single-use confirmation id bound to every line and every member profile', async () => {
  const { pick, host, code, id } = await newGroup();
  const guest = await joinAsGuest(code, 'Kabir');
  await call('PUT', `/api/groups/${id}/items`, guest.token, { dish_id: pick.veg[0]!.id, quantity: 1 });
  await call('POST', `/api/groups/${id}/lock`, host, { locked: true });

  assert.equal((await call('POST', `/api/groups/${id}/order`, host, {})).body.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal((await call('POST', `/api/groups/${id}/order`, host, { confirmation_id: 'cnf_forged' })).body.error.code, 'CONFIRMATION_INVALID');

  // The group changes after the preview: the old id no longer works.
  const p1 = (await call('POST', `/api/groups/${id}/preview`, host)).body;
  await call('POST', `/api/groups/${id}/lock`, host, { locked: false });
  await call('PUT', `/api/groups/${id}/items`, guest.token, { dish_id: pick.veg[0]!.id, quantity: 2 });
  await call('POST', `/api/groups/${id}/lock`, host, { locked: true });
  assert.equal((await call('POST', `/api/groups/${id}/order`, host, { confirmation_id: p1.confirmation_id })).body.error.code, 'CART_CHANGED');

  // A member's profile changes after the preview (new allergy): the old id no longer works,
  // and the line now blocks checkout until it is removed.
  const p2 = (await call('POST', `/api/groups/${id}/preview`, host)).body;
  const dishAllergen = pick.veg[0]!.allergens[0];
  if (dishAllergen) {
    await call('PUT', '/api/me', guest.token, { allergens: ['peanut', dishAllergen] });
    assert.equal((await call('POST', `/api/groups/${id}/order`, host, { confirmation_id: p2.confirmation_id })).body.error.code, 'CART_HAS_UNSAFE_ITEMS');
    await call('PUT', '/api/me', guest.token, { allergens: ['peanut'] });
  }

  // The happy path: preview, then place, once.
  const p = (await call('POST', `/api/groups/${id}/preview`, host)).body;
  assert.deepEqual(p.per_person.map((x: any) => x.name).sort(), ['Asha Rao', 'Kabir']);
  const body = { confirmation_id: p.confirmation_id, confirm_over_budget: p.over_budget || undefined, confirm_high_value: p.high_value || undefined };
  // A guest cannot use the host's id, and a group id cannot place the host's personal cart.
  assert.equal((await call('POST', `/api/groups/${id}/order`, guest.token, body)).status, 403);
  assert.equal((await call('POST', '/api/orders', host, body)).status >= 400, true);
  const placed = await call('POST', `/api/groups/${id}/order`, host, body);
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  assert.equal(placed.body.status, 'PLACED');
  assert.deepEqual([...new Set(placed.body.items.map((i: any) => i.for))].sort(), ['Asha Rao', 'Kabir']);
  assert.equal((await call('POST', `/api/groups/${id}/order`, host, body)).body.error.code, 'GROUP_CLOSED'); // placed once only

  // Everyone sees it as ordered; the order belongs to the host only.
  const gv = (await call('GET', `/api/groups/${id}`, guest.token)).body;
  assert.equal(gv.status, 'ordered');
  assert.equal(gv.order.order_id, placed.body.order_id);
  assert.equal((await call('GET', `/api/orders/${placed.body.order_id}`, guest.token)).status, 404);
  // Preference memory learns only from the host's own lines, not friends' dishes.
  const usual = (await call('GET', '/api/orders/history', host)).body.usual;
  assert.deepEqual(usual.dishes.map((d: any) => d.dish_id), [pick.nonveg.id]);
});

test('above ₹2,000 or above the host budget needs explicit acknowledgement', async () => {
  const { pick, host, code, id } = await newGroup({ budget: 300 });
  const guest = await joinAsGuest(code, 'Zoya');
  const pricey = [...pick.veg].sort((a, b) => b.price - a.price)[0]!;
  const qty = Math.min(20, Math.ceil(2100 / pricey.price));
  await call('PUT', `/api/groups/${id}/items`, guest.token, { dish_id: pricey.id, quantity: qty });
  await call('POST', `/api/groups/${id}/lock`, host, { locked: true });
  const p = (await call('POST', `/api/groups/${id}/preview`, host)).body;
  assert.ok(p.over_budget);
  assert.equal((await call('POST', `/api/groups/${id}/order`, host, { confirmation_id: p.confirmation_id, confirm_high_value: true })).body.error.code,
    'OVER_BUDGET_NOT_ACKNOWLEDGED');
  if (p.high_value) {
    assert.equal((await call('POST', `/api/groups/${id}/order`, host, { confirmation_id: p.confirmation_id, confirm_over_budget: true })).body.error.code, 'HIGH_VALUE_NOT_ACKNOWLEDGED');
  }
  const ok = await call('POST', `/api/groups/${id}/order`, host, { confirmation_id: p.confirmation_id, confirm_high_value: true, confirm_over_budget: true });
  assert.equal(ok.status, 201);
});

test('outsiders cannot see a group; bad, rotated and locked invites are refused; guest tokens are short-lived', async () => {
  const { code, id, host } = await newGroup();
  const outsider = await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' });
  const peek = await call('GET', `/api/groups/${id}`, outsider);
  assert.equal(peek.status, 404); assert.equal(peek.body.error.code, 'GROUP_NOT_FOUND');
  assert.equal((await call('PUT', `/api/groups/${id}/items`, outsider, { dish_id: 'D0001', quantity: 1 })).status, 404);
  assert.equal((await call('POST', '/api/groups/invite', undefined, { code: 'not-a-code' })).status, 404);
  assert.equal((await call('POST', '/api/groups/join', undefined, { code: 'not-a-code', name: 'X' })).status, 404);
  assert.equal((await call('POST', '/api/groups/join', undefined, { code })).body.error.code, 'NAME_REQUIRED');

  // Joining with an existing account uses that account's profile.
  const joined = await call('POST', '/api/groups/join', outsider, { code });
  assert.equal(joined.status, 200); assert.equal(joined.body.token, undefined);

  // A new link replaces the old one.
  const fresh = (await call('POST', `/api/groups/${id}/invite`, host)).body.invite_code;
  assert.equal((await call('POST', '/api/groups/invite', undefined, { code })).status, 404);
  await call('POST', `/api/groups/${id}/lock`, host, { locked: true });
  const lockedJoin = await call('POST', '/api/groups/join', undefined, { code: fresh, name: 'Late' });
  assert.equal(lockedJoin.body.error.code, 'GROUP_LOCKED');

  // One active group per host.
  assert.equal((await call('POST', '/api/groups', host, {})).body.error.code, 'GROUP_ACTIVE');

  // Guest sessions expire within 2 days; only a hash of the invite code is stored.
  const unlocked = await call('POST', `/api/groups/${id}/lock`, host, { locked: false });
  assert.equal(unlocked.status, 200);
  await joinAsGuest(fresh, 'Dev');
  const db = srv.app.commerce.db;
  const s = db.prepare(`SELECT created_at, expires_at FROM sessions WHERE kind = 'guest' ORDER BY created_at DESC LIMIT 1`).get() as any;
  assert.ok(Date.parse(s.expires_at) - Date.parse(s.created_at) <= 2 * 86400_000 + 1000);
  const g = db.prepare('SELECT invite_hash FROM group_orders WHERE id = ?').get(id) as any;
  assert.notEqual(g.invite_hash, fresh);
  assert.match(g.invite_hash, /^[0-9a-f]{64}$/);
});

test('a closed restaurant stops the group; cancelling ends it for everyone', async () => {
  const { pick, host, code, id } = await newGroup();
  const guest = await joinAsGuest(code, 'Ishaan');
  srv.app.commerce.setRestaurantOpen(pick.r.id, false);
  try {
    assert.equal((await call('PUT', `/api/groups/${id}/items`, guest.token, { dish_id: pick.veg[0]!.id, quantity: 1 })).body.error.code, 'RESTAURANT_CLOSED');
    await call('POST', `/api/groups/${id}/lock`, host, { locked: true });
    assert.equal((await call('POST', `/api/groups/${id}/preview`, host)).body.error.code, 'RESTAURANT_CLOSED');
  } finally {
    srv.app.commerce.setRestaurantOpen(pick.r.id, true);
  }
  assert.equal((await call('POST', `/api/groups/${id}/cancel`, guest.token)).status, 403);
  assert.equal((await call('POST', `/api/groups/${id}/cancel`, host)).body.status, 'cancelled');
  assert.equal((await call('GET', '/api/groups/active', guest.token)).body.group, null);
  assert.equal((await call('POST', '/api/groups/join', undefined, { code, name: 'Late' })).status, 409);
});

test('two simultaneous checkouts with one confirmation id place exactly one order', async () => {
  const { pick, host, code, id } = await newGroup();
  const guest = await joinAsGuest(code, 'Tara');
  await call('PUT', `/api/groups/${id}/items`, guest.token, { dish_id: pick.veg[0]!.id, quantity: 1 });
  await call('POST', `/api/groups/${id}/lock`, host, { locked: true });
  const p = (await call('POST', `/api/groups/${id}/preview`, host)).body;
  const body = { confirmation_id: p.confirmation_id, confirm_over_budget: p.over_budget || undefined, confirm_high_value: p.high_value || undefined };
  const results = await Promise.all([1, 2, 3].map(() => call('POST', `/api/groups/${id}/order`, host, body)));
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  const n = (srv.app.commerce.db.prepare('SELECT COUNT(*) AS n FROM orders WHERE confirmation_id = ?').get(p.confirmation_id) as any).n;
  assert.equal(n, 1);
});
