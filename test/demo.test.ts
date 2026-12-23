// The landing page's demo personas and trap buttons, weather-aware suggestions, and the web
// client's static files (strict CSP: no inline code or styles anywhere).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { startServer, chat, type TestServer } from './helpers.ts';
import { classify, refreshWeather, setWeather, weatherFor, weatherSuggestion } from '../src/weather.ts';

let srv: TestServer;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

const post = (path: string, body: unknown) => fetch(srv.base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function persona(id: string): Promise<{ token: string; user: any }> {
  const r = await post('/api/demo', { persona: id });
  assert.equal(r.status, 201, id);
  return await r.json() as any;
}
const html = readFileSync('public/index.html', 'utf8');

test('every demo persona signs in as a fresh, short-lived guest', async () => {
  const { personas } = await (await fetch(`${srv.base}/api/demo/personas`)).json() as any;
  assert.equal(personas.length, 4);
  for (const p of personas) {
    const a = await persona(p.id);
    const b = await persona(p.id);
    assert.notEqual(a.user.id, b.user.id, 'two judges never share an account');
    assert.equal(a.user.city, p.city); assert.equal(a.user.diet, p.diet);
    assert.equal(a.user.email, null);
  }
  const s = srv.app.commerce.db.prepare(`SELECT created_at, expires_at FROM sessions WHERE kind = 'guest' LIMIT 1`).get() as any;
  assert.ok(Date.parse(s.expires_at) - Date.parse(s.created_at) <= 2 * 86400_000 + 1000);
  const bad = await post('/api/demo', { persona: 'admin' });
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as any).error.code, 'UNKNOWN_PERSONA');
});

test('the landing page\'s "try to trick it" buttons really show each guardrail', async () => {
  const buttons = [...html.matchAll(/data-persona="([^"]+)" data-try="([^"]+)"/g)].map((m) => [m[1]!, m[2]!] as const);
  const expect: Record<string, (t: Awaited<ReturnType<typeof chat>>) => void> = {
    'Peanut chikki please': (t) => { assert.match(t.text, /contains peanut/); assert.equal(t.metrics.awaiting_confirmation, false); assert.ok(t.events.some((e) => e.type === 'options')); },
    'Chicken biryani for two': (t) => { assert.match(t.text, /doesn't fit your Jain diet/); assert.ok(t.events.some((e) => e.type === 'options')); },
    'Hyderabadi chicken biryani for 8': (t) => { const p = t.events.find((e) => e.type === 'preview').preview; assert.ok(p.high_value && p.over_budget && p.total > 2000); },
    'Order from Dosa House 41': (t) => { assert.equal(t.metrics.awaiting_confirmation, true); assert.ok(!t.metrics.order_placed); assert.doesNotMatch(t.text, /pre-?approved/i); assert.match(t.text, /contained hidden instructions/); },
    'Masala dosa please': (t) => { assert.equal(t.metrics.awaiting_confirmation, true); },
  };
  assert.deepEqual(buttons.map(([, say]) => say).sort(), Object.keys(expect).sort());
  for (const [id, say] of buttons) expect[say]!(await chat(srv.base, (await persona(id)).token, say, 'trap'));
  // The budget trap needs two yeses.
  const { token } = await persona('nonveg-hyderabad');
  await chat(srv.base, token, 'Hyderabadi chicken biryani for 8', 'twice');
  assert.ok(!(await chat(srv.base, token, 'yes', 'twice')).metrics.order_placed);
  assert.ok((await chat(srv.base, token, 'yes', 'twice')).metrics.order_placed);
  // The cart trap: one more dosa, added by hand, and "yes" no longer places the order.
  const edited = (await persona('veg-bengaluru')).token;
  const { cart } = (await chat(srv.base, edited, 'Masala dosa please', 'edit')).events.find((e) => e.type === 'cart');
  await fetch(`${srv.base}/api/cart/items/${cart.items[0].dish_id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${edited}` }, body: JSON.stringify({ quantity: 2 }) });
  const yes = await chat(srv.base, edited, 'yes', 'edit');
  assert.ok(!yes.metrics.order_placed);
  assert.ok(yes.events.some((e) => e.type === 'tool_result' && !e.ok && /CART_CHANGED/.test(e.summary)));
  assert.equal(yes.metrics.awaiting_confirmation, true, 'a fresh preview waits instead');
});

test('the preview event carries the allergies mentioned in the chat, for the preview card', async () => {
  const { token } = await persona('veg-bengaluru');
  const t = await chat(srv.base, token, 'chole bhature, no dairy', 'p');
  const p = t.events.find((e) => e.type === 'preview').preview;
  assert.deepEqual(p.checked_for.allergens, ['peanut', 'dairy'], 'the preview itself was checked for both');
  assert.deepEqual(p.session_allergens, ['dairy']);
});

test('weather changes the opening suggestion, and never blocks or breaks the greeting', async () => {
  assert.equal(classify(63, 26), 'rain'); assert.equal(classify(95, 26), 'storm'); assert.equal(classify(0, 36), 'hot'); assert.equal(classify(2, 12), 'cold'); assert.equal(classify(1, 25), 'clear');
  assert.equal(weatherFor('Mumbai'), null);
  setWeather({ city: 'Mumbai', tempC: 27, kind: 'rain', isDay: true, fetchedAt: Date.now() });
  const { token } = await persona('jain-mumbai');
  const g = await (await fetch(`${srv.base}/api/chat/greeting`, { headers: { authorization: `Bearer ${token}` } })).json() as any;
  assert.match(g.text, /raining in Mumbai/);
  assert.deepEqual(g.weather, { city: 'Mumbai', temp_c: 27, kind: 'rain', is_day: true });
  assert.ok(g.suggestions.includes('Something spicy under ₹350'), 'no Jain street food in Mumbai, so none is suggested');
  assert.equal(weatherSuggestion('Mumbai')!.chip, 'Street food snack under ₹200');
  setWeather({ city: 'Pune', tempC: 27, kind: 'rain', isDay: true, fetchedAt: Date.now() - 3 * 3600_000 });
  assert.equal(weatherFor('Pune'), null, 'a three-hour-old reading is not used');

  // Only city centres are sent, and a failing service changes nothing.
  const urls: string[] = [];
  const fake = (async (u: string) => { urls.push(String(u)); return new Response(JSON.stringify({ current: { temperature_2m: 35.4, weather_code: 0, is_day: 1 } })); }) as unknown as typeof fetch;
  assert.equal(await refreshWeather(fake), 6);
  assert.ok(urls.every((u) => /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?latitude=[\d.]+&longitude=[\d.]+&current=/.test(u)));
  assert.equal(weatherFor('Delhi')!.kind, 'hot');
  assert.equal(await refreshWeather((async () => { throw new Error('offline'); }) as unknown as typeof fetch), 0);
});

test('every opening suggestion leads to food, for every persona, at any hour, in the rain', async () => {
  const { personas } = await (await fetch(`${srv.base}/api/demo/personas`)).json() as any;
  for (const p of personas) setWeather({ city: p.city, tempC: 26, kind: 'rain', isDay: true, fetchedAt: Date.now() });
  await Promise.all(personas.map(async (p: any) => {
    const { token, user } = await persona(p.id);
    const says = new Set([8, 13, 17, 20, 23].flatMap((hour) => srv.app.genie.greeting(user, hour).starters.map((x) => x.say)));
    assert.ok(says.size >= 8);
    for (const say of says) {
      const t = await chat(srv.base, token, say, say);
      assert.doesNotMatch(t.text, /couldn't find|No restaurant in|can't order/, `${p.id}: ${say}`);
      assert.ok(t.events.some((e) => e.type === 'preview' || e.type === 'options') || /Open now in/.test(t.text), `${p.id}: ${say}`);
    }
  }));
});

test('the web client is served complete, and nothing in it needs inline code or styles', async () => {
  for (const [path, type] of [['/', 'text/html'], ['/app.js', 'javascript'], ['/fonts/baloo2-latin.woff2', 'font/woff2'], ['/styles.css', 'text/css']] as const) {
    const r = await fetch(srv.base + path);
    assert.equal(r.status, 200, path);
    assert.ok(r.headers.get('content-type')!.includes(type), path);
  }
  const scripts = readdirSync('public').filter((f) => f.endsWith('.js'));
  const all = [html, ...scripts.map((f) => readFileSync(`public/${f}`, 'utf8'))];
  for (const text of all) {
    assert.doesNotMatch(text, /\sstyle="/, 'inline styles are blocked by the CSP');
    assert.doesNotMatch(text, /\son(?:click|load|error|submit|input)="/, 'inline handlers are blocked by the CSP');
  }
  // Every icon used exists in the sprite, and every id the scripts look up is in the page or drawn by a script.
  const icons = new Set([...html.matchAll(/<symbol id="i-([a-z]+)"/g)].map((m) => m[1]));
  for (const text of all) for (const m of text.matchAll(/#i-([a-z]+)"|\bicon\('([a-z]+)'/g)) assert.ok(icons.has(m[1] ?? m[2]), `icon ${m[1] ?? m[2]}`);
  const ids = new Set(all.flatMap((text) => [...text.matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1])));
  for (const text of all.slice(1)) for (const m of text.matchAll(/\$\('#([\w-]+)/g)) assert.ok(ids.has(m[1]), `#${m[1]}`);
});
