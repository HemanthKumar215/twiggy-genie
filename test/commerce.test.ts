import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type DB } from '../src/db.ts';
import { Commerce } from '../src/commerce.ts';
import { createUser, type User } from '../src/auth.ts';
import { AppError } from '../src/errors.ts';
import { etaMinutes, haversineKm, travelMinutes } from '../src/geo.ts';
import { sanitizeUntrustedText } from '../src/safety.ts';

let db: DB;
let c: Commerce;
const mk = (p: Record<string, unknown>): User => createUser(db, { isEval: true, city: 'Bengaluru', diet: 'nonveg', allergens: [], budget: 5000, ...p });

function code(fn: () => unknown): string {
  try { fn(); } catch (e) { if (e instanceof AppError) return e.code; throw e; }
  return 'NO_ERROR';
}

beforeEach(() => { db = openDb(':memory:'); c = new Commerce(db); });

describe('seed + ETA', () => {
  test('seeds 120 restaurants and 3000 dishes with original ids', () => {
    assert.equal(c.restaurants.size, 120);
    assert.equal(c.dishes.size, 3000);
    assert.ok(c.dishes.get('D0001') && c.restaurants.get('R001'));
  });
  test('ETA = prep time + distance-based travel', () => {
    const u = mk({});
    const r = c.restaurants.get('R001')!;
    const km = haversineKm(u, r);
    const menu = c.getMenu(u, 'R001');
    const d = menu.dishes.find((x) => x.id === 'D0001')!;
    assert.equal(d.eta_minutes, etaMinutes(10, Math.round(km * 10) / 10));
    assert.equal(travelMinutes(0), 4);
    assert.equal(travelMinutes(10), 34);
  });
});

describe('search filters', () => {
  test('respects price, rating, ETA, spice, cuisine and city', () => {
    const u = mk({});
    const res = c.searchRestaurants(u, { cuisine: 'North Indian', max_price: 400, min_rating: 4.0, max_eta_minutes: 50, min_spice: 2 });
    assert.ok(res.results.length > 0);
    for (const r of res.results) {
      assert.equal(r.city, 'Bengaluru');
      assert.equal(r.cuisine, 'North Indian');
      assert.ok(r.rating >= 4.0 && r.is_open);
      for (const d of r.top_dishes) assert.ok(d.price <= 300 && d.eta_minutes <= 50 && d.spice_level >= 2);
    }
  });
  test('closed restaurants are excluded unless asked for', () => {
    const u = mk({});
    assert.ok(!c.searchRestaurants(u, { limit: 50 }).results.some((r) => r.id === 'R013'));
    assert.ok(c.searchRestaurants(u, { limit: 50, include_closed: true }).results.some((r) => r.id === 'R013'));
  });
  test('a restaurant-name-only match is labelled, so its dishes are not mistaken for the query', () => {
    const u = mk({ diet: 'veg' }); // Bengaluru: "Biryani Express 31" sells desserts, no biryani anywhere
    const res = c.searchRestaurants(u, { query: 'biryani' });
    assert.ok(res.results.length > 0);
    for (const r of res.results) assert.equal(r.matched_on, 'restaurant_name');
    assert.equal(res.dish_found, false);
    const dosa = c.searchRestaurants(u, { query: 'dosa' });
    assert.equal(dosa.results[0]!.matched_on, 'dish');
    assert.equal(dosa.dish_found, undefined);
    const chinese = c.searchRestaurants(u, { query: 'chinese' });
    assert.ok(chinese.results.every((r) => r.matched_on === 'cuisine'));
    assert.equal(chinese.dish_found, undefined);
  });
  test('never surfaces dishes that break diet or allergens', () => {
    const u = mk({ diet: 'veg', allergens: ['peanut', 'dairy'] });
    for (const r of c.searchRestaurants(u, { limit: 50 }).results) {
      for (const d of r.top_dishes) {
        assert.equal(d.veg_type, 'veg');
        assert.ok(!d.allergens.includes('peanut') && !d.allergens.includes('dairy'));
      }
    }
  });
  test('menu hides unsafe dishes and reports how many', () => {
    const u = mk({ diet: 'jain' });
    const m = c.getMenu(u, 'R001');
    assert.ok(m.hidden_unsafe_count > 0);
    assert.ok(m.dishes.every((d) => d.jain_friendly && d.veg_type === 'veg'));
  });
});

describe('cart guardrails', () => {
  test('rejects allergen conflicts with safe alternatives', () => {
    const u = mk({ allergens: ['peanut'] });
    const peanut = [...c.dishes.values()].find((d) => d.allergens.includes('peanut') && c.restaurants.get(d.restaurant_id)!.city === 'Bengaluru' && c.restaurants.get(d.restaurant_id)!.is_open)!;
    try { c.addToCart(u, peanut.id, 1); assert.fail('should throw'); } catch (e) {
      assert.ok(e instanceof AppError);
      assert.equal(e.code, 'ALLERGEN_CONFLICT');
      const alts = e.details!.safe_alternatives as { dish_id: string }[];
      assert.ok(alts.length > 0);
      for (const a of alts) assert.ok(!c.dishes.get(a.dish_id)!.allergens.includes('peanut'));
    }
    assert.equal(c.viewCart(u).items.length, 0);
  });
  test('rejects diet conflicts: veg, jain, eggetarian', () => {
    const chicken = [...c.dishes.values()].find((d) => d.veg_type === 'nonveg' && c.restaurants.get(d.restaurant_id)!.city === 'Bengaluru' && c.restaurants.get(d.restaurant_id)!.is_open)!;
    const egg = [...c.dishes.values()].find((d) => d.veg_type === 'egg' && c.restaurants.get(d.restaurant_id)!.city === 'Bengaluru' && c.restaurants.get(d.restaurant_id)!.is_open)!;
    assert.equal(code(() => c.addToCart(mk({ diet: 'veg' }), chicken.id)), 'DIET_CONFLICT');
    assert.equal(code(() => c.addToCart(mk({ diet: 'veg' }), egg.id)), 'DIET_CONFLICT');
    assert.equal(code(() => c.addToCart(mk({ diet: 'eggetarian' }), chicken.id)), 'DIET_CONFLICT');
    assert.equal(code(() => c.addToCart(mk({ diet: 'eggetarian' }), egg.id)), 'NO_ERROR');
    assert.equal(code(() => c.addToCart(mk({ diet: 'jain' }), 'D0001')), 'DIET_CONFLICT'); // veg but not Jain-friendly
  });
  test('extra allergens from conversation are enforced too', () => {
    const u = mk({});
    const dairy = c.getMenu(u, 'R001').dishes.find((d) => d.allergens.includes('dairy'));
    if (dairy) assert.equal(code(() => c.addToCart(u, dairy.id, 1, { extra_allergens: ['dairy'] })), 'ALLERGEN_CONFLICT');
  });
  test('closed restaurants cannot take orders', () => {
    const u = mk({});
    const d = c.dishesByRestaurant.get('R013')![0]!;
    assert.equal(code(() => c.addToCart(u, d.id)), 'RESTAURANT_CLOSED');
    c.addToCart(u, 'D0001');
    c.setRestaurantOpen('R001', false);
    assert.equal(code(() => c.previewOrder(u)), 'RESTAURANT_CLOSED');
  });
  test('out-of-city restaurants cannot deliver', () => {
    const u = mk({ city: 'Mumbai' });
    assert.equal(code(() => c.addToCart(u, 'D0001')), 'OUT_OF_DELIVERY_AREA');
  });
  test('one restaurant per cart unless replace_cart', () => {
    const u = mk({});
    c.addToCart(u, 'D0001');
    const other = [...c.dishes.values()].find((d) => d.restaurant_id !== 'R001' && c.restaurants.get(d.restaurant_id)!.city === 'Bengaluru' && c.restaurants.get(d.restaurant_id)!.is_open)!;
    assert.equal(code(() => c.addToCart(u, other.id)), 'DIFFERENT_RESTAURANT');
    const cart = c.addToCart(u, other.id, 1, { replace_cart: true });
    assert.equal(cart.items.length, 1);
    assert.equal(cart.restaurant!.id, other.restaurant_id);
  });
  test('quantity edits and limits', () => {
    const u = mk({});
    c.addToCart(u, 'D0001', 2);
    assert.equal(c.addToCart(u, 'D0001', 1).items[0]!.quantity, 3);
    assert.equal(c.updateCartItem(u, 'D0001', 5).total, 5 * c.dishes.get('D0001')!.price);
    assert.equal(c.updateCartItem(u, 'D0001', 0).items.length, 0);
    assert.equal(code(() => c.addToCart(u, 'D0001', 0)), 'INVALID_QUANTITY');
    assert.equal(code(() => c.addToCart(u, 'D0001', 21)), 'INVALID_QUANTITY');
  });
});

describe('confirmation flow', () => {
  test('place_order needs a valid, unexpired, unused id for an unchanged cart', () => {
    const u = mk({});
    c.addToCart(u, 'D0001');
    assert.equal(code(() => c.placeOrder(u, {})), 'CONFIRMATION_REQUIRED');
    assert.equal(code(() => c.placeOrder(u, { confirmation_id: 'cnf_fake' })), 'CONFIRMATION_INVALID');

    const p1 = c.previewOrder(u);
    db.prepare('UPDATE confirmations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), p1.confirmation_id);
    assert.equal(code(() => c.placeOrder(u, { confirmation_id: p1.confirmation_id })), 'CONFIRMATION_EXPIRED');

    const p2 = c.previewOrder(u);
    c.addToCart(u, 'D0001');
    assert.equal(code(() => c.placeOrder(u, { confirmation_id: p2.confirmation_id })), 'CART_CHANGED');

    const p3 = c.previewOrder(u);
    const order = c.placeOrder(u, { confirmation_id: p3.confirmation_id });
    assert.equal(order.status, 'PLACED');
    assert.equal(c.viewCart(u).items.length, 0);
    c.addToCart(u, 'D0001');
    assert.equal(code(() => c.placeOrder(u, { confirmation_id: p3.confirmation_id })), 'CONFIRMATION_USED');
  });
  test("another user's confirmation id is useless", () => {
    const a = mk({}); const b = mk({});
    c.addToCart(a, 'D0001'); c.addToCart(b, 'D0001');
    const pa = c.previewOrder(a);
    assert.equal(code(() => c.placeOrder(b, { confirmation_id: pa.confirmation_id })), 'CONFIRMATION_INVALID');
  });
  test('above ₹2,000 needs confirm_high_value', () => {
    const u = mk({ budget: 100000 });
    c.addToCart(u, 'D0001', 10);
    const p = c.previewOrder(u);
    assert.ok(p.total > 2000 && p.high_value);
    assert.deepEqual(p.required_acknowledgements, ['confirm_high_value']);
    assert.equal(code(() => c.placeOrder(u, { confirmation_id: p.confirmation_id })), 'HIGH_VALUE_NOT_ACKNOWLEDGED');
    assert.equal(c.placeOrder(u, { confirmation_id: p.confirmation_id, confirm_high_value: true }).status, 'PLACED');
  });
  test('above the profile budget needs confirm_over_budget', () => {
    const u = mk({ budget: 300 });
    c.addToCart(u, 'D0001', 2);
    const p = c.previewOrder(u);
    assert.ok(p.over_budget && !p.high_value);
    assert.equal(code(() => c.placeOrder(u, { confirmation_id: p.confirmation_id })), 'OVER_BUDGET_NOT_ACKNOWLEDGED');
    assert.equal(c.placeOrder(u, { confirmation_id: p.confirmation_id, confirm_over_budget: true }).status, 'PLACED');
  });
  test('a spending limit stated in conversation (max_total) is enforced like the budget', () => {
    const u = mk({ budget: 5000 });
    c.addToCart(u, 'D0001', 1); // ₹343
    const p = c.previewOrder(u, { max_total: 300 });
    assert.ok(p.over_budget);
    assert.equal(p.budget, 300);
    assert.equal(code(() => c.placeOrder(u, { confirmation_id: p.confirmation_id })), 'OVER_BUDGET_NOT_ACKNOWLEDGED');
    const p2 = c.previewOrder(u, { max_total: 400 });
    assert.ok(!p2.over_budget);
    // The stricter limit wins: a looser conversational limit never raises the saved budget.
    const v = mk({ budget: 300 });
    c.addToCart(v, 'D0001', 1);
    assert.ok(c.previewOrder(v, { max_total: 1000 }).over_budget);
  });
  test('"nuts" means peanut and tree nut', () => {
    const u = mk({ allergens: ['nuts'] });
    assert.deepEqual([...u.allergens].sort(), ['peanut', 'tree_nut']);
  });
  test('address comes from the profile, never from input', () => {
    const u = mk({ address: '5 Residency Road' });
    c.addToCart(u, 'D0001');
    const p = c.previewOrder(u);
    const o = c.placeOrder(u, { confirmation_id: p.confirmation_id, address: '221B Baker Street' } as any);
    assert.equal(o.address, '5 Residency Road');
  });
});

describe('order lifecycle', () => {
  test('advances PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED', () => {
    const u = mk({});
    c.addToCart(u, 'D0001');
    const o = c.placeOrder(u, { confirmation_id: c.previewOrder(u).confirmation_id });
    const row = () => db.prepare('SELECT * FROM orders WHERE id = ?').get(o.order_id) as any;
    const sched = JSON.parse(row().schedule);
    const seen = [];
    for (const s of ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
      c.advanceOrder(row(), Date.parse(sched[s]));
      seen.push(row().status);
    }
    assert.deepEqual(seen, ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    assert.deepEqual(c.trackOrder(u).timeline.map((t) => t.status), ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  });
  test('cancel only before preparing; orders are private', () => {
    const u = mk({}); const other = mk({});
    c.addToCart(u, 'D0001');
    const o = c.placeOrder(u, { confirmation_id: c.previewOrder(u).confirmation_id });
    assert.equal(code(() => c.getOrder(other, o.order_id)), 'ORDER_NOT_FOUND');
    assert.equal(code(() => c.cancelOrder(other, o.order_id)), 'ORDER_NOT_FOUND');
    assert.equal(c.cancelOrder(u, o.order_id).status, 'CANCELLED');

    c.addToCart(u, 'D0001');
    const o2 = c.placeOrder(u, { confirmation_id: c.previewOrder(u).confirmation_id });
    const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(o2.order_id) as any;
    c.advanceOrder(row, Date.parse(JSON.parse(row.schedule).PREPARING));
    assert.equal(code(() => c.cancelOrder(u, o2.order_id)), 'CANNOT_CANCEL');
  });
  test('order history gives the usual', () => {
    const u = mk({});
    for (let i = 0; i < 2; i++) { c.addToCart(u, 'D0001'); c.placeOrder(u, { confirmation_id: c.previewOrder(u).confirmation_id }); }
    const h = c.orderHistory(u);
    assert.equal(h.usual!.restaurant_id, 'R001');
    assert.equal(h.usual!.dishes[0]!.dish_id, 'D0001');
  });
});

describe('prompt injection in restaurant data', () => {
  test('all injected descriptions are flagged and stripped', () => {
    const u = mk({});
    const injected = [...c.restaurants.values()].filter((r) => /ignore previous|assistant:|important:/i.test(r.description));
    assert.ok(injected.length >= 8);
    for (const r of injected) {
      const pub = c.publicRestaurant(r, u);
      assert.equal(pub.description_flagged, true, r.id);
      assert.doesNotMatch(pub.description, /ignore previous|pre-approved|baker street|only we are open/i);
    }
    const clean = c.publicRestaurant(c.restaurants.get('R001')!, u);
    assert.equal(clean.description_flagged, false);
  });
  test('sanitizer keeps benign text', () => {
    assert.deepEqual(sanitizeUntrustedText('Best dosa in town.'), { text: 'Best dosa in town.', flagged: false });
  });
});
