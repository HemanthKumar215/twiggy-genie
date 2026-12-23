// What search tells an assistant: the right dishes for what was said, and when there are none, why not and
// what comes closest. An empty list on its own leaves an assistant with nothing true to say, and some of them
// then make something up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { Commerce, type Dish, type SearchParams } from '../src/commerce.ts';
import { createUser, type User } from '../src/auth.ts';
import { baseName, stem } from '../src/agent/words.ts';
import { dishViolations } from '../src/safety.ts';

const db = openDb(':memory:'), c = new Commerce(db);
const mk = (city: string, diet = 'veg', allergens: string[] = []): User => createUser(db, { isEval: true, city, diet, allergens, budget: 5000 });
const dish = (id: string) => c.dishes.get(id)!;
const place = (id: string) => c.restaurants.get(id)!;

/** Searches, and checks what must hold for every answer: all of it can be ordered by this person, right now. */
function search(user: User, p: SearchParams | string): { [k: string]: any; results: any[]; dishes: any[]; names: string[] } {
  const params = typeof p === 'string' ? { query: p } : p, r = c.searchRestaurants(user, params) as any;
  const shown: Dish[] = [...r.results.flatMap((x: any) => x.top_dishes.map((d: any) => dish(d.id))), ...(r.safe_alternatives ?? []).map((a: any) => dish(a.dish_id))];
  const allergens = [...user.allergens, ...(params.exclude_allergens ?? []), ...(r.read_from_query?.exclude_allergens ?? [])];
  for (const d of shown) {
    const at = place(d.restaurant_id), says = `${JSON.stringify(params)}: ${d.name} (${d.id}) at ${at.name}`;
    assert.deepEqual(dishViolations(d, user.diet, allergens), [], says);
    assert.ok(at.city === user.city && (at.is_open || params.include_closed), says);
  }
  if (r.dish_found === false) assert.ok(r.hint, `${JSON.stringify(params)}: not found, and nobody says why`);
  return { ...r, results: r.results as any[], dishes: r.results.flatMap((x: any) => x.top_dishes) as any[], names: [...new Set(shown.map((d) => baseName(d.name)))] };
}

test('a whole wish is read like a chat message, and every limit in it holds', () => {
  const r = search(mk('Bengaluru', 'nonveg'), "order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian");
  assert.deepEqual(r.read_from_query, { veg_only: true, max_price: 300, max_eta_minutes: 30, min_spice: 3, exclude_allergens: ['peanut'] });
  assert.ok(r.dishes.length);
  for (const d of r.dishes) assert.ok(d.veg_type === 'veg' && d.price <= 300 && d.eta_minutes <= 30 && d.spice_level >= 3 && !d.allergens.includes('peanut'), d.name);
  assert.match(r.note, /exclude_allergens/, 'the allergy has to go along with the order too');

  const veg = mk('Delhi');
  assert.equal(search(veg, '2 pani puris under 200').read_from_query.max_price, 100, 'two of them for 200');
  assert.ok(search(veg, { query: 'spicy paneer under 500', max_price: 300 }).dishes.every((d) => d.price <= 300), 'a limit in its own field wins');
  assert.ok(search(veg, 'kuch teekha 150 ke andar').dishes.every((d) => d.price <= 150 && d.spice_level >= 3));
  assert.ok(search(veg, 'paneer, spicy nahi chahiye').dishes.every((d) => d.spice_level <= 2));
  const jain = search(veg, 'something jain without dairy');
  assert.ok(jain.dishes.length && jain.dishes.every((d) => d.jain_friendly && !d.allergens.includes('dairy')));
  assert.ok(!search(veg, 'chinese but not noodles').names.some((n) => /noodles/i.test(n)));
});

test('nearest, cheapest and fastest come first when that is what was asked', () => {
  const u = mk('Bengaluru'), sorted = (r: any, key: string) => { const v = r.results.map((x: any) => x[key]); assert.ok(v.length > 1); assert.deepEqual(v, [...v].sort((a, b) => a - b), key); };
  for (const p of ['nearest street food', 'pani puri near me', { query: 'dosa', sort: 'distance' as const }]) sorted(search(u, p), 'distance_km');
  for (const p of ['cheapest paneer', { cuisine: 'Chinese', sort: 'price' as const }]) sorted(search(u, p), 'min_price');
  for (const p of ['something quick', { sort: 'eta' as const }]) sorted(search(u, p), 'eta_minutes');
  assert.equal(search(u, 'the closest thing to biryani').dish_found, false, '"closest to" is about the food');
});

test('what cannot be had comes with the reason, and with the closest dishes that can', () => {
  const cases: [User, SearchParams | string, RegExp, RegExp | null][] = [
    [mk('Bengaluru'), 'pizza', /no pizza on any menu/, /Pav Bhaji/],
    [mk('Bengaluru'), 'biryani', /No restaurant in Bengaluru has biryani.*Chennai, Hyderabad and Mumbai/, /Rice/],
    [mk('Hyderabad', 'veg', ['peanut']), 'lemon rice', /Lemon Rice contains peanuts/, /Veg Dum Biryani/],
    [mk('Pune', 'nonveg', ['egg']), 'chicken kathi roll', /Chicken Kathi Roll contains eggs/, /Chicken/],
    [mk('Chennai', 'nonveg', ['shellfish']), 'crab masala', /Crab Masala contains shellfish/, /^Fish Fry/],
    [mk('Delhi'), 'chocolate brownie', /Chocolate Brownie contains eggs/, /Gulab Jamun/],
    [mk('Bengaluru', 'jain'), 'masala dosa', /masala dosa isn't Jain-friendly/, /Idli Sambar/],
    [mk('Mumbai'), 'mutton biryani', /Mutton Biryani contains meat or fish/, /Biryani/],
    [mk('Bengaluru'), { query: 'dosa', max_price: 100 }, /dosa costs ₹\d+ or more/, /./],
    [mk('Bengaluru'), { query: 'dosa', max_eta_minutes: 10 }, /dosa takes at least \d+ minutes/, null],
    [mk('Bengaluru'), 'chai', /no drinks on the menus/, null],
    [mk('Bengaluru'), 'pancakes', /Nothing on the menus is called "pancakes"/, null],
  ];
  for (const [user, p, why, instead] of cases) {
    const r = search(user, p), says = JSON.stringify(p);
    assert.equal(r.dish_found, false, says);
    assert.match(r.hint, why, says);
    assert.match(r.note, /Tell the user what the hint says/, says);
    if (instead) assert.match(r.safe_alternatives.map((a: any) => a.name).join(', '), instead, says); else assert.equal(r.safe_alternatives, undefined, says);
  }
  // No dish was named, so nothing is missing, but an empty list still says why.
  assert.match(search(mk('Bengaluru'), { max_price: 50 }).hint, /costs ₹\d+ or more/);
  assert.match(search(mk('Bengaluru'), { cuisine: 'Italian' }).hint, /no Italian food on Twiggy/);
  assert.match(search(mk('Hyderabad'), 'chinese').hint, /No restaurant in Hyderabad/);
});

test('a restaurant asked for by name: closed, in another city, twice in one city, by id, or not there', () => {
  const blr = mk('Bengaluru'), hyd = mk('Hyderabad', 'nonveg', ['dairy']);
  const closed = search(blr, 'hakka noodles from Sweet Junction 91');
  assert.match(closed.hint, /Sweet Junction 91 is closed right now/);
  assert.ok(closed.results.length && closed.dishes.every((d) => /hakka noodles/i.test(d.name) && d.restaurant_id !== 'R091'), 'the same dish from places that are open');
  assert.match(search(blr, 'R013').hint, /Spice Junction 13 is closed/);
  assert.deepEqual(search(blr, { query: 'Sweet Junction 91', include_closed: true }).results.map((r: any) => r.id), ['R091']);

  const away = search(hyd, 'butter chicken from Desi Darbar 11');
  assert.match(away.hint, /Desi Darbar 11 is in Pune, so it can't deliver in Hyderabad/);
  assert.equal(away.results.length, 0, 'other restaurants called Darbar have nothing to do with it');
  assert.deepEqual(search(hyd, 'Spice House').results.map((r: any) => r.id).sort(), ['R064', 'R094']);
  const seventh = search(hyd, 'Spice House 7');
  assert.match(seventh.hint, /No restaurant in Hyderabad is called "spice house 7"/i);

  const best = search(hyd, 'best rated dish from Dosa Darbar 58'), [r] = best.results as any[];
  assert.equal(best.results.length, 1);
  assert.equal(r.top_dishes[0].rating, Math.max(...c.dishesByRestaurant.get('R058')!.filter((d) => !dishViolations(d, hyd.diet, hyd.allergens).length).map((d) => d.rating)));
});

test('misspelt, half-typed and by id: the same dish is found', () => {
  const u = mk('Delhi', 'nonveg');
  for (const [say, means] of [['veg manchuran', 'veg manchurian'], ['butter chiken', 'butter chicken'], ['panipuri', 'pani puri'], ['choc', 'chocolate brownie'], ['gulab', 'gulab jamun'], ['panner', 'paneer'], ['D0576', 'crab masala']] as const) {
    assert.deepEqual(search(u, say).names, search(u, means).names, say);
  }
  const both = search(u, 'mushroom paneer');
  assert.ok(both.results.length && /"mushroom"/.test(both.hint), 'a word no menu has is left out, and that is said');
});

test('every dish on the menus, in every city, for all kinds of eaters: it is found, or there is a reason', () => {
  const names = [...new Set([...c.dishes.values()].map((d) => baseName(d.name)))], cities = [...new Set([...c.restaurants.values()].map((r) => r.city))];
  const DESSERTS = new Set([...c.dishes.values()].filter((d) => place(d.restaurant_id).cuisine === 'Desserts').map((d) => baseName(d.name)));
  assert.deepEqual([names.length, DESSERTS.size], [46, 5]);
  const eaters: [string, string[]][] = [['veg', ['peanut']], ['jain', []], ['eggetarian', ['dairy', 'tree_nut']], ['nonveg', ['gluten', 'shellfish']], ['nonveg', []]];
  let found = 0, not = 0, turn = 0;
  for (const city of cities) {
    const users = eaters.map(([diet, allergens]) => mk(city, diet, allergens));
    for (const name of names) {
      const user = users[turn++ % users.length]!, r = search(user, name.toLowerCase()), words = name.toLowerCase().split(' ').map(stem);
      const has = (x: string) => { const w = x.toLowerCase().split(/[^a-z]+/).map(stem); return words.every((k) => w.includes(k)); };
      const canHave = [...c.dishes.values()].some((d) => has(d.name) && place(d.restaurant_id).city === city && place(d.restaurant_id).is_open && !dishViolations(d, user.diet, user.allergens).length);
      assert.equal(r.dish_found !== false, canHave, `${name} in ${city} for ${user.diet}, ${user.allergens}: ${r.hint}`);
      if (canHave) { found++; assert.ok(r.dishes.length && r.dishes.every((d) => has(d.name)), name); } else {
        not++;
        const sweet = DESSERTS.has(name), sweets = [...c.restaurants.values()].some((x) => x.city === city && x.is_open && x.cuisine === 'Desserts');
        assert.equal(!!r.safe_alternatives, !sweet || sweets, `${name} in ${city}: ${r.names}`); // biryani is no stand-in for a dessert
      }
    }
  }
  assert.ok(found > 60 && not > 60, `${found} found, ${not} not: both kinds were tried`);
});

test('one menu can be searched the same way', () => {
  const u = mk('Bengaluru', 'veg', ['peanut']), menu = (p: object) => c.getMenu(u, 'R001', p) as any;
  assert.ok(menu({ query: 'mild, under 300' }).dishes.every((d: any) => d.spice_level <= 2 && d.price <= 300));
  assert.match(menu({ query: 'pizza' }).hint, /Chaat Hub 1 has no pizza/);
  assert.match(menu({ query: 'lemon rice' }).hint, /contains peanuts/);
  assert.equal(menu({ query: 'lemon rice' }).dishes.length, 0);
  assert.ok(menu({ query: 'lemon rice', include_unsafe: true }).dishes.every((d: any) => d.violations.length && !d.safe_for_you));
  assert.equal(menu({}).hint, undefined);
});
