// The extension for the Claude app: the very file people download, unpacked and started the way Claude
// does it, with one JSON message per line over stdin and stdout.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startServer, evalToken, type TestServer } from './helpers.ts';

/** The files in a zip archive, which is what a .mcpb file is. */
function unzip(archive: string): Map<string, Buffer> {
  const zip = readFileSync(archive);
  const files = new Map<string, Buffer>();
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1')); // the end record says where the list of files is
  let at = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + zip.readUInt32LE(at + 20));
    files.set(name, zip.readUInt16LE(at + 10) === 0 ? data : inflateRawSync(data));
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return files;
}

const packed = unzip('public/twiggy.mcpb');
const folder = mkdtempSync(join(tmpdir(), 'twiggy-extension-'));
const open: Client[] = [];
let srv: TestServer;

before(async () => {
  for (const [name, data] of packed) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), data);
  }
  srv = await startServer();
});
after(async () => {
  await Promise.all(open.map((c) => c.close()));
  await srv.close();
  rmSync(folder, { recursive: true, force: true });
});

/** Starts the extension against the test server. The token is what someone typed into its settings. */
async function connect(token = '') {
  const c = new Client({ name: 'claude-ai', version: '1' });
  open.push(c);
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [join(folder, 'server/index.js')],
    env: { TWIGGY_URL: srv.base, TWIGGY_TOKEN: token }, stderr: 'ignore',
  }));
  return c;
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => await c.callTool({ name, arguments: args }) as any;
const profile = async (c: Client) => (await call(c, 'get_profile')).structuredContent;
const refusal = (r: any) => JSON.parse(r.content[0].text).error.code;

test('the file people download holds exactly what is in extension/', () => {
  const source = readdirSync('extension', { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith('.'))
    .map((e) => join(e.parentPath, e.name).replaceAll('\\', '/').slice('extension/'.length));
  const again = 'zip manifest.json, icon.png and server/ again, as public/twiggy.mcpb';
  assert.deepEqual([...packed.keys()].sort(), source.sort(), again);
  const text = (b: Buffer) => b.toString('latin1').replaceAll('\r\n', '\n'); // git may have changed the line ends
  for (const name of source) assert.ok(text(packed.get(name)!) === text(readFileSync(`extension/${name}`)), `${name} differs: ${again}`);
});

test('the extension names the tools the server really has', async () => {
  const listed = JSON.parse(packed.get('manifest.json')!.toString()).tools.map((t: any) => t.name);
  const { tools } = await (await connect()).listTools();
  assert.deepEqual(listed.sort(), tools.map((t) => t.name).sort());
});

test('without a token it orders for a demo account, and only what was previewed', async () => {
  const c = await connect();
  const me = await profile(c);
  assert.deepEqual([me.diet, me.allergens, me.city, me.budget], ['veg', ['peanut'], 'Bengaluru', 500]);

  const { results } = (await call(c, 'search_restaurants', { query: 'something spicy under ₹300 in 30 minutes' })).structuredContent;
  const dish = results[0].top_dishes[0];
  assert.ok(dish.price <= 300);
  await call(c, 'add_to_cart', { dish_id: dish.id });
  assert.equal(refusal(await call(c, 'place_order', { confirmation_id: 'made-up' })), 'CONFIRMATION_INVALID');

  const { confirmation_id } = (await call(c, 'preview_order')).structuredContent;
  const order = (await call(c, 'place_order', { confirmation_id })).structuredContent;
  assert.equal(order.status, 'PLACED');
  assert.equal(refusal(await call(c, 'place_order', { confirmation_id })), 'CONFIRMATION_USED');
});

test('a token of your own opens your own account, however it was pasted', async () => {
  const token = await evalToken(srv.base, { diet: 'jain', allergens: ['soy'], city: 'Mumbai', budget: 700 });
  for (const typed of [token, ` Bearer ${token} `]) {
    const me = await profile(await connect(typed));
    assert.deepEqual([me.diet, me.allergens, me.city], ['jain', ['soy'], 'Mumbai']);
  }
  await assert.rejects(connect('tg_not-a-real-token'), /token no longer works/);
});

test('when the server has forgotten everyone, the demo goes on and an old token says what to do', async () => {
  const demo = await connect();
  const before = await profile(demo);
  const own = await connect(await evalToken(srv.base, { diet: 'veg', city: 'Pune' }));
  srv.app.commerce.db.exec('DELETE FROM sessions'); // what a restart does when no copy is kept
  const after = await Promise.all([profile(demo), profile(demo), profile(demo)]);
  assert.notEqual(after[0].id, before.id);
  assert.equal(new Set(after.map((p) => p.id)).size, 1, 'messages sent together share one new account');
  await assert.rejects(profile(own), /token no longer works\. Get a new one/);
});
