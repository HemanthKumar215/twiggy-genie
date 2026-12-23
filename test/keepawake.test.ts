// A free host puts a quiet server to sleep, so the server visits its own public address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { KEEP_AWAKE_MS, startKeepAwake } from '../src/keepawake.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await wait(10); assert.ok(ok(), 'did not happen within 2 seconds'); };

/** A public address that counts its visitors and answers with the given status. */
async function site(status = 200) {
  const visits: string[] = [];
  const server = createServer((req, res) => { visits.push(`${req.method} ${req.url}`); res.writeHead(status).end('{}'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { visits, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((r) => server.close(r)) };
}

test('it visits the public address again and again until it is stopped', async () => {
  const s = await site();
  const stop = startKeepAwake(s.url, 15);
  await until(() => s.visits.length >= 3);
  stop();
  await wait(60);
  const after = s.visits.length;
  await wait(80);
  assert.equal(s.visits.length, after, 'no more visits once stopped');
  assert.deepEqual([...new Set(s.visits)], ['GET /health']);
  await s.close();
});

test('one failed visit still leaves time for the next before a free host gives up', () => {
  assert.ok(KEEP_AWAKE_MS * 2 < 15 * 60_000);
});

test('a site that is down or in trouble is noted, and visited again', async (t) => {
  const notes = t.mock.method(console, 'warn', () => {});
  const broken = await site(503);
  const stopBroken = startKeepAwake(broken.url, 15);
  await until(() => notes.mock.callCount() >= 2);
  stopBroken();
  await broken.close();
  assert.match(String(notes.mock.calls[0]!.arguments[0]), /^keep-awake: 127\.0\.0\.1:\d+ answered 503$/);

  await wait(50);
  notes.mock.resetCalls();
  const stopDown = startKeepAwake(broken.url, 15); // nobody listens there any more
  await until(() => notes.mock.callCount() >= 2);
  stopDown();
  assert.match(String(notes.mock.calls.at(-1)!.arguments[0]), /^keep-awake: no answer from 127\.0\.0\.1:\d+ /);
});

test('without a usable address it does nothing', async (t) => {
  const fetched = t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const stops = ['', 'not an address'].map((a) => startKeepAwake(a, 5));
  await wait(60);
  assert.equal(fetched.mock.callCount(), 0);
  stops.forEach((stop) => stop());
});

test('it is on by itself on Render, off elsewhere, and can be turned off', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const address = (env: Record<string, string>) => {
    const { KEEP_AWAKE_URL: _k, RENDER_EXTERNAL_URL: _r, ...rest } = process.env;
    return execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
      "const { config } = await import('./src/config.ts'); process.stdout.write(config.keepAwakeUrl);"], { cwd: root, env: { ...rest, ...env }, encoding: 'utf8' });
  };
  assert.equal(address({}), '');
  assert.equal(address({ RENDER_EXTERNAL_URL: 'https://twiggy.onrender.com' }), 'https://twiggy.onrender.com');
  assert.equal(address({ RENDER_EXTERNAL_URL: 'https://twiggy.onrender.com', KEEP_AWAKE_URL: '' }), '');
  assert.equal(address({ KEEP_AWAKE_URL: 'https://genie.example' }), 'https://genie.example');
});
