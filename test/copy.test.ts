// A server that is replaced starts with an empty database. These tests replace it and check that nobody was
// forgotten. They use a stand-in for Postgres; with TEST_DATABASE_URL=<an empty database> they also run on a real one.
import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { COPIED_TABLES, openCopy, postgresStore, SiteCopy, type CopyStore, type SavedRow } from '../src/copy.ts';
import { openDb, type DB } from '../src/db.ts';
import { addTestLogins, TEST_LOGINS, TEST_PASSWORD } from '../src/demo.ts';
import { evalToken, startServer, type TestServer } from './helpers.ts';

/** The same rules as the Postgres store, in memory. Each call of `connect` is another server. */
function standIn() {
  const rows = new Map<string, SavedRow & { by: number }>();
  let clock = 0, servers = 0;
  const connect = (): CopyStore => {
    const me = ++servers;
    return {
      read: async (since) => ({
        rows: [...rows.values()].filter((r) => since === null ? r.data !== null : r.by !== me && Number(r.saved_at) > Number(since) - 15)
          .sort((a, b) => Number(b.saved_at) - Number(a.saved_at)),
        now: String(++clock),
      }),
      write: async (list) => { clock++; for (const r of list) rows.set(`${r.kind} ${r.id}`, { ...r, saved_at: String(clock), by: me }); },
      close: async () => {},
    };
  };
  return { connect, rows };
}

// Every server started here is stopped again, also when its test fails: an open one keeps the test run from ending.
const running = new Set<TestServer>();
async function start(store?: CopyStore): Promise<TestServer> {
  const srv = await startServer(store);
  running.add(srv);
  return srv;
}
async function stop(srv: TestServer): Promise<void> {
  running.delete(srv);
  await srv.copy?.stop();
  await srv.close();
}
afterEach(async () => { for (const srv of running) await stop(srv); });

const call = async (srv: TestServer, method: string, path: string, token?: string, body?: unknown) => {
  const res = await fetch(srv.base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};

/** Dishes of one open restaurant that suit everybody. */
function dishes(srv: TestServer): string[] {
  const c = srv.app.commerce;
  for (const r of c.restaurants.values()) {
    const safe = c.dishesByRestaurant.get(r.id)!.filter((d) => d.veg_type === 'veg' && !d.allergens.length);
    if (r.city === 'Bengaluru' && r.is_open && safe.length >= 2) return safe.map((d) => d.id);
  }
  throw new Error('no suitable restaurant in the dataset');
}

async function preview(srv: TestServer, token: string, dish: string): Promise<string> {
  assert.equal((await call(srv, 'POST', '/api/cart/items', token, { dish_id: dish })).status, 200);
  return (await call(srv, 'POST', '/api/orders/preview', token)).body.confirmation_id;
}

async function order(srv: TestServer, token: string, dish = dishes(srv)[0]!) {
  const id = await preview(srv, token, dish);
  const placed = await call(srv, 'POST', '/api/orders', token, { confirmation_id: id });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  return { confirmation_id: id, order_id: placed.body.order_id as string };
}

const person = (srv: TestServer) => evalToken(srv.base, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 2000 });
/** The order as this server has it, without moving it along first. */
const row = (srv: TestServer, orderId: string) => srv.app.commerce.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as any;

const stores: [string, () => Promise<() => CopyStore>][] = [['a stand-in', async () => standIn().connect]];
const url = process.env.TEST_DATABASE_URL;
if (url) {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  const clear = () => sql`DROP TABLE IF EXISTS site_copy`;
  let empty = false;
  before(async () => {
    empty = (await sql`SELECT to_regclass('site_copy') AS copy`)[0]!.copy === null;
    assert.ok(empty, 'TEST_DATABASE_URL already holds a copy, and these tests would delete it');
  });
  after(async () => { if (empty) await clear(); await sql.end(); });
  stores.push(['Postgres', async () => { await clear(); return () => postgresStore(url); }]);
}

for (const [name, fresh] of stores) {
  describe(`with ${name}`, () => {
    test('after a restart everyone finds their account, orders, cart and group again', async () => {
      const connect = await fresh();
      const old = await start(connect());
      const [first, second] = dishes(old) as [string, string];
      const account = { email: 'asha@example.com', password: 'a long password', name: 'Asha', address: '12 MG Road, Bengaluru', city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 1500 };
      const token = (await call(old, 'POST', '/api/auth/signup', undefined, account)).body.token as string;
      const other = (await call(old, 'POST', '/api/auth/login', undefined, account)).body.token as string;
      await old.copy!.sync();
      await call(old, 'POST', '/api/auth/logout', other);
      const done = await order(old, token, first);
      const waiting = await preview(old, token, second);
      const host = await person(old);
      await call(old, 'POST', '/api/cart/items', host, { dish_id: first });
      const group = (await call(old, 'POST', '/api/groups', host, {})).body;
      const friend = (await call(old, 'POST', '/api/groups/join', undefined, { code: group.invite_code, name: 'Ravi', diet: 'veg', allergens: [] })).body.token as string;
      const before = { me: (await call(old, 'GET', '/api/me', token)).body, cart: (await call(old, 'GET', '/api/cart', token)).body };
      await stop(old);

      const now = await start(connect());
      assert.deepEqual((await call(now, 'GET', '/api/me', token)).body, before.me);
      assert.deepEqual((await call(now, 'GET', '/api/cart', token)).body, before.cart);
      assert.equal((await call(now, 'POST', '/api/auth/login', undefined, account)).status, 200);
      assert.equal((await call(now, 'POST', '/api/auth/login', undefined, { ...account, password: 'a wrong password' })).status, 401);
      assert.equal((await call(now, 'GET', '/api/me', other)).status, 401, 'who signed out stays signed out');
      assert.deepEqual((await call(now, 'GET', '/api/orders', token)).body.map((o: any) => o.order_id), [done.order_id]);
      assert.equal((await call(now, 'GET', `/api/groups/${group.group.group_id}`, friend)).body.members.length, 2);

      // A used confirmation id stays used. One that was still waiting is void, and the cart needs a new preview.
      assert.equal((await call(now, 'POST', '/api/orders', token, { confirmation_id: done.confirmation_id })).body.error.code, 'CONFIRMATION_USED');
      assert.equal((await call(now, 'POST', '/api/orders', token, { confirmation_id: waiting })).body.error.code, 'CONFIRMATION_INVALID');
      const again = (await call(now, 'POST', '/api/orders/preview', token)).body.confirmation_id;
      assert.equal((await call(now, 'POST', '/api/orders', token, { confirmation_id: again })).status, 201);
      const { copy } = (await call(now, 'GET', '/health')).body;
      assert.ok(copy.working && copy.rows_restored > 10, JSON.stringify(copy));
    });

    test('during an update the old and the new server learn from each other', async () => {
      const connect = await fresh();
      const old = await start(connect()), next = await start(connect());
      const token = await person(old);
      const waiting = await preview(old, token, dishes(old)[0]!);
      for (const srv of [old, next]) await srv.copy!.sync();
      assert.equal((await call(next, 'POST', '/api/orders', token, { confirmation_id: waiting })).body.error.code, 'CONFIRMATION_INVALID', 'an id works on one server only, so never twice');
      const id = (await call(old, 'POST', '/api/orders', token, { confirmation_id: waiting })).body.order_id as string;
      for (const srv of [old, next]) await srv.copy!.sync();
      assert.equal((await call(next, 'GET', `/api/orders/${id}`, token)).status, 200, 'an order placed on the old server is known to the new one');

      // Both move the order along by themselves. The person cancels it on the new server, and the old one hears of that last.
      const soon = Date.now() + 5000;
      assert.equal((await call(next, 'POST', `/api/orders/${id}/cancel`, token)).body.status, 'CANCELLED');
      assert.ok(old.app.commerce.advanceOrder(row(old, id), soon));
      for (const srv of [next, old, next, old]) await srv.copy!.sync();
      assert.deepEqual([row(old, id).status, row(next, id).status], ['CANCELLED', 'CANCELLED']);

      // An answer that repeats an order doesn't set it back.
      const { order_id: another } = await order(old, token);
      await old.copy!.sync();
      await next.copy!.sync();
      assert.ok(next.app.commerce.advanceOrder(row(next, another), soon));
      await next.copy!.sync();
      assert.equal(row(next, another).status, 'PREPARING');

      // Where both changed the same thing, the later change stays.
      const [dish] = dishes(old), cartOn = async (srv: TestServer) => (await call(srv, 'GET', '/api/cart', token)).body.items[0].quantity;
      await call(old, 'POST', '/api/cart/items', token, { dish_id: dish });
      await old.copy!.sync();
      await next.copy!.sync();
      await call(old, 'PATCH', `/api/cart/items/${dish}`, token, { quantity: 2 });
      await old.copy!.sync();
      await call(next, 'PATCH', `/api/cart/items/${dish}`, token, { quantity: 3 });
      await next.copy!.sync();
      await old.copy!.sync();
      assert.deepEqual([await cartOn(old), await cartOn(next)], [3, 3]);

      // The order's end is copied, so a server that starts later has nothing to catch up on.
      assert.ok(next.app.commerce.advanceOrder(row(next, another), soon + 3600_000));
      await next.copy!.sync();
      const later = await start(connect());
      assert.equal(row(later, another).status, 'DELIVERED');
      assert.equal(JSON.parse(row(later, another).timeline).length, 5);
    });

    test('any text comes back as it was', async () => {
      const connect = await fresh();
      const old = await start(connect());
      const token = await person(old);
      const odd = 'आशा 🍛 "quoted" \\u0000 \u0000 back\\slash\nnew line';
      old.app.commerce.db.prepare('UPDATE users SET name = ?').run(odd);
      await stop(old);
      const now = await start(connect());
      assert.equal((now.app.commerce.db.prepare('SELECT name FROM users').get() as { name: string }).name, odd);
      assert.equal((await call(now, 'GET', '/api/me', token)).status, 200);
    });
  });
}

const addUser = (db: DB, id: string) => db.prepare(`INSERT INTO users (id,name,address,city,lat,lng,diet,created_at) VALUES (?,'Asha','','Bengaluru',0,0,'veg','')`).run(id);

test('it saves by itself every few seconds, so a crash costs no more than those', async () => {
  const { connect } = standIn();
  const db = openDb(':memory:');
  const copy = new SiteCopy(db, connect());
  await copy.start(10);
  addUser(db, 'u1');
  assert.equal(copy.status().rows_unsaved, 1);
  for (let i = 0; i < 200 && copy.status().rows_unsaved; i++) await new Promise((r) => setTimeout(r, 10));
  const now = await start(connect()); // the first one never said goodbye
  assert.equal(now.copy!.status().rows_restored, 1);
  await copy.stop();
});

test('a change made while another one is being saved is saved next', async () => {
  const { connect, rows } = standIn();
  const db = openDb(':memory:'), store = connect();
  const copy = new SiteCopy(db, { ...store, write: async (list) => { await store.write(list); db.exec(`UPDATE users SET name = 'Asha Rao'`); } });
  const saved = () => JSON.parse(rows.get('users ["u1"]')!.data!).name;
  addUser(db, 'u1');
  await copy.sync();
  assert.equal(saved(), 'Asha');
  await copy.sync();
  assert.equal(saved(), 'Asha Rao');
});

test('a database that does not answer keeps nobody out, and nothing is lost when it comes back', { timeout: 10_000 }, async (t) => {
  const errors = t.mock.method(console, 'error', () => {}), notes = t.mock.method(console, 'log', () => {});
  const { connect, rows } = standIn();
  const old = await start(connect());
  const before = await person(old);
  await stop(old);
  const saved = rows.size;

  const store = connect();
  let answer: 'nothing' | 'an error' | 'as usual' = 'an error';
  const read: CopyStore['read'] = (since) => answer === 'nothing' ? new Promise(() => {}) : answer === 'an error' ? Promise.reject(new Error('no route')) : store.read(since);
  const now = await start({ ...store, read });
  const early = await person(now);
  await order(now, early);
  assert.equal(await now.copy!.sync(), false);
  assert.equal((await call(now, 'GET', '/health')).body.copy.working, false);
  assert.equal(rows.size, saved, 'a server that could not read the copy leaves it alone');
  assert.equal(errors.mock.callCount(), 1, 'one line in the log, not one per try');

  answer = 'as usual';
  assert.equal(await now.copy!.sync(), true);
  assert.equal(notes.mock.callCount(), 1);
  for (const token of [before, early]) assert.equal((await call(now, 'GET', '/api/me', token)).status, 200);
  assert.ok(rows.size > saved);
  await stop(now);

  // One that takes the question and never answers is waited for only so long.
  answer = 'nothing';
  const asked = Date.now();
  await new SiteCopy(openDb(':memory:'), { ...store, read }).start(10, 50);
  assert.ok(Date.now() - asked < 2000);
});

test('a row that no longer fits does not keep out the others', async (t) => {
  const notes = t.mock.method(console, 'warn', () => {});
  const { connect } = standIn();
  const old = await start(connect());
  const token = await person(old);
  await call(old, 'POST', '/api/cart/items', token, { dish_id: dishes(old)[0] });
  await old.copy!.sync();
  const userId = (await call(old, 'GET', '/api/me', token)).body.id;
  const item = (dish: string, more = {}) => ({ kind: 'cart_items', id: JSON.stringify([userId, dish]), data: JSON.stringify({ user_id: userId, dish_id: dish, quantity: 2, added_at: '', ...more }) });
  await connect().write([
    item('D9999'), // a dish that left the menu
    item(dishes(old)[1]!, { note: 'from a version with one more column' }),
    { kind: 'wishes', id: '["w1"]', data: '{}' }, // a table this version doesn't have
  ]);
  const now = await start(connect());
  assert.equal((await call(now, 'GET', '/api/cart', token)).body.items.length, 2);
  assert.match(String(notes.mock.calls[0]!.arguments[0]), /^copy: 1 of \d+ rows no longer fit/);
});

test('the test logins are always there and keep their orders, also when the copy answers late or not at all', async (t) => {
  for (const method of ['log', 'error'] as const) t.mock.method(console, method, () => {});
  const { connect } = standIn();
  const open = async (store?: CopyStore) => { const srv = await start(store); addTestLogins(srv.app.commerce.db); return srv; }; // as index.ts does
  const logIn = async (srv: TestServer) => (await call(srv, 'POST', '/api/auth/login', undefined, { email: TEST_LOGINS[0]!.email, password: TEST_PASSWORD })).body.token as string;
  const orders = async (srv: TestServer) => (await call(srv, 'GET', '/api/orders', await logIn(srv))).body.map((o: any) => o.order_id);
  const old = await open(connect());
  const { order_id: id } = await order(old, await logIn(old));
  await stop(old);
  assert.deepEqual(await orders(await open(connect())), [id]);
  assert.deepEqual(await orders(await open()), [], 'without a copy they are there all the same');

  let answers = false;
  const store = connect();
  const late = await open({ ...store, read: (since) => answers ? store.read(since) : Promise.reject(new Error('no route')) });
  assert.deepEqual(await orders(late), []);
  answers = true;
  await late.copy!.sync();
  assert.deepEqual(await orders(late), [id]);
});

test('every table that people write to is copied, and only changes that last', () => {
  const db = openDb(':memory:');
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((t) => t.name);
  assert.deepEqual(COPIED_TABLES.toSorted(), tables.filter((t) => t !== 'restaurants' && t !== 'dishes').sort());

  const copy = new SiteCopy(db, standIn().connect());
  db.exec('BEGIN'); addUser(db, 'u1'); db.exec('ROLLBACK');
  assert.equal(copy.status().rows_unsaved, 0);
  addUser(db, 'u2');
  assert.equal(copy.status().rows_unsaved, 1);
});

test('without a database, or with a mistyped address, the site works as before', async (t) => {
  assert.equal((await call(await start(), 'GET', '/health')).body.copy, 'off');

  const errors = t.mock.method(console, 'error', () => {});
  assert.equal(openCopy(openDb(':memory:'), ''), undefined);
  assert.equal(errors.mock.callCount(), 0);
  for (const typo of ['user:secret@host/db', 'secret', 'postgres://user:secret%@host/db', 'postgres://user:secret@ho st/db']) {
    assert.equal(openCopy(openDb(':memory:'), typo), undefined, typo);
    assert.doesNotMatch(String(errors.mock.calls.at(-1)!.arguments[0]), /secret/);
  }
  assert.equal(errors.mock.callCount(), 4);
});
