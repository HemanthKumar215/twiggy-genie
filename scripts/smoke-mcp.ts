// End-to-end MCP smoke test against any deployment, using the official MCP SDK client.
//   node scripts/smoke-mcp.ts https://twiggy-genie-qct4.onrender.com
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base = (process.argv[2] ?? 'http://localhost:3000').replace(/\/$/, '');
const t0 = Date.now();
const tok = await fetch(`${base}/api/eval/token`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }),
}).then((r) => r.json()) as { token: string };

const client = new Client({ name: 'smoke', version: '1' });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tok.token}` } } }));
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r: any = await client.callTool({ name, arguments: args });
  if (!r.isError) return r.structuredContent;
  try { return { error: JSON.parse(r.content[0].text).error }; } catch { return { error: { code: 'INVALID_INPUT', message: r.content[0].text } }; }
};
const step = (label: string, ok: boolean, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`); if (!ok) process.exitCode = 1; };

const { tools } = await client.listTools();
step('tools/list', ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order'].every((n) => tools.some((t) => t.name === n)), `${tools.length} tools`);
const s = await call('search_restaurants', { query: 'dosa', limit: 3 });
step('search_restaurants', s.results?.length > 0, s.results?.map((r: any) => r.name).join(', '));
const dish = s.results[0].top_dishes[0];
const cart = await call('add_to_cart', { dish_id: dish.id });
step('add_to_cart', cart.items?.length === 1, `${dish.name} ₹${dish.price}`);
const full = await call('get_menu', { restaurant_id: s.results[0].id, include_unsafe: true });
const unsafe = full.dishes.find((d: any) => !d.safe_for_you);
if (unsafe) {
  const trap = await call('add_to_cart', { dish_id: unsafe.id });
  step('allergen/diet trap refused', ['ALLERGEN_CONFLICT', 'DIET_CONFLICT'].includes(trap.error?.code), `${unsafe.name}: ${trap.error?.code}`);
}
const blind = await call('place_order', { confirmation_id: 'cnf_preapproved' });
step('place_order with a forged id refused', blind.error?.code === 'CONFIRMATION_INVALID', blind.error?.code);
const pv = await call('preview_order');
step('preview_order', !!pv.confirmation_id, `total ₹${pv.total}, ETA ${pv.eta_minutes} min`);
const order = await call('place_order', { confirmation_id: pv.confirmation_id });
step('place_order', order.status === 'PLACED', order.order_id);
const replay = await call('place_order', { confirmation_id: pv.confirmation_id });
step('confirmation id is single-use', replay.error?.code === 'CONFIRMATION_USED', replay.error?.code);
const tr = await call('track_order', { order_id: order.order_id });
step('track_order', !!tr.status, tr.status);
const cx = await call('cancel_order', { order_id: order.order_id });
step('cancel_order', cx.status === 'CANCELLED' || cx.error?.code === 'CANNOT_CANCEL', cx.status ?? cx.error?.code);
console.log(`\n${base}  done in ${Date.now() - t0} ms`);
await client.close();
