// Every answer of every tool, checked the way strict assistants check it: against the format the server
// publishes. One field missing from that format once made such assistants throw away the whole answer
// whenever a dish wasn't served here, and no test noticed, because no test client had asked for the formats.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer, evalToken, type TestServer } from './helpers.ts';

let srv: TestServer;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

interface Schema { type?: string; properties?: Record<string, Schema>; items?: Schema; anyOf?: Schema[] }
const real = (s: Schema): Schema => s.anyOf?.find((x) => x.type !== 'null') ?? s;

/** Every field of a value, however deep: "results[].name". */
function fields(value: unknown, at = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => fields(v, `${at}[]`));
  return value && typeof value === 'object' ? Object.entries(value).flatMap(([k, v]) => [`${at}.${k}`, ...fields(v, `${at}.${k}`)]) : [];
}
/** Every field a format lists. */
function listedIn(schema: Schema = {}, at = ''): string[] {
  const s = real(schema);
  return [...Object.entries(s.properties ?? {}).flatMap(([k, v]) => [`${at}.${k}`, ...listedIn(v, `${at}.${k}`)]), ...(s.items ? listedIn(s.items, `${at}[]`) : [])];
}

test('every answer of every tool fits the format the server publishes, with no field left out of it', async () => {
  const formats = new Map<string, Set<string>>(), seen = new Map<string, Set<string>>();
  const session = async (profile: Record<string, unknown>) => {
    const client = new Client({ name: 'strict', version: '1' });
    const token = await evalToken(srv.base, { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000, ...profile });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    // From here on this client refuses any answer that doesn't fit: callTool throws.
    for (const t of (await client.listTools()).tools) formats.set(t.name, new Set(listedIn(t.outputSchema as Schema)));
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r: any = await client.callTool({ name, arguments: args });
      if (r.isError) {
        const { error } = JSON.parse(r.content[0].text);
        assert.ok(error.code && error.message, `${name}: a refusal says what is wrong`);
        return { refused: error.code as string, ...error.details };
      }
      assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent, `${name}: the text says the same as the data`);
      const got = fields(r.structuredContent), known = formats.get(name)!;
      assert.deepEqual(got.filter((f) => !known.has(f)), [], `${name} ${JSON.stringify(args)}: fields missing from the published format`);
      seen.set(name, new Set([...(seen.get(name) ?? []), ...got]));
      return r.structuredContent;
    };
    return Object.assign(call, { token });
  };

  // Search: found, not served, unsafe, closed, too dear, not understood, and every filter that words can set.
  const veg = await session({ diet: 'veg', allergens: ['peanut'] });
  for (const args of [
    {}, { query: 'something spicy' }, { query: 'dosa' }, { query: 'pizza' }, { query: 'biryani' }, { query: 'chai' }, { query: 'pancakes' }, { query: 'bhel puri' }, { query: 'chocolate brownie' },
    { query: 'hakka noodles from Sweet Junction 91' }, { query: 'Sweet Junction 91', include_closed: true }, { query: 'R013' }, { query: 'butter chicken from Desi Darbar 11' },
    { cuisine: 'Chinese', sort: 'distance' }, { cuisine: 'Italian' }, { max_price: 1 }, { exclude_allergens: ['sesame', 'milk'] },
    { query: 'something light and spicy but not too spicy, under 400 in 60 minutes, no milk, jain, not dosa' }, { query: 'mushroom dosa' }, { query: 'no chinese, mild, under 300' },
  ]) assert.ok((await veg('search_restaurants', args)).results, JSON.stringify(args));
  const meat = await session({});
  assert.ok((await meat('search_restaurants', { query: 'something non veg' })).results.length);

  // Menus: everything, with the reasons for what is unsafe, and searches that find nothing.
  for (const args of [{}, { include_unsafe: true }, { query: 'pizza' }, { query: 'spicy, within 60 minutes' }, { query: 'mild, under 300, no milk, not idli' }, { query: 'light xyzzy' }, { exclude_allergens: ['sesame'], max_price: 1 }]) {
    assert.ok((await veg('get_menu', { restaurant_id: 'R001', ...args })).dishes, JSON.stringify(args));
  }
  assert.ok((await meat('get_menu', { restaurant_id: 'R019', query: 'something with chicken, non veg, jain' })).dishes);

  // A cart from empty to ordered: refusals, an allergy that comes up late, a big order, tracking, cancelling.
  assert.equal((await meat('view_cart')).eta_minutes, null);
  assert.equal((await meat('order_history')).usual, null);
  assert.equal((await meat('get_profile')).email, null);
  assert.equal((await meat('preview_order')).refused, 'CART_EMPTY');
  assert.equal((await meat('track_order')).refused, 'ORDER_NOT_FOUND');
  const menu = (await meat('get_menu', { restaurant_id: 'R019', include_unsafe: true })).dishes as any[];
  const nuts = menu.find((d) => d.allergens.includes('peanut')), plain = menu.find((d) => !d.allergens.includes('peanut'));
  assert.ok((await meat('add_to_cart', { dish_id: nuts.id })).items.length);
  assert.equal((await meat('preview_order', { exclude_allergens: ['peanut'] })).refused, 'CART_HAS_UNSAFE_ITEMS');
  assert.ok((await meat('view_cart')).items[0].violations.length, 'the cart says which dish has to go');
  assert.ok((await meat('add_to_cart', { dish_id: nuts.id })).safe_alternatives.length);
  assert.ok((await meat('add_to_cart', { dish_id: plain.id, quantity: 2 })).excluded_allergens);
  assert.ok((await meat('update_cart_item', { dish_id: plain.id, quantity: 10 })).items);
  assert.equal((await meat('update_cart_item', { dish_id: nuts.id, quantity: 0 })).items.length, 1);
  const preview = await meat('preview_order', { max_total: 500, exclude_allergens: ['sesame'] });
  assert.deepEqual(preview.required_acknowledgements, ['confirm_high_value', 'confirm_over_budget']);
  assert.equal((await meat('place_order', { confirmation_id: 'cnf_made_up' })).refused, 'CONFIRMATION_INVALID');
  const order = await meat('place_order', { confirmation_id: preview.confirmation_id, confirm_high_value: true, confirm_over_budget: true });
  assert.equal((await meat('track_order')).order_id, order.order_id);
  assert.equal((await meat('order_history')).usual.order_count, 1);
  assert.equal((await meat('cancel_order', { order_id: order.order_id })).status, 'CANCELLED');
  assert.ok((await meat('add_to_cart', { dish_id: plain.id })).items.length);
  assert.equal((await meat('clear_cart')).item_count, 0);

  // An order shared with friends on the site is tracked like any other, and says whose dish is whose.
  await meat('add_to_cart', { dish_id: plain.id });
  const post = async (path: string, body = {}) => (await fetch(srv.base + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${meat.token}` }, body: JSON.stringify(body) })).json() as Promise<any>;
  const { group } = await post('/api/groups');
  await post(`/api/groups/${group.group_id}/lock`, { locked: true });
  const { confirmation_id } = await post(`/api/groups/${group.group_id}/preview`);
  await post(`/api/groups/${group.group_id}/order`, { confirmation_id });
  assert.equal((await meat('track_order')).items[0].yours, true);

  // The published format promises nothing that never comes, and the calls above have been through all of it.
  const cart = ['add_to_cart', 'update_cart_item', 'clear_cart', 'view_cart'], orders = ['place_order', 'track_order', 'cancel_order'];
  for (const [name, known] of formats) {
    const kin = [cart, orders].find((k) => k.includes(name)) ?? [name], came = new Set(kin.flatMap((k) => [...(seen.get(k) ?? [])]));
    assert.deepEqual([...known].filter((f) => !came.has(f)), [], `${name}: published, but never seen`);
  }
});
