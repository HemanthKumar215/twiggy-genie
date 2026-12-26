// Pre-launch security checks, run against the real app over HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scryptSync, randomBytes } from 'node:crypto';
import { startServer, evalToken, type TestServer } from './helpers.ts';
import { verifyPasswordAsync } from '../src/auth.ts';

let srv: TestServer;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

const post = (path: string, body: unknown, token?: string, headers: Record<string, string> = {}) => fetch(srv.base + path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const get = (path: string, token?: string, headers: Record<string, string> = {}) =>
  fetch(srv.base + path, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
const signup = async (email: string, password = 'correct horse battery') => {
  const r = await post('/api/auth/signup', { email, password, city: 'Bengaluru', diet: 'veg' });
  return { status: r.status, body: await r.json() as any };
};

test('security headers on pages and API; no X-Powered-By; API responses are not cached', async () => {
  for (const path of ['/', '/api/eval/nope']) {
    const r = await get(path);
    const h = r.headers;
    assert.match(h.get('content-security-policy') ?? '', /default-src 'self'.*script-src 'self'.*frame-ancestors 'none'/);
    assert.equal(h.get('x-frame-options'), 'DENY');
    assert.equal(h.get('x-content-type-options'), 'nosniff');
    assert.equal(h.get('referrer-policy'), 'no-referrer');
    assert.match(h.get('permissions-policy') ?? '', /camera=\(\)/);
    assert.equal(h.get('x-powered-by'), null);
  }
  assert.equal((await get('/api/eval/nope')).headers.get('cache-control'), 'no-store');
});

test('HSTS is sent over HTTPS (behind the proxy) and not over plain HTTP', async () => {
  assert.equal((await get('/health')).headers.get('strict-transport-security'), null);
  const r = await get('/health', undefined, { 'x-forwarded-proto': 'https' });
  assert.match(r.headers.get('strict-transport-security') ?? '', /max-age=31536000/);
});

test('the web app has no inline scripts or handlers, so the strict CSP cannot break it', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'inline <script>');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'inline event handler');
  assert.doesNotMatch(html, /\sstyle\s*=/i, 'inline style attribute');
});

test('passwords: stored with strong scrypt, never in plain text; legacy hashes still verify; limits enforced', async () => {
  const { status, body } = await signup('hash@test.test');
  assert.equal(status, 201);
  const row = (srv.app as any).commerce.db.prepare('SELECT password_hash FROM users WHERE email = ?').get('hash@test.test');
  assert.match(row.password_hash, /^scrypt2\$16384\$8\$5\$/);
  assert.ok(!row.password_hash.includes('correct horse'));
  assert.ok(body.token);
  const salt = randomBytes(16);
  const legacy = `scrypt$${salt.toString('base64')}$${scryptSync('old password', salt, 32).toString('base64')}`;
  assert.equal(await verifyPasswordAsync('old password', legacy), true);
  assert.equal(await verifyPasswordAsync('wrong password', legacy), false);
  assert.equal((await signup('short@test.test', 'short')).status, 400);
  assert.equal((await signup('long@test.test', 'x'.repeat(300))).status, 400);
});

test('login: same error for unknown email and wrong password; SQL-like input is inert', async () => {
  await signup('login@test.test');
  const a = await post('/api/auth/login', { email: 'login@test.test', password: 'wrong password!' });
  const b = await post('/api/auth/login', { email: 'nobody@test.test', password: 'wrong password!' });
  const c = await post('/api/auth/login', { email: "' OR 1=1 --", password: "' OR '1'='1" });
  for (const r of [a, b, c]) {
    assert.equal(r.status, 401);
    assert.equal(((await r.json()) as any).error.code, 'INVALID_CREDENTIALS');
  }
  const ok = await post('/api/auth/login', { email: 'login@test.test', password: 'correct horse battery' });
  assert.equal(ok.status, 200);
});

test('logout revokes the token; bad and missing tokens get 401 on the API and on /mcp', async () => {
  const { body } = await signup('logout@test.test');
  assert.equal((await get('/api/me', body.token)).status, 200);
  assert.equal((await post('/api/auth/logout', {}, body.token)).status, 200);
  assert.equal((await get('/api/me', body.token)).status, 401);
  assert.equal((await get('/api/me', 'tg_forged')).status, 401);
  const mcp = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, undefined, { accept: 'application/json, text/event-stream' });
  assert.equal(mcp.status, 401);
});

test('no CORS: other origins get no Access-Control-Allow-Origin header', async () => {
  const token = await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' });
  const r = await get('/api/me', token, { origin: 'https://evil.example' });
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  const pre = await fetch(srv.base + '/api/cart', { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'DELETE' } });
  assert.equal(pre.headers.get('access-control-allow-origin'), null);
});

test('server decides prices, totals and address; client-sent values are ignored', async () => {
  const token = await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru', budget: 5000, address: '5 Residency Road' });
  const cart = await (await post('/api/cart/items', { dish_id: 'D0001', quantity: 1, price: 1, unit_price: 1, total: 1 }, token)).json() as any;
  assert.equal(cart.total, 343);
  const pv = await (await post('/api/orders/preview', { total: 1 }, token)).json() as any;
  assert.equal(pv.total, 343);
  const order = await (await post('/api/orders', { confirmation_id: pv.confirmation_id, total: 1, address: 'attacker' }, token)).json() as any;
  assert.equal(order.total, 343);
  assert.equal(order.address, '5 Residency Road');
});

test("users cannot read or cancel each other's orders", async () => {
  const a = await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru', budget: 5000 });
  const b = await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru', budget: 5000 });
  await post('/api/cart/items', { dish_id: 'D0001' }, a);
  const pv = await (await post('/api/orders/preview', {}, a)).json() as any;
  const order = await (await post('/api/orders', { confirmation_id: pv.confirmation_id }, a)).json() as any;
  assert.equal((await get(`/api/orders/${order.order_id}`, b)).status, 404);
  assert.equal((await post(`/api/orders/${order.order_id}/cancel`, {}, b)).status, 404);
  assert.equal((await get(`/api/orders/${order.order_id}`, a)).status, 200);
});

test('errors never leak internals: bad JSON, oversized body, unknown API route', async () => {
  const bad = await post('/api/auth/login', '{nope');
  assert.equal(bad.status, 400);
  const big = await post('/api/auth/login', { email: 'x', password: 'y'.repeat(200_000) });
  assert.equal(big.status, 413);
  const nf = await get('/api/does-not-exist');
  assert.equal(nf.status, 404);
  for (const r of [bad, big, nf]) {
    const text = await r.text();
    assert.doesNotMatch(text, /at .*\.ts:\d+|node_modules|stack/i);
    assert.match(r.headers.get('content-type') ?? '', /json/);
  }
});

test('rate limits: login, and chat per token, answer 429 with Retry-After', async () => {
  let last: Response | undefined;
  for (let i = 0; i < 21; i++) last = await post('/api/auth/login', { email: 'rl@test.test', password: 'whatever123' });
  assert.equal(last!.status, 429);
  assert.ok(Number(last!.headers.get('retry-after')) > 0);

  const token = await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' });
  let chat: Response | undefined;
  for (let i = 0; i < 31; i++) { chat = await post('/api/chat', { message: 'hi', session_id: 'rl' }, token); if (chat.status === 429) break; await chat.text(); }
  assert.equal(chat!.status, 429);
});

test('behind Cloudflare and the host, each visitor has their own limit, and a made-up address buys no new one', async () => {
  const login = async (forwarded: string) => (await post('/api/auth/login', { email: 'who@test.test', password: 'whatever123' }, undefined, { 'x-forwarded-for': forwarded })).status;
  // visitor, Cloudflare, the host's own proxy: the last two change from request to request
  const via = (visitor: string, i: number) => `${visitor}, 172.71.198.${i + 1}, 10.197.76.${i + 1}`;
  for (let i = 0; i < 20; i++) assert.equal(await login(via('198.51.100.1', i)), 401);
  assert.equal(await login(via('198.51.100.1', 20)), 429, 'the 21st try of one visitor');
  assert.equal(await login(via('203.0.113.7, 198.51.100.1', 21)), 429, 'with another address written in front');
  assert.equal(await login(via('198.51.100.2', 22)), 401, 'someone else can still log in');
  assert.equal(await login(via('2401:4900::1', 23)), 401);
});

test('live-update streams are capped per log-in', async () => {
  const token = await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru' });
  const ctrls: AbortController[] = [];
  try {
    for (let i = 0; i < 5; i++) {
      const c = new AbortController(); ctrls.push(c);
      const r = await fetch(srv.base + '/api/events', { headers: { authorization: `Bearer ${token}` }, signal: c.signal });
      assert.equal(r.status, 200);
    }
    const sixth = await get('/api/events', token);
    assert.equal(sixth.status, 429);
  } finally { ctrls.forEach((c) => c.abort()); }
});
