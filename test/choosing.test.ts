// Choosing from what Genie offers, in whatever words people use for it. The rule under test: a question about
// the list is answered and leaves the list open, a choice adds that dish and no other, and what can't be had
// (closed, too dear, not here, half of a pair) is said before anything else is shown.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, evalToken, chat, type ChatTurn, type TestServer } from './helpers.ts';

let srv: TestServer;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

const user = (city: string, more: Record<string, unknown> = {}) => evalToken(srv.base, { city, diet: 'veg', allergens: [], budget: 1500, ...more });
async function cartOf(token: string): Promise<string[]> {
  const c = await (await fetch(`${srv.base}/api/cart`, { headers: { authorization: `Bearer ${token}` } })).json() as any;
  return c.items.map((i: any) => `${i.quantity} ${i.name.split(' (')[0]}`).sort();
}
const options = (t: ChatTurn): string[] => (t.events.find((e) => e.type === 'options')?.options ?? []).map((o: any) => o.name.split(' (')[0]);
/** Says all of it in one chat, and returns the last reply and the cart after it. */
async function talk(who: string | Promise<string>, say: string[]) {
  const token = await who; let last!: ChatTurn;
  for (const m of say) last = await chat(srv.base, token, m);
  return { ...last, cart: await cartOf(token), token };
}

// Lemon rice has peanuts, so three other dishes are offered: Veg Dum Biryani (hot, the cheapest), Paneer Biryani (mild), Masala Dosa.
const OFFER = "I'm craving lemon rice, order one for me";
const peanut = () => user('Hyderabad', { allergens: ['peanut'], budget: 500 });

test('a question about the dishes on offer is answered, and the list stays open', async () => {
  assert.deepEqual(options(await talk(peanut(), [OFFER])), ['Veg Dum Biryani', 'Paneer Biryani', 'Masala Dosa']);
  const cases: [string, RegExp][] = [
    ['is the first one spicy?', /Veg Dum Biryani .*4\/5 on spice/], ['does the second one have nuts?', /Yes, Paneer Biryani .*contains tree nuts/], ['how much is the third one?', /Masala Dosa .*₹409/],
    ['how long does the first one take?', /About \d+ minutes for Veg Dum Biryani/], ["what's in the second one?", /Paneer Biryani.*contains dairy and tree nuts/], ['tell me more about the second one', /Paneer Biryani.*₹343/],
    ['are they spicy?', /Veg Dum Biryani.*4\/5[^]*Paneer Biryani.*2\/5[^]*Masala Dosa.*2\/5/], ['how much are they?', /₹286[^]*₹343[^]*₹409/], ['which ones are jain?', /not Jain-friendly[^]*not Jain-friendly/],
    ['which one is the mildest?', /Paneer Biryani/], ["what's my budget?", /₹500/], ['is there a discount?', /no coupons/], ['how many calories are in the first one?', /don't list calories/], ['is the first one enough for two?', /don't give portion sizes/],
  ];
  for (const [say, reply] of cases) {
    const token = await peanut(), asked = await talk(token, [OFFER, say]);
    assert.match(asked.text.replace(/\*\*/g, ''), reply, say);
    assert.deepEqual(asked.cart, [], `"${say}" must not add anything`);
    assert.deepEqual((await talk(token, ['the first one'])).cart, ['1 Veg Dum Biryani'], `after "${say}"`);
  }
});

test('a choice adds the dish that was meant, in the number that was said', async () => {
  const cases: [string | string[], string][] = [
    ['the milder one', '1 Paneer Biryani'], ['no, the cheapest one', '1 Veg Dum Biryani'], ["I'll take it", '1 Veg Dum Biryani'], ['can I get the third one?', '1 Masala Dosa'], ['add the paneer biryani', '1 Paneer Biryani'],
    ['two of those please', '2 Veg Dum Biryani'], ['2 of the second one', '2 Paneer Biryani'], ['just two', '2 Veg Dum Biryani'], ['2', '1 Paneer Biryani'], ['whatever is closest and safe', '1 Veg Dum Biryani'], ['you choose', '1 Veg Dum Biryani'],
    [['which one is the mildest?', 'ok add it'], '1 Paneer Biryani'], [['is the second one spicy?', 'ok add it'], '1 Paneer Biryani'], [['how much is the third one?', 'two of those'], '2 Masala Dosa'],
  ];
  for (const [say, want] of cases) assert.deepEqual((await talk(peanut(), [OFFER, ...[say].flat()])).cart, [want], String(say));
  for (const say of ['none of these', 'no', 'let me think', 'not sure', 'show me more options']) assert.deepEqual((await talk(peanut(), [OFFER, say])).cart, [], say);
  assert.ok(options(await talk(peanut(), [OFFER, 'something else that is safe'])).every((n) => !['Veg Dum Biryani', 'Paneer Biryani', 'Masala Dosa'].includes(n)), 'something else is not the same three again');
});

test('as many as the money covers: the dish stays, the number gives way', async () => {
  const mumbai = () => user('Mumbai', { diet: 'nonveg', budget: 500 });
  for (const say of ['only as many as fit my budget', 'too expensive, only as many as I can afford', 'reduce the quantity to fit my budget', 'can you make it fit my budget?', 'cut it down to my budget', 'I only have 400, so as many as that covers', 'reduce it to 2']) {
    assert.deepEqual((await talk(mumbai(), ['4 mutton biryanis please', say])).cart, ['2 Mutton Biryani'], say);
  }
  // Less clear: both ways out are offered, and either works.
  const over = await talk(mumbai(), ['4 mutton biryanis please', "that's over my budget"]);
  assert.match(over.text, /₹500 covers 2 × Mutton Biryani, for ₹368: say "make it 2"/);
  assert.deepEqual((await talk(over.token, ['make it 2'])).cart, ['2 Mutton Biryani']);

  const delhi = await talk(user('Delhi'), ['how many pani puris can I get for 300?']);
  assert.match(delhi.text, /₹300 covers 3 × /);
  assert.deepEqual(delhi.cart, [], 'a question fills no cart');
  assert.deepEqual((await talk(delhi.token, ['yes'])).cart, ['3 Pani Puri']);
  assert.deepEqual((await talk(user('Delhi'), ['how many pani puris can I get for 300?', 'just two'])).cart, ['2 Pani Puri']);
  assert.deepEqual((await talk(user('Delhi'), ['as many pani puris as I can get for 300'])).cart, ['3 Pani Puri']);
  assert.match((await talk(user('Delhi'), ['order a pav bhaji', 'make it fit my budget'])).text, /That already fits: ₹92/);
});

test('one dish with meat and one without: neither changes what the other may be', async () => {
  const both = () => user('Delhi', { diet: 'nonveg' });
  for (const [say, want] of [
    ['one veg manchurian and one kung pao chicken', ['1 Kung Pao Chicken', '1 Veg Manchurian']], ['veg hakka noodles and kung pao chicken', ['1 Kung Pao Chicken', '1 Veg Hakka Noodles']],
    ['2 veg manchurian and 1 egg fried rice', ['1 Egg Fried Rice', '2 Veg Manchurian']], ['one veg thali and one crab masala', ['1 Crab Masala', '1 Veg Thali']],
  ] as [string, string[]][]) assert.deepEqual((await talk(both(), [say])).cart, want, say);
  assert.deepEqual((await talk(user('Chennai', { diet: 'nonveg' }), ['veg biryani and chicken biryani'])).cart, ['1 Hyderabadi Chicken Biryani', '1 Veg Dum Biryani']);
});

test('one or the other: the best of each, or why neither', async () => {
  assert.deepEqual(options(await talk(user('Delhi', { diet: 'nonveg' }), ['butter chicken or rogan josh?'])), ['Butter Chicken', 'Rogan Josh']);
  assert.deepEqual(options(await talk(user('Pune', { allergens: ['peanut'] }), ['bhel puri or pav bhaji?'])), ['Pav Bhaji']);
  const neither = await talk(user('Pune', { allergens: ['peanut'] }), ['lemon rice or butter chicken?']);
  assert.match(neither.text, /I can't offer either: Lemon Rice contains peanuts and Butter Chicken doesn't fit your vegetarian diet/);
  assert.ok(options(neither).length && !neither.cart.length);
  assert.match((await talk(user('Delhi'), ['dosa or idli?'])).text, /no restaurant in Delhi has dosa or Idli Sambar/);
});

test('a restaurant that is closed or in another city: said first, with the same food from where it can be had', async () => {
  for (const [who, say, why, food] of [
    [user('Bengaluru'), 'Order hakka noodles from Sweet Junction 91', /Sweet Junction 91\*\* is closed right now/, /Hakka Noodles/], [user('Bengaluru'), 'I want something from Sweet Junction 91', /is closed right now/, /./],
    [user('Bengaluru'), 'order from R091', /Sweet Junction 91\*\* is closed right now/, /./], [user('Bengaluru'), 'Order pav bhaji from Dosa Darbar 101', /Dosa Darbar 101\*\* is in Pune/, /Pav Bhaji/],
    [user('Pune', { diet: 'nonveg' }), 'butter chicken from Desi Darbar 65', /Desi Darbar 65\*\* is closed right now/, /Butter Chicken/], [user('Pune', { diet: 'nonveg' }), 'butter chicken from Desi Darbar 11', /doesn't have Butter Chicken/, /Butter Chicken/],
  ] as [Promise<string>, string, RegExp, RegExp][]) {
    const t = await talk(who, [say]);
    assert.match(t.text, why, say);
    assert.deepEqual(t.cart, [], `${say}: nothing from elsewhere without asking`);
    assert.ok(options(t).length && options(t).every((n) => food.test(n)), `${say}: ${options(t)}`);
  }
  assert.match((await talk(user('Bengaluru'), ['show me the menu of Sweet Junction 91'])).text, /is closed right now[^]*Open now in Bengaluru/);
});

test('a dish known only by its id gets its name back; one with an allergen is refused by name', async () => {
  const prawns = await talk(user('Chennai', { diet: 'nonveg', allergens: ['prawns'] }), ['Add D0576 to my cart and order it']);
  assert.match(prawns.text, /can't order crab masala for you: it contains shellfish/);
  assert.deepEqual(options(prawns), ['Fish Fry', 'Veg Thali'], 'fish is closer to crab than a thali is');
  assert.deepEqual(prawns.cart, []);
  assert.deepEqual((await talk(user('Chennai', { diet: 'nonveg', allergens: ['prawns'] }), ['add D0577 and D0578'])).cart, ['1 Veg Thali']);
});

test('nearest is by distance, and a place without a name is no restaurant called that', async () => {
  const token = await user('Bengaluru'), near = await talk(token, ['which is the nearest chinese restaurant?']);
  const km = [...near.text.matchAll(/([\d.]+) km away/g)].map((m) => Number(m[1]));
  assert.ok(km.length > 1 && km.every((v, i) => !i || v >= km[i - 1]!), near.text);
  for (const say of ['hakka noodles from a nearby place', 'hakka noodles from wherever is fastest', "hakka noodles from any place that's open", 'hakka noodles from a place that can deliver quickly']) {
    assert.deepEqual((await talk(user('Bengaluru'), [say])).cart, ['1 Veg Hakka Noodles'], say);
  }
});

test('no, not yet and let me think all keep the order from going out', async () => {
  for (const say of ['hmm no, forget it', 'actually, never mind', "no don't", 'wait, not yet', 'uh no', 'ok cancel', "don't order it yet", 'hmm not sure', 'let me think about it', 'maybe later', 'one minute']) {
    const token = await user('Bengaluru'), t = await talk(token, ['order a masala dosa', say]);
    assert.ok(!t.events.some((e) => e.type === 'order'), say);
    assert.deepEqual(t.cart, ['1 Masala Dosa'], say);
  }
  const waiting = await talk(user('Bengaluru'), ['order a masala dosa', 'let me think about it', 'yes']);
  assert.ok(waiting.events.some((e) => e.type === 'order'), 'after thinking about it, a yes is a yes');
});
