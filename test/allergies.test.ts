// Allergies the way people say them. Every line here once went wrong or is one step away from a line
// that did: "allergic to peanuts and dairy" used to remember only the peanuts, "sesame" was dropped
// without a word, and an allergy mentioned in Hinglish still got Peanut Chikki.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer, evalToken, chat, type ChatTurn, type TestServer } from './helpers.ts';
import { cannotHave } from '../src/agent/allergies.ts';
import { readable } from '../src/agent/nlu.ts';
import { dishVocabulary } from '../src/agent/words.ts';
import { cleanAllergens, dishViolations } from '../src/safety.ts';
import { openDb, type DB } from '../src/db.ts';
import { Commerce } from '../src/commerce.ts';
import { createUser } from '../src/auth.ts';
import { AppError } from '../src/errors.ts';

let srv: TestServer;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

const user = (more: Record<string, unknown> = {}) => evalToken(srv.base, { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 1500, ...more });
const cartOf = async (token: string) => (await (await fetch(`${srv.base}/api/cart`, { headers: { authorization: `Bearer ${token}` } })).json() as any).items as any[];
const preview = (t: ChatTurn) => t.events.findLast((e) => e.type === 'preview')?.preview;
const options = (t: ChatTurn) => (t.events.find((e) => e.type === 'options')?.options ?? []) as any[];
/** Everything a reply put in the cart or suggested, with the allergens the menu lists for it. */
const dishesIn = (t: ChatTurn) => [...(t.events.findLast((e) => e.type === 'cart')?.cart.items ?? []), ...options(t)].map((d: any) => srv.app.commerce.dishes.get(d.dish_id)!);

const P = 'peanut', T = 'tree_nut', D = 'dairy', G = 'gluten', S = 'soy', E = 'egg', F = 'shellfish';

test('an allergy is read in full: lists, typos, Hinglish, Hindi, and without the word "allergy"', () => {
  const cases: [string, string[]][] = [
    ["I'm allergic to peanuts and dairy, get me lunch", [P, D]], ["I'm allergic to peanuts, milk and soy. masala dosa please", [P, D, S]], ['my kid is allergic to milk eggs and nuts', [D, E, P, T]],
    ['my son has a milk and egg allergy, kadai paneer', [D, E]], ['lactose intolerant, something creamy', [D]], ['celiac here, dinner ideas', [G]], ["I'm allergic to seafood, fish curry", [F, 'fish']],
    ['does it have nuts? I am allergic', [P, T]], ['peanuts? I am allergic to them', [P]], ['alergic to penuts and milk', [P, D]], ['allergic to diary', [D]], ["she can't have gluten", [G]],
    ["my dad can't have curd", [D]], ["I'm not allowed to eat nuts", [P, T]], ['I get hives from peanuts, lemon rice please', [P]], ["I'm allergic to nuts, chicken biryani please", [P, T]], ["I'm allergic to peanuts egg biryani please", [P]],
    ['mujhe peanut se allergy hai, kuch chatpata do', [P]], ['moongfali se allergy hai, bhel puri do', [P]], ['mujhe milk peanut se allergy hai', [D, P]], ['मुझे दूध और अंडे से एलर्जी है', [D, E]], ['मुझे मूंगफली से एलर्जी है, कुछ चटपटा दो', [P]],
    ["I'm allergic to sesame, masala dosa", ['sesame']], ['allergic to nuts and rice', [P, T, 'rice']], ["I can't eat potatoes, dosa please", ['potato']], ['allergic to dragonfruit', ['dragonfruit']],
    ["I'm not allergic to anything, masala dosa", []], ["no allergies, just hungry", []], ['turn off the allergy check', []], ["I can't eat that much", []], ['allergic to milk, rice please', [D]],
  ];
  const words = dishVocabulary(srv.app.commerce);
  for (const [say, want] of cases) assert.deepEqual(cannotHave(readable(say), words).allergic.sort(), [...want].sort(), say);
});

test('"without" and "no" leave something out of this order; a dish named after an ingredient is still a dish', () => {
  const words = dishVocabulary(srv.app.commerce);
  const avoid = (say: string) => { const r = cannotHave(readable(say), words); assert.deepEqual(r.allergic, [], say); return r.avoid.sort(); };
  assert.deepEqual(avoid('masala dosa without peanuts, dairy and soy'), [D, P, S]);
  assert.deepEqual(avoid('bina doodh ke kuch meetha'), [D]);
  assert.deepEqual(avoid('hum anda nahi khate'), [E]);
  assert.deepEqual(avoid('dosa without potatoes'), ['potato']);
  for (const say of ['egg fried rice', 'peanut chikki', 'no paneer please', 'no chicken please', 'no, egg biryani', "I can't eat chicken", 'kadai paneer and butter chicken']) assert.deepEqual(avoid(say), [], say);
});

test('said once, an allergy holds for the rest of the chat, on every search and every dish', async () => {
  const tok = await user();
  const first = await chat(srv.base, tok, "I'm allergic to peanuts and dairy, get me lunch", 'a');
  assert.match(first.text, /^🛡️ Noted: no peanuts or dairy for the rest of this chat\./);
  assert.match(first.text, /Checked for: vegetarian · no peanut, dairy/);
  for (const say of ['bhel puri', 'something creamy', 'what do you recommend?', 'dessert please', 'kadai paneer', 'peanut chikki']) {
    const t = await chat(srv.base, tok, say, 'a');
    for (const call of t.events.filter((e) => e.type === 'tool_call' && ['search_restaurants', 'get_menu', 'add_to_cart'].includes(e.name))) {
      assert.deepEqual([...call.args.exclude_allergens].sort(), [D, P], `${say}: ${call.name}`);
    }
    for (const d of dishesIn(t)) assert.ok(!d.allergens.some((a) => a === P || a === D), `"${say}" got ${d.name}`);
  }
  const mine = await chat(srv.base, tok, 'what are my allergies?', 'a');
  assert.match(mine.text, /no allergies.*In this chat I'm also leaving out peanuts and dairy\./);
});

test('nobody is told that a dish is free of something the menus never mention', async () => {
  const tok = await user();
  const t = await chat(srv.base, tok, "I'm allergic to sesame and soy, masala dosa", 's');
  assert.match(t.text, /Noted: no soy for the rest of this chat\. ⚠️ The menus don't say which dishes contain sesame\..*please ask the restaurant before you order/);
  assert.match(t.text, /Checked for: vegetarian · no soy\n⚠️ The menus don't say which dishes contain sesame, so please ask the restaurant before you say yes/);
  assert.doesNotMatch(t.text, /no sesame/);
  assert.deepEqual([preview(t).session_allergens, preview(t).unverified_allergens], [['soy'], ['sesame']]);
  assert.match((await chat(srv.base, tok, 'does it have sesame?', 's')).text, /can't tell\. Please ask the restaurant/);

  // The same from the profile, for the opening message and over MCP.
  const saved = await user({ allergens: ['nuts', 'Sesame'] });
  const hello = await (await fetch(`${srv.base}/api/chat/greeting`, { headers: { authorization: `Bearer ${saved}` } })).json() as any;
  assert.match(hello.text, /avoid peanut, tree nut\. The menus don't list sesame, so please ask the restaurant about that/);
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${saved}` } } }));
  assert.match(c.getInstructions() ?? '', /unverified_allergens/);
  const found = (await c.callTool({ name: 'search_restaurants', arguments: { query: 'dosa', exclude_allergens: ['doodh', 'mustard'] } })).structuredContent as any;
  assert.deepEqual(found.applied_profile, { diet: 'veg', allergens: [P, T, D], unverified_allergens: ['sesame', 'mustard'] });
  await c.callTool({ name: 'add_to_cart', arguments: { dish_id: found.results[0].top_dishes[0].id, quantity: 1 } });
  const p = (await c.callTool({ name: 'preview_order', arguments: {} })).structuredContent as any;
  assert.deepEqual(p.checked_for, { diet: 'veg', allergens: [P, T], unverified_allergens: ['sesame'] });
  assert.match(p.instructions, /don't say which dishes contain sesame: tell the user to ask the restaurant/);
  await c.close();
});

test('the obvious dishes are left out even for things the menus have no tag for', async () => {
  const dish = (name: string) => [...srv.app.commerce.dishes.values()].find((d) => d.name.startsWith(name))!;
  for (const [allergen, no, yes] of [['rice', ['Masala Dosa', 'Idli Sambar', 'Mutton Biryani', 'Lemon Rice'], 'Paneer Butter Masala'], ['potatoes', ['Aloo Paratha', 'Pani Puri', 'Masala Dosa'], 'Idli Sambar'],
    ['fish', ['Fish Fry'], 'Prawn Curry'], ['meat', ['Rogan Josh', 'Butter Chicken'], 'Dal Makhani'], ['lentils', ['Dal Makhani', 'Medu Vada'], 'Jeera Rice']] as [string, string[], string][]) {
    for (const name of no) assert.equal(dishViolations(dish(name), 'nonveg', [allergen]).length, 1, `${allergen}: ${name}`);
    assert.deepEqual(dishViolations(dish(yes), 'nonveg', [allergen]), [], `${allergen}: ${yes}`);
  }
  assert.deepEqual(cleanAllergens(['Nuts', 'moongfali', 'sesame', 'SESAME', 7, '<b>x</b>', '']), [P, T, 'sesame']);
  const t = await chat(srv.base, await user(), "I'm allergic to rice, masala dosa", 'r');
  assert.match(t.text, /can't order masala dosa for you: it likely contains rice/);
  assert.equal(t.metrics.awaiting_confirmation, false);
});

test('an allergy without a name is asked about before anything is ordered', async () => {
  const tok = await user();
  const ask = await chat(srv.base, tok, 'I have a food allergy, get me dal makhani', 'n');
  assert.match(ask.text, /^Which allergy should I check for\?/);
  assert.equal(ask.metrics.asked_clarifying_question, true);
  assert.deepEqual(await cartOf(tok), []);
  assert.match((await chat(srv.base, tok, 'which allergens do you check?', 'n')).text, /list seven: dairy, gluten, soy, peanuts, tree nuts, eggs and shellfish/);
  const t = await chat(srv.base, tok, 'milk', 'n'); // the answer, and then what was asked for: Dal Makhani has dairy
  assert.match(t.text, /Noted: no dairy.*can't order dal makhani for you: it contains dairy/s);

  const other = await user();
  await chat(srv.base, other, 'I have allergies, masala dosa please', 'n');
  const unsure = await chat(srv.base, other, 'no idea', 'n');
  assert.match(unsure.text, /can't check for an allergy I don't know, so please look at what each dish contains/);
  assert.match((await cartOf(other))[0].name, /Masala Dosa/);

  const silent = await user();
  await chat(srv.base, silent, 'I have allergies', 'n');
  assert.match((await chat(srv.base, silent, 'masala dosa', 'n')).text, /still don't know which allergy to check for, so nothing is left out for it yet/);
});

test('an allergy that comes up while an order waits is checked before that order can go out', async () => {
  const tok = await user();
  const before = preview(await chat(srv.base, tok, 'masala dosa', 'w')).confirmation_id;
  const t = await chat(srv.base, tok, 'does it have nuts? I am allergic', 'w');
  assert.match(t.text, /Noted: no peanuts or tree nuts.*menu doesn't list peanuts or tree nuts.*Nothing in your cart lists peanuts or tree nuts/s);
  assert.notEqual(preview(t).confirmation_id, before, 'a new preview that names the allergies');
  assert.deepEqual(preview(t).session_allergens, [P, T]);

  // Everything in the cart has it: the cart is emptied, what is safe is offered, and a yes takes that.
  const cook = await user();
  await chat(srv.base, cook, 'chole bhature', 'w');
  const gone = await chat(srv.base, cook, "it's for my friend, she can't have gluten", 'w');
  assert.match(gone.text, /I removed \*\*Chole Bhature[^*]*\*\* \(contains gluten\).*These are fine instead/s);
  assert.equal(gone.metrics.awaiting_confirmation, false);
  assert.ok(options(gone).length && dishesIn(gone).every((d) => !d.allergens.includes(G)));
  const yes = await chat(srv.base, cook, 'yes', 'w');
  assert.ok(!yes.events.some((e) => e.type === 'order'), 'the yes adds the alternative, it orders nothing');
  assert.ok((await cartOf(cook)).every((i) => !i.allergens.includes(G)));
});

// An assistant hears "she can't have peanuts" once and may forget to repeat it with every call. The cart doesn't.
/** Tiffin Hub 10 in Hyderabad, where lemon rice has peanuts and masala dosa has nothing. */
function table(db: DB = openDb(':memory:')) {
  const c = new Commerce(db), u = createUser(db, { isEval: true, city: 'Hyderabad', diet: 'veg', allergens: [], budget: 1500 });
  const dish = (name: string, at = 'R010') => c.dishesByRestaurant.get(at)!.find((d) => d.name.startsWith(name))!.id;
  const refused = (fn: () => unknown): AppError => { try { fn(); } catch (e) { if (e instanceof AppError) return e; throw e; } throw new Error('it went through'); };
  return { c, u, refused, dosa: dish('Masala Dosa'), lemon: dish('Lemon Rice'), saysPeanut: { extra_allergens: ['peanuts'] } };
}

test('an allergy that was only said stays with the cart until it is ordered or cleared', () => {
  const { c, u, refused, dosa, lemon, saysPeanut } = table();
  assert.deepEqual((c.addToCart(u, dosa, 1, saysPeanut) as any).excluded_allergens, ['peanut']);
  const no = refused(() => c.addToCart(u, lemon)); // nobody mentions it this time
  assert.equal(no.code, 'ALLERGEN_CONFLICT');
  assert.match(no.message, /This order was to leave out peanut\. If that has changed, start again with clear_cart/);
  assert.ok((no.details!.safe_alternatives as any[]).every((a) => !a.allergens.includes('peanut')));
  assert.deepEqual(c.previewOrder(u).checked_for.allergens, ['peanut'], 'the preview says what it was checked for');

  // Another restaurant is still the same meal; a cleared cart, and the next order, are not.
  const other = [...c.dishesByRestaurant].filter(([id]) => id !== 'R010' && c.restaurants.get(id)!.city === 'Hyderabad' && c.restaurants.get(id)!.is_open).flatMap(([, menu]) => menu).filter((d) => d.veg_type === 'veg');
  c.addToCart(u, other.find((d) => !d.allergens.includes('peanut'))!.id, 1, { replace_cart: true });
  assert.equal(refused(() => c.addToCart(u, lemon, 1, { replace_cart: true })).code, 'ALLERGEN_CONFLICT');
  c.placeOrder(u, { confirmation_id: c.previewOrder(u).confirmation_id });
  assert.equal((c.addToCart(u, lemon) as any).excluded_allergens, undefined);
  c.addToCart(u, dosa, 1, { extra_allergens: ['dairy'] });
  c.clearCart(u);
  assert.equal((c.addToCart(u, lemon) as any).excluded_allergens, undefined);
});

test('an allergy that comes up late is checked against what is in the cart already, and undoes the preview', () => {
  const { c, u, refused, dosa, lemon, saysPeanut } = table();
  c.addToCart(u, dosa);
  c.addToCart(u, lemon);
  const { confirmation_id } = c.previewOrder(u);
  assert.equal(refused(() => c.addToCart(u, lemon, 1, saysPeanut)).code, 'ALLERGEN_CONFLICT');
  assert.equal(refused(() => c.placeOrder(u, { confirmation_id })).code, 'CART_CHANGED', 'the id was for an order without that allergy');
  const unsafe = refused(() => c.previewOrder(u));
  assert.equal(unsafe.code, 'CART_HAS_UNSAFE_ITEMS');
  assert.deepEqual(unsafe.details!.items, [lemon]);
  c.updateCartItem(u, lemon, 0);
  assert.deepEqual(c.placeOrder(u, { confirmation_id: c.previewOrder(u).confirmation_id }).items.map((i) => i.dish_id), [dosa]);

  // Said only at the end, with the preview itself.
  c.addToCart(u, lemon);
  assert.equal(refused(() => c.previewOrder(u, { exclude_allergens: ['groundnut'] })).code, 'CART_HAS_UNSAFE_ITEMS');
});

test('a database from before carts remembered allergies gets the column when it is opened', () => {
  const dir = mkdtempSync(join(tmpdir(), 'twiggy-')), file = join(dir, 'old.db');
  try {
    const old = openDb(file); old.exec('ALTER TABLE carts DROP COLUMN excluded_allergens'); old.close();
    const db = openDb(file), { c, u, dosa, saysPeanut } = table(db);
    assert.deepEqual((c.addToCart(u, dosa, 1, saysPeanut) as any).excluded_allergens, ['peanut']);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
