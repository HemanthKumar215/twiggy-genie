// People don't talk in search filters. These are the loose phrasings that once went wrong ("I don't
// want dosa today" ordered a dosa) and the ones that name a feeling instead of a dish.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, evalToken, chat, type ChatTurn, type TestServer } from './helpers.ts';
import { parse, splitRefusals } from '../src/agent/nlu.ts';
import { dishNames, dishVocabulary, placeNames } from '../src/agent/rules.ts';

let srv: TestServer;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

const user = (city = 'Bengaluru', diet = 'veg', more: Record<string, unknown> = {}) => evalToken(srv.base, { city, diet, allergens: [], budget: 1500, ...more });
const read = (m: string) => parse(m, dishVocabulary(srv.app.commerce), dishNames(srv.app.commerce), placeNames(srv.app.commerce)) as any;
const cartOf = (t: ChatTurn) => (t.events.findLast((e) => e.type === 'cart')?.cart.items ?? []) as any[];
const offered = (t: ChatTurn) => (t.events.find((e) => e.type === 'options')?.options ?? []) as any[];
/** Every dish a reply put in the cart or suggested. */
const dishesIn = (t: ChatTurn) => [...cartOf(t), ...offered(t)].map((d) => d.name as string);

test('what someone refuses is never what they get', async () => {
  const cases: [string, RegExp][] = [
    ["I don't want dosa today", /dosa/i], ['not in the mood for rice', /rice|biryani|khichdi/i], ['surprise me but nothing fried', /fried|fry|vada|puri|bhature|manchurian/i],
    ["I'm bored of dosa, give me a change", /dosa/i], ['no paneer please', /paneer/i], ['dosa nahi chahiye', /dosa/i], ['something other than dosa for dinner', /dosa/i],
    ['I had dosa for breakfast, get me something for dinner', /dosa/i], ['I hate paneer, order lunch', /paneer/i], ['get me something without rice and under 250', /rice|biryani|khichdi/i],
  ];
  await Promise.all(cases.map(async ([say, refused]) => {
    const got = dishesIn(await chat(srv.base, await user(), say)); // a user each: the cart belongs to the user, not to the chat
    assert.ok(got.length, `"${say}" still gets a suggestion`);
    for (const name of got) assert.doesNotMatch(name, refused, `"${say}" got ${name}`);
  }));
});

test('a refusal only covers what it names', () => {
  assert.deepEqual(read('not dosa but idli').c.dishTerms, ['idli']);
  assert.deepEqual(read('no, dosa').c.dishTerms, ['dosa'], 'a correction, not a refusal');
  assert.deepEqual(read("don't forget the dosa").c.dishTerms, ['dosa']);
  const mild = read('not too spicy biryani').c;
  assert.deepEqual([mild.dishTerms, mild.maxSpice, mild.minSpice], [['biryani'], 2, null]);
  const nuts = read("veg biryani, I don't want nuts in it").c;
  assert.deepEqual([nuts.dishTerms, nuts.allergens], [['veg', 'biryani'].filter((w) => nuts.dishTerms.includes(w)), ['peanut', 'tree_nut']]);
  assert.equal(read("I don't want spicy food").c.maxSpice, 2);
  assert.equal(read("don't want anything heavy").c.light, true);
  assert.equal(read("I'm not vegetarian, get me biryani").c.vegOnly, false);
  assert.equal(read("I don't eat meat, suggest something").c.vegOnly, true);
  assert.equal(read('no onion no garlic dal makhani').c.jain, true);
  assert.deepEqual(read('no onion no garlic dal makhani').c.dishTerms, ['dal', 'makhani']);
  assert.deepEqual(read('anything but south indian').c.avoidCuisines, ['South Indian']);
  assert.deepEqual(read('no paneer please').c.allergens, [], 'not wanting paneer is not a dairy allergy');
  assert.deepEqual(splitRefusals('masala dosa under 300').refused, []);
});

test('a refusal holds for the rest of the chat, until that dish is asked for by name', async () => {
  const tok = await user();
  await chat(srv.base, tok, "I don't want dosa today", 'r');
  assert.ok(dishesIn(await chat(srv.base, tok, 'what do you recommend?', 'r')).every((n) => !/dosa/i.test(n)));
  assert.match(cartOf(await chat(srv.base, tok, 'actually get me a dosa', 'r'))[0].name, /Dosa/);
});

test('a feeling instead of a dish: suggestions that suit, and nothing in the cart yet', async () => {
  const cases: [string, RegExp][] = [
    ['my stomach is upset, what should I have', /khichdi|idli|upma|rice/i], ['something my grandmother would eat, she has no teeth', /khichdi|idli|upma|custard|dal/i],
    ['I just got back from the gym', /paneer|sprouts|dal/i], ['what goes well with a rainy evening', /vada|pav|paneer|manchurian/i], ['something crunchy', /vada|dosa|puri|manchurian/i],
    ['kal se kuch nahi khaya, pet bhar ke khana hai', /biryani|bhature|pav bhaji|thali|paneer/i],
  ];
  const tok = await user();
  await Promise.all(cases.map(async ([say, suits]) => {
    const t = await chat(srv.base, tok, say, say);
    assert.ok(offered(t).length, say);
    for (const o of offered(t)) assert.match(o.name, suits, `"${say}" got ${o.name}`);
    assert.deepEqual(cartOf(t), [], say);
  }));
  const kid = offered(await chat(srv.base, tok, 'my toddler hates chillies, can you find her lunch', 'kid'));
  assert.ok(kid.length && kid.every((o) => o.spice_level <= 2));
  const three = offered(await chat(srv.base, tok, 'feeding three hungry teenagers after football, budget is 900', 'three'));
  assert.ok(three.length && three.every((o) => o.quantity === 3 && o.price * 3 <= 900));
});

test('moods respect the profile: a Jain guest with an upset stomach gets Jain food', async () => {
  const tok = await user('Mumbai', 'jain', { allergens: ['dairy'] });
  for (const o of offered(await chat(srv.base, tok, 'my stomach is upset', 'j'))) {
    assert.equal(srv.app.commerce.dishes.get(o.dish_id)?.jain_friendly, true, o.name);
    assert.ok(!o.allergens.includes('dairy'), o.name);
  }
});

test('"dosa or idli?" offers one of each and leaves the choice to the person', async () => {
  const tok = await user();
  for (const say of ['dosa or idli?', "I can't decide between dosa and idli", 'dosa ya idli']) {
    const t = await chat(srv.base, tok, say, say);
    assert.deepEqual(offered(t).map((o) => /dosa/i.test(o.name) ? 'dosa' : 'idli'), ['dosa', 'idli'], say);
    assert.deepEqual(cartOf(t), [], say);
  }
});

test('remarks about the order on screen', async () => {
  const start = async (id: string, first = 'masala dosa') => { const tok = await user(); await chat(srv.base, tok, first, id); return tok; };
  let tok = await start('wife');
  assert.equal(cartOf(await chat(srv.base, tok, 'actually my wife wants one as well', 'wife'))[0].quantity, 2);
  tok = await start('trade');
  assert.deepEqual(cartOf(await chat(srv.base, tok, 'remove it and get idli instead', 'trade')).map((i) => i.name.split(' (')[0]), ['Idli Sambar']);
  tok = await start('size');
  assert.match(cartOf(await chat(srv.base, tok, 'a smaller one', 'size'))[0].name, /Masala Dosa \(Regular\)/);
  tok = await start('price');
  const cheaper = await chat(srv.base, tok, "hmm that's a bit pricey for me", 'price');
  assert.ok(dishesIn(cheaper).length && [...cartOf(cheaper), ...offered(cheaper)].every((d) => (d.price ?? d.unit_price) < 272), cheaper.text);

  // Nothing here says what to change, so nothing changes and the preview keeps waiting for its yes.
  for (const say of ["that's too much food", 'can it come sooner?', 'I changed my mind about the drink', 'no chutney']) {
    tok = await start(say);
    const t = await chat(srv.base, tok, say, say);
    assert.deepEqual(cartOf(t), [], say);
    assert.equal(t.metrics.awaiting_confirmation, true, say);
  }
});

test('what was said before the question still counts after the answer', async () => {
  const tok = await user();
  const ask = await chat(srv.base, tok, "I'm hungry, budget 300, for two", 'c');
  assert.equal(ask.metrics.asked_clarifying_question, true);
  const [line] = cartOf(await chat(srv.base, tok, 'pani puri', 'c'));
  assert.equal(line.quantity, 2);
  assert.ok(line.line_total <= 300, `₹${line.line_total}`);
});

test('places people come from are not restaurants, regions are cuisines, and ₹300 is not 300 plates', () => {
  assert.equal(read('I just got back from the gym').c.restaurantText, null);
  assert.equal(read('something from Kerala').c.cuisine, 'South Indian');
  assert.equal(read('order from Sweet Corner 85').c.restaurantText, 'sweet corner 85');
  const c = read('biryani for 300').c;
  assert.deepEqual([c.maxTotal, c.quantity], [300, null]);
  assert.equal(read('party at my place, 6 people').c.quantity, 6);
});

// ------------------------------------------------------------------ restaurants by name
test('a restaurant is recognised by its name, although the names are made of food words', async () => {
  // Sweet Corner 85 cooks South Indian food: its name used to bring desserts from another place.
  const menus: [string, string, string, string][] = [
    ['Sweet Corner 85', 'Sweet Corner 85', 'Bengaluru', 'veg'], ['chaat hub', 'Chaat Hub 1', 'Bengaluru', 'veg'], ['show me sweet corner please', 'Sweet Corner 85', 'Bengaluru', 'veg'],
    ['is Biryani Express 31 open?', 'Biryani Express 31', 'Bengaluru', 'veg'], ['Dosa House 41', 'Dosa House 41', 'Pune', 'eggetarian'], ['what does chaat hub 1 have?', 'Chaat Hub 1', 'Bengaluru', 'veg'],
  ];
  await Promise.all(menus.map(async ([say, name, city, diet]) => {
    const t = await chat(srv.base, await user(city, diet), say);
    assert.ok(t.text.includes(`**${name}** is open`), `"${say}" got: ${t.text}`);
    assert.ok(offered(t).length && offered(t).every((o) => o.restaurant_name === name), say);
    assert.deepEqual(cartOf(t), [], `"${say}" only looks`);
  }));
  const dishes: [string, RegExp, string][] = [
    ['Sweet Corner 85 masala dosa', /Masala Dosa/, 'Sweet Corner 85'], ['medu vada at chaat hub 1', /Medu Vada/, 'Chaat Hub 1'], ['idli chaat hub', /Idli/, 'Chaat Hub 1'],
    ['Sweet Corner 85, nothing with dosa', /^(?!.*Dosa)/, 'Sweet Corner 85'], ['masala dosa but not from Sweet Corner 85', /Masala Dosa/, 'Chaat Hub 1'],
  ];
  await Promise.all(dishes.map(async ([say, dish, place]) => {
    const t = await chat(srv.base, await user(), say);
    assert.match(cartOf(t)[0]?.name ?? '', dish, `"${say}" got: ${t.text}`);
    assert.ok(t.text.includes(`Order preview: ${place}`), `"${say}" got: ${t.text}`);
  }));
  assert.match((await chat(srv.base, await user(), 'pizza at Sweet Corner 85')).text, /^Sweet Corner 85 doesn't have pizza/);
  assert.match((await chat(srv.base, await user(), 'do you have Dominos?')).text, /couldn't find a restaurant called "Dominos"/);
});

test('"did you mean ...?" takes the next yes, so it never places the order that was waiting', async () => {
  for (const [say, after] of [['Spice House 7', /cart from Sweet Corner 85 to check first/], ['order from Spice Kitchen 7', /\*\*Spice Kitchen 79\*\* is open/], ['menu of Spice Kitchen 7', /\*\*Spice Kitchen 79\*\* is open/]] as const) {
    const tok = await user();
    assert.equal((await chat(srv.base, tok, 'masala dosa', say)).metrics.awaiting_confirmation, true);
    const asked = await chat(srv.base, tok, say, say);
    assert.match(asked.text, /Did you mean/, say);
    assert.equal(asked.metrics.awaiting_confirmation, false, say);
    const yes = await chat(srv.base, tok, 'yes', say);
    assert.equal(yes.metrics.order_placed, null, say);
    assert.match(yes.text, after, say);
  }
});

test("not from there: the same dish from another place, and only once that's agreed to", async () => {
  const tok = await user();
  await chat(srv.base, tok, 'masala dosa', 'n');
  const other = await chat(srv.base, tok, "I don't like Sweet Corner 85", 'n');
  assert.ok(offered(other).length && offered(other).every((o) => /Masala Dosa/.test(o.name) && o.restaurant_name !== 'Sweet Corner 85'), other.text);
  const yes = await chat(srv.base, tok, 'yes', 'n');
  assert.equal(yes.metrics.order_placed, null);
  assert.match(yes.text, /Order preview: Chaat Hub 1/);
});

test('with two dishes in the cart, a vague change goes to the dish it fits', async () => {
  const after = async (say: string) => {
    const tok = await user();
    const [dosa, vada] = cartOf(await chat(srv.base, tok, 'masala dosa and medu vada', say));
    assert.ok(dosa.spice_level > vada.spice_level && vada.unit_price > dosa.unit_price);
    const now = cartOf(await chat(srv.base, tok, say, say));
    return { dosa: now.some((i) => i.dish_id === dosa.dish_id), vada: now.some((i) => i.dish_id === vada.dish_id) };
  };
  const [milder, cheaper, named] = await Promise.all([after('something less spicy'), after('something cheaper'), after('the vada is too spicy')]);
  assert.deepEqual(milder, { dosa: false, vada: true }, 'the spicier one goes');
  assert.deepEqual(cheaper, { dosa: true, vada: false }, 'the dearer one goes');
  assert.deepEqual(named, { dosa: true, vada: false }, 'the one they name goes');
});
