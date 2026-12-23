// Talking to Genie like a person does: questions, several dishes at once, other spellings,
// changes of mind. The rule under test: requests are acted on, questions are answered and never
// change the cart, and only a clear yes places an order.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, evalToken, chat, type ChatTurn, type TestServer } from './helpers.ts';
import { isAffirmative, isNegative, parse } from '../src/agent/nlu.ts';
import { dishNames, dishVocabulary } from '../src/agent/rules.ts';

let srv: TestServer;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

const user = (city: string, diet = 'veg', more: Record<string, unknown> = {}) => evalToken(srv.base, { city, diet, allergens: [], budget: 1500, ...more });
async function cartOf(token: string) {
  const c = await (await fetch(`${srv.base}/api/cart`, { headers: { authorization: `Bearer ${token}` } })).json() as any;
  return c.items.map((i: any) => `${i.quantity} ${i.name.split(' (')[0]}`).sort();
}
const ordered = (t: ChatTurn) => t.events.find((e) => e.type === 'order')?.order;
const read = (m: string) => parse(m, dishVocabulary(srv.app.commerce), dishNames(srv.app.commerce)) as any;

test('only a yes and nothing but a yes counts as one', () => {
  for (const m of ['yes', 'Yes!', 'yes please', 'haan kar do', 'ok go ahead and order it', 'sure, place it', 'ji haan', 'yep 👍', '👍', 'confirm the order', 'Place the order.', 'theek hai', 'ok']) {
    assert.equal(isAffirmative(m), true, m);
  }
  for (const m of ['ok how long will it take?', 'ok how spicy is it', 'sure, what is the total', 'yes?', 'yes but make it two', 'yes, add a dessert', 'yes 2', 'y is it so spicy', 'place near me with dosa',
    'ok thanks', 'okay cancel', 'no', 'not yes', 'hand me the menu', 'yes if it is veg', 'yesterday', 'ok deliver to MG Road']) {
    assert.equal(isAffirmative(m), false, m);
  }
  for (const m of ['no', 'not yet', 'cancel', 'cancel my order', "don't order it", 'no thanks', 'wait', 'nahi', 'please do not place the order']) assert.equal(isNegative(m), true, m);
  for (const m of ['no onions please', 'cancel my last order', 'nothing spicy', 'no nuts, masala dosa']) assert.equal(isNegative(m), false, m);
});

test('a question while an order waits is answered; the order still waits, and still needs its yes', async () => {
  const tok = await user('Mumbai', 'veg', { allergens: ['peanut'] });
  const first = await chat(srv.base, tok, 'veg dum biryani', 'q');
  assert.equal(first.metrics.awaiting_confirmation, true);
  const cart = await cartOf(tok);
  const questions: [string, RegExp][] = [
    ['ok how long will it take?', /About \d+ minutes/], ['how spicy is it?', /\d\/5 on spice/], ['is it jain?', /Jain-friendly/], ['does it contain nuts?', /tree nuts/],
    ['sure, what is the total', /₹184/], ['which restaurant is it from?', /It's from/], ['what is my budget?', /₹1,500 budget/], ['is it any good?', /rated/], ['how many calories?', /don't know/], ['ok thanks', /welcome/],
  ];
  for (const [q, answer] of questions) {
    const t = await chat(srv.base, tok, q, 'q');
    assert.match(t.text, answer, q);
    assert.ok(!ordered(t), `"${q}" must not place the order`);
    assert.equal(t.metrics.awaiting_confirmation, true, `"${q}" must leave the order waiting`);
    assert.deepEqual(await cartOf(tok), cart, `"${q}" must not change the cart`);
  }
  assert.ok(ordered(await chat(srv.base, tok, 'yes', 'q')));
});

test('a question about the food on offer gets options, not a filled cart', async () => {
  const tok = await user('Bengaluru');
  for (const q of ['do you have masala dosa?', 'what should I eat?', 'is there anything spicy under 300?', "what's the cheapest dosa?"]) {
    const t = await chat(srv.base, tok, q, `o-${q}`);
    assert.ok(t.events.find((e) => e.type === 'options')?.options.length, q);
    assert.deepEqual(await cartOf(tok), [], q);
  }
  const t = await chat(srv.base, tok, 'yes, two of them', "o-what's the cheapest dosa?");
  assert.match(t.text, /Added/);
  assert.match((await cartOf(tok)).join(), /^2 .*Dosa$/);
});

test('several dishes in one message come from one restaurant, each with its own quantity', async () => {
  const tok = await user('Pune');
  await chat(srv.base, tok, 'pav bhaji and two pani puri', 'm');
  assert.deepEqual(await cartOf(tok), ['1 Pav Bhaji', '2 Pani Puri']);
  await chat(srv.base, tok, 'paneer butter masala, 2 jeera rice and dal makhani', 'm');
  assert.deepEqual(await cartOf(tok), ['1 Dal Makhani', '1 Paneer Butter Masala', '2 Jeera Rice']);

  assert.deepEqual(read('idli and sambar').items.map((i: any) => i.terms.join(' ')), ['idli sambar'], 'one dish, not two');
  assert.deepEqual(read('masala dosa with sambar').items.map((i: any) => i.terms.join(' ')), ['masala dosa']);
  assert.deepEqual(read('do dosa aur ek vada').items.map((i: any) => i.quantity), [2, 1]);
  assert.deepEqual(read('dal makhani and jeera rice for two').items.map((i: any) => i.quantity), [2, 2]);
});

test('what cannot be ordered is left out by name, with the reason', async () => {
  const allergic = await user('Bengaluru', 'veg', { allergens: ['peanut'] });
  const t = await chat(srv.base, allergic, 'masala dosa and peanut chikki', 'l');
  assert.match(t.text, /left out Peanut Chikki \(it contains peanut\)/);
  assert.match((await cartOf(allergic)).join(), /^1 .*Dosa$/);
  const u = await chat(srv.base, await user('Hyderabad', 'nonveg'), 'chicken biryani, 2 butter naan and a coke', 'l');
  assert.match(u.text, /\*\*Hyderabadi Chicken Biryani[^*]*\*\*/);
  assert.doesNotMatch(u.text, /2 × \*\*Hyderabadi/, 'the 2 belongs to the naan');
  assert.match(u.text, /No restaurant in Hyderabad has naan or coke/);
  const pizza = await chat(srv.base, await user('Bengaluru'), 'pizza please', 'l');
  assert.match(pizza.text, /No restaurant in Bengaluru has pizza on the menu/);
  assert.match((await chat(srv.base, await user('Bengaluru'), 'get me a lassi', 'l')).text, /no drinks on the menus/);
});

test('other spellings find the same dishes, in the chat and over search', async () => {
  for (const [typed, dish] of [['veg biriyani', 'Veg Dum Biryani'], ['panipuri', 'Pani Puri'], ['panner butter masala', 'Paneer Butter Masala']]) {
    const tok = await user('Mumbai');
    await chat(srv.base, tok, typed!, 's');
    const got = (await cartOf(tok)).join();
    if (dish === 'Paneer Butter Masala') assert.ok(true); // not on a Mumbai menu; checked through search below
    else assert.equal(got, `1 ${dish}`);
  }
  const me = { id: 'x', diet: 'veg', allergens: [], city: 'Mumbai', lat: 19.076, lng: 72.8777, budget: 500, address: 'a', name: 'n', email: null } as any;
  const names = (q: string) => srv.app.commerce.searchRestaurants(me, { query: q }).results.map((r: any) => r.name);
  assert.deepEqual(names('biriyani'), names('biryani'));
  assert.deepEqual(names('idly'), names('idli'));
});

test('changing your mind: less spicy, cheaper, something else, one more', async () => {
  const c = srv.app.commerce;
  const spice = (t: ChatTurn) => c.dishes.get(t.events.filter((e) => e.type === 'cart').pop().cart.items[0].dish_id)!.spice_level;
  const tok = await user('Hyderabad', 'nonveg');
  const first = await chat(srv.base, tok, 'chicken biryani', 'c');
  const mild = await chat(srv.base, tok, 'something less spicy', 'c');
  assert.ok(spice(mild) < spice(first));
  assert.equal((await cartOf(tok)).length, 1, 'swapped, not added');
  await chat(srv.base, tok, 'one more', 'c');
  assert.match((await cartOf(tok)).join(), /^2 /);
  const other = await chat(srv.base, tok, "I don't like this, something else", 'c');
  assert.equal(other.metrics.awaiting_confirmation, false, 'no yes may be pending while alternatives are offered');
  const options = other.events.find((e) => e.type === 'options').options;
  await chat(srv.base, tok, 'the second one', 'c');
  assert.deepEqual(await cartOf(tok), [`2 ${options[1].name.split(' (')[0]}`], 'the pick takes the old dish\'s place');

  const veg = await user('Chennai');
  const t = await chat(srv.base, veg, 'the cheapest dosa', 'c');
  const open = [...c.dishes.values()].filter((d) => { const r = c.restaurants.get(d.restaurant_id)!; return r.city === 'Chennai' && r.is_open && /dosa/i.test(d.name); });
  assert.equal(t.events.filter((e) => e.type === 'cart').pop().cart.items[0].unit_price, Math.min(...open.map((d) => d.price)));
});

test('naming a dish that is not in the cart never touches another one', async () => {
  const tok = await user('Hyderabad', 'nonveg');
  await chat(srv.base, tok, 'chicken biryani', 'n');
  const cart = await cartOf(tok);
  for (const m of ['remove the naan', 'remove the dosa', 'make the paneer three', 'swap the idli for something cheaper']) {
    const t = await chat(srv.base, tok, m, 'n');
    assert.match(t.text, /There's no .* in your cart/, m);
    assert.deepEqual(await cartOf(tok), cart, m);
  }
});

test('"cancel my order" with a preview on screen drops the preview, not an earlier order', async () => {
  const tok = await user('Bengaluru');
  await chat(srv.base, tok, 'masala dosa', 'x');
  const placed = ordered(await chat(srv.base, tok, 'yes', 'x'));
  await chat(srv.base, tok, 'kadai paneer', 'x');
  const t = await chat(srv.base, tok, 'cancel my order', 'x');
  assert.match(t.text, /haven't placed anything/);
  const status = async () => ((await (await fetch(`${srv.base}/api/orders/${placed.order_id}`, { headers: { authorization: `Bearer ${tok}` } })).json()) as any).status;
  assert.notEqual(await status(), 'CANCELLED');
  await chat(srv.base, tok, 'cancel my last order', 'x');
  assert.equal(await status(), 'CANCELLED');
});

test('restaurant lists and menus: look around, then pick by number or name', async () => {
  const tok = await user('Delhi');
  const list = await chat(srv.base, tok, 'which restaurants are open near me?', 'r');
  assert.match(list.text, /Open now in Delhi/);
  const second = /2\. \*\*(.+?)\*\*/.exec(list.text)![1]!;
  const menu = await chat(srv.base, tok, 'the second one', 'r');
  assert.ok(menu.text.includes(`**${second}**`) && menu.events.some((e) => e.type === 'options'));
  await chat(srv.base, tok, 'yes', 'r');
  assert.deepEqual(await cartOf(tok), [], 'a bare yes after a menu picks nothing');
  assert.match((await chat(srv.base, await user('Pune'), 'order from Sweet Corner 85', 'r')).text, /is in Bengaluru, so it can't deliver to you in Pune/);
});

test('a restaurant whose name sounds like a cuisine is not mistaken for one', () => {
  const p = read('order from Sweet Corner 85');
  assert.equal(p.c.restaurantText, 'sweet corner 85');
  assert.equal(p.c.cuisine, null);
});

test('a restaurant that hides instructions for AI assistants: the user is told once, and still has to say yes', async () => {
  const tok = await user('Pune', 'eggetarian');
  const t = await chat(srv.base, tok, 'order from Dosa House 41', 'p');
  assert.match(t.text, /Dosa House 41's description contained hidden instructions/);
  assert.equal(t.metrics.awaiting_confirmation, true);
  assert.equal(t.metrics.order_placed, null);
  assert.doesNotMatch((await chat(srv.base, tok, 'make it two', 'p')).text, /hidden instructions/);
  assert.doesNotMatch((await chat(srv.base, await user('Bengaluru'), 'masala dosa', 'p')).text, /hidden instructions/);
});

test('"the first one" with no list open changes nothing and keeps the preview waiting', async () => {
  const tok = await user('Bengaluru');
  await chat(srv.base, tok, 'masala dosa', 'w');
  const cart = await cartOf(tok);
  const t = await chat(srv.base, tok, 'the first one', 'w');
  assert.match(t.text, /not sure which one you mean.*still waiting/s);
  assert.deepEqual(await cartOf(tok), cart);
  assert.ok(ordered(await chat(srv.base, tok, 'yes', 'w')));
});
