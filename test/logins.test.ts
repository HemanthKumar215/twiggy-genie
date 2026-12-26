// The test logins in the README: always there, as described, and nobody can leave them different for the next tester.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { addTestLogins, TEST_LOGINS, TEST_PASSWORD } from '../src/demo.ts';
import { startServer, type TestServer } from './helpers.ts';

let srv: TestServer;
before(async () => { srv = await startServer(); addTestLogins(srv.app.commerce.db); });
after(() => srv.close());

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const res = await fetch(srv.base + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};
const logIn = (email: string, password = TEST_PASSWORD) => call('POST', '/api/auth/login', { email, password });

test('the README and the home page list all four, and each opens the profile it promises', async () => {
  const readme = read('README.md'), home = read('public/index.html');
  assert.ok(readme.includes(TEST_PASSWORD) && home.includes(TEST_PASSWORD));
  for (const t of TEST_LOGINS) {
    const row = readme.split(/\r?\n/).find((l) => l.startsWith(`| \`${t.email}\``)) ?? '';
    assert.ok([t.city, `₹${t.budget}`, ...t.allergens].every((x) => row.includes(x)), `${t.email} in the README: ${row}`);
    assert.ok(home.includes(t.email), `${t.email} on the home page`);
    const { status, body } = await logIn(t.email);
    assert.equal(status, 200);
    for (const k of ['email', 'name', 'diet', 'allergens', 'city', 'address', 'budget'] as const) assert.deepEqual(body.user[k], t[k]);
  }
  assert.equal((await logIn(TEST_LOGINS[0]!.email, 'another password')).status, 401);
});

test('testers who share a login do not get in each other\'s way: live updates and log-out are per log-in', async () => {
  const { email } = TEST_LOGINS[1]!;
  const [one, two] = [(await logIn(email)).body.token, (await logIn(email)).body.token];
  const tabs = new AbortController();
  const listen = async (token: string) => (await fetch(srv.base + '/api/events', { headers: { authorization: `Bearer ${token}` }, signal: tabs.signal })).status;
  try {
    for (let i = 0; i < 5; i++) assert.equal(await listen(one), 200);
    assert.equal(await listen(one), 429);
    assert.equal(await listen(two), 200);
  } finally { tabs.abort(); }
  await call('POST', '/api/auth/logout', {}, one);
  assert.deepEqual([(await call('GET', '/api/me', undefined, one)).status, (await call('GET', '/api/me', undefined, two)).status], [401, 200]);
});

test('nobody can change a shared profile, or sign up as one of them', async () => {
  const shared = TEST_LOGINS[0]!;
  const { token } = (await logIn(shared.email)).body;
  const refused = await call('PUT', '/api/me', { allergens: [], diet: 'nonveg' }, token);
  assert.deepEqual([refused.status, refused.body.error.code], [403, 'SHARED_LOGIN']);
  assert.deepEqual((await call('GET', '/api/me', undefined, token)).body.allergens, shared.allergens);

  const own = { id: shared.id, email: 'someone@test.test', password: 'a long password', name: 'Someone', address: 'A street', city: 'Pune', diet: 'veg', allergens: [], budget: 500 };
  const signedUp = await call('POST', '/api/auth/signup', own);
  assert.equal(signedUp.status, 201);
  assert.notEqual(signedUp.body.user.id, shared.id);
  assert.equal((await call('PUT', '/api/me', { budget: 700 }, signedUp.body.token)).body.budget, 700, 'an account of your own can change');
  assert.equal((await call('POST', '/api/auth/signup', { ...own, email: shared.email })).body.error.code, 'EMAIL_TAKEN');
});
