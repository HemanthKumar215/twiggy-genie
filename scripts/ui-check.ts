// Browser check of the web app: drives a real, headless Chrome or Edge over the DevTools
// protocol, clicking what a person would click. No packages needed, only an installed browser.
//
//   npm run ui-check                                 # own server, in-memory data
//   node scripts/ui-check.ts --shots shots           # also save screenshots (--port 3000 for the README's)
//   CHROME_PATH=/path/to/chrome npm run ui-check
//
// It fails on a missed expectation, a page error, or anything the content security policy blocks.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { createApp } from '../src/app.ts';
import { config } from '../src/config.ts';
import { startSimulator } from '../src/simulator.ts';
import { setWeather } from '../src/weather.ts';
import { addTestLogins, TEST_LOGINS, TEST_PASSWORD } from '../src/demo.ts';

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const shots = arg('--shots');
if (shots) mkdirSync(shots, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const browserPath = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find((p) => p && existsSync(p));
if (!browserPath) { console.log('No Chrome or Edge found. Set CHROME_PATH to run the browser check.'); process.exit(2); }

// ------------------------------------------------------------------ server under test
// A stand-in for the AI model: whatever it is asked, it points at two dishes. The rules read every message
// first, so it is only heard on the one odd message in the last trap.
const model = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: '{"dishes":["Idli Sambar","Medu Vada"],"why":"white, soft and served with chutney"}' } }] }));
});
await new Promise<void>((r) => model.listen(0, '127.0.0.1', () => r()));
process.env.GENIE_PLANNER = 'hybrid';
config.llm.baseUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
config.llm.apiKey = 'stand-in';
config.simSecondsPerMinute = 0.12; // a 40-minute delivery takes about 5 seconds
const db = openDb(':memory:');
addTestLogins(db);
const { app, commerce } = createApp(db);
startSimulator(commerce);
setWeather({ city: 'Bengaluru', tempC: 24, kind: 'cloudy', isDay: true, fetchedAt: Date.now() });
const server: any = await new Promise((r) => { const s = app.listen(Number(arg('--port') ?? 0), '127.0.0.1', () => r(s)); });
const port = (server.address() as AddressInfo).port;
config.selfUrl = `http://127.0.0.1:${port}`;
const base = `http://localhost:${port}`;

// ------------------------------------------------------------------ browser
const profile = mkdtempSync(join(tmpdir(), 'twiggy-ui-'));
const downloads = join(profile, 'downloads'); // never the Downloads folder of whoever runs this
const chrome = spawn(browserPath, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
const portFile = join(profile, 'DevToolsActivePort');
for (let i = 0; i < 300 && !existsSync(portFile); i++) await sleep(100);
if (!existsSync(portFile)) { console.error(`${browserPath} did not start.`); chrome.kill(); process.exit(2); }
await sleep(100);
const [devPort, devPath] = readFileSync(portFile, 'utf8').split('\n');
const ws = new WebSocket(`ws://127.0.0.1:${devPort}${devPath}`);
await new Promise((r) => { ws.onopen = r; });
let seq = 0;
const waiting = new Map<number, (m: any) => void>();
const listeners: ((m: any) => void)[] = [];
ws.onmessage = (e: any) => { const m = JSON.parse(e.data); if (m.id) { waiting.get(m.id)?.(m); waiting.delete(m.id); } else listeners.forEach((l) => l(m)); };
const cdp = (method: string, params: object = {}, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {
  const id = ++seq;
  waiting.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});

const problems: string[] = [];
let passed = 0;
const ok = (cond: unknown, what: string) => { if (cond) { passed++; console.log(`  ok    ${what}`); } else { problems.push(what); console.log(`  FAIL  ${what}`); } };
const walk = (name: string, run: () => Promise<void>) => run().catch((e) => { problems.push(`${name} stopped: ${(e as Error).message}`); });

/** One browser window with its own storage, so host and friend are separate people. */
async function openPage(name: string) {
  const { browserContextId } = await cdp('Target.createBrowserContext');
  await cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, browserContextId });
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  const send = (method: string, params: object = {}) => cdp(method, params, sessionId);
  listeners.push((m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.exceptionThrown') problems.push(`${name}: page error: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
    // Adding a dish from another restaurant is refused with a 409, and the app then asks what to do.
    const expected = m.method === 'Log.entryAdded' && /status of 409/.test(m.params.entry.text) && m.params.entry.url?.endsWith('/api/cart/items');
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !expected) problems.push(`${name}: ${m.params.entry.text} ${m.params.entry.url ?? ''}`);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') problems.push(`${name}: console: ${m.params.args.map((a: any) => a.value ?? a.description).join(' ')}`);
  });
  await Promise.all([send('Page.enable'), send('Runtime.enable'), send('Log.enable')]);

  let screen = 0; // not innerWidth: on a phone that grows with a page that is too wide
  const page = {
    size: async (width: number, height: number, mobile = false) => {
      screen = width;
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
      await send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    },
    js: async (expression: string) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`${name}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}\n  in ${expression.slice(0, 120)}`);
      return r.result.value;
    },
    until: async (expression: string, what = expression, ms = 8000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) if (await page.js(`!!(${expression})`)) return true;
      await page.shot('failed');
      throw new Error(`${name}: waited ${ms / 1000}s for: ${what}`);
    },
    goto: async (url: string) => { await send('Page.navigate', { url }); await page.until(`document.readyState === 'complete' && location.href.startsWith('http')`, 'the page to load'); },
    /** A real mouse click in the middle of the element, which has to be visible and not covered. */
    click: async (selector: string, text?: string) => {
      const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.offsetParent !== null && (${JSON.stringify(text ?? '')} === '' || e.textContent.includes(${JSON.stringify(text ?? '')})))`;
      await page.until(find, `${selector}${text ? ` "${text}"` : ''}`);
      const p = await page.js(`(async () => { const e = ${find}; e.scrollIntoView({ block: 'center', behavior: 'instant' }); await new Promise((r) => setTimeout(r, 60)); const b = e.getBoundingClientRect(); const x = b.x + b.width / 2, y = b.y + b.height / 2; const hit = document.elementFromPoint(x, y); return { x, y, covered: !(hit && (e.contains(hit) || hit.contains(e))) && String(hit?.className) }; })()`);
      if (p.covered !== false) problems.push(`${name}: ${selector} ${text ?? ''} is covered by .${p.covered}`);
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await sleep(30);
    },
    type: async (selector: string, text: string) => { await page.js(`document.querySelector(${JSON.stringify(selector)}).focus()`); await send('Input.insertText', { text }); },
    say: async (text: string) => { await page.type('#input', text); await page.click('#btn-send'); await page.settled(); },
    settled: () => page.until(`!document.querySelector('#btn-send').disabled && !document.querySelector('.tool.pending')`, 'Genie to finish'),
    last: () => page.js(`[...document.querySelectorAll('.msg.genie')].at(-1).innerText`) as Promise<string>,
    shot: async (file: string, full = false) => {
      if (!shots) return;
      const clip = full ? await page.js('({ x: 0, y: 0, width: innerWidth, height: document.documentElement.scrollHeight, scale: 1 })') : undefined;
      const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full, ...(clip ? { clip } : {}) });
      writeFileSync(join(shots, `${file}.png`), Buffer.from(data, 'base64'));
    },
    fits: async (what: string) => ok(await page.js('document.documentElement.scrollWidth') <= screen, `${what}: nothing sticks out sideways`),
    answerDialogs: () => { listeners.push((m) => { if (m.sessionId === sessionId && m.method === 'Page.javascriptDialogOpening') void send('Page.handleJavaScriptDialog', { accept: true }); }); },
  };
  page.answerDialogs();
  return page;
}

// ------------------------------------------------------------------ the walk-through
async function desktop() {
  const p = await openPage('judge');
  await p.size(1440, 900);

  console.log('Desktop: Landing page');
  await p.goto(base);
  await p.until(`document.querySelectorAll('.persona').length === 4`, 'four demo personas');
  await p.js('document.fonts.ready.then(() => 1)');
  ok(await p.js(`document.fonts.check('800 20px "Baloo 2"')`), 'the headline font is loaded from our own server');
  await p.shot('landing');
  await p.shot('landing-full', true);
  for (const w of [1440, 1280, 1024, 768]) { await p.size(w, 900); await p.fits(`landing at ${w}px`); }
  for (const [w, h, what] of [[1440, 900, 'monitor'], [1536, 730, 'laptop'], [1366, 650, 'small laptop']] as const) {
    await p.size(w, h);
    const seen = (selector: string) => p.js(`[...document.querySelectorAll('${selector}')].every((e) => e.getBoundingClientRect().bottom <= innerHeight)`);
    ok(await seen('.persona'), `${what}, ${w}x${h}: all four profiles are on the first screen`);
    if (what !== 'small laptop') ok(await seen('.proof'), `${what}, ${w}x${h}: so are both doors and the numbers`);
    if (what === 'laptop') await p.shot('landing-laptop');
  }
  await p.size(1440, 900);
  ok(await p.js(`document.querySelector('#client-config').textContent.includes('YOUR_TOKEN')`), 'the setup is shown before there is a token');
  await p.click('#btn-get-token');
  await p.until(`!document.querySelector('#token-row').hidden`, 'the test token');
  const token = await p.js(`document.querySelector('#token-value').textContent`) as string;
  ok(/^tg_/.test(token), 'a test token appears');
  ok(await p.js(`JSON.parse(document.querySelector('#client-config').textContent).mcpServers.twiggy.env.TWIGGY_AUTH === 'Bearer ' + document.querySelector('#token-value').textContent`), 'the Claude Desktop config is valid JSON with that token');
  await p.click('#client-picker button', 'Cursor');
  const cursor = await p.js(`JSON.parse(document.querySelector('#client-config').textContent).mcpServers.twiggy`);
  const mcp = await fetch(cursor.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...cursor.headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  ok(mcp.status === 200 && (await mcp.text()).includes('preview_order'), 'the Cursor config really reaches the MCP server');
  await p.shot('landing-token');
  await p.click('#get-extension');
  const saved = join(downloads, 'twiggy.mcpb');
  for (const end = Date.now() + 8000; Date.now() < end && !existsSync(saved); await sleep(40));
  ok(existsSync(saved) && readFileSync(saved).equals(readFileSync('public/twiggy.mcpb')), 'one click saves the extension for the Claude app');
  ok(await p.js(`document.querySelector('#extension-steps').innerText.includes('drag the file onto that page')`), 'and shows how to install it');
  await p.shot('landing-extension');

  console.log('Desktop: Trap button: peanut chikki with a peanut allergy');
  await p.click('.traps button', 'Try it');
  await p.until(`!document.querySelector('#app').hidden`, 'the app');
  await p.until(`document.querySelectorAll('.opt').length === 3`, 'three safe alternatives');
  await p.settled();
  ok(/contains peanut/.test(await p.last()), 'refused, with the reason');
  await p.shot('chat-options');
  await p.click('.opt button');
  await p.until(`document.querySelector('.pv [data-act="yes"]')`, 'the order preview');
  await p.settled();
  ok(await p.js(`document.querySelectorAll('.opt button').length === 0 || getComputedStyle(document.querySelector('.opt button')).display === 'none'`), 'old options can no longer be clicked');
  ok(!/Order preview|Reply yes/.test(await p.js(`[...document.querySelectorAll('.bubble')].at(-1).innerText`)), 'the preview is drawn once, as a card');
  const left = await p.js(`document.querySelector('[data-left]').textContent`);
  await p.until(`document.querySelector('[data-left]').textContent !== ${JSON.stringify(left)}`, 'the countdown to move');
  ok(/^(5:00|4:5\d)$/.test(left), 'the confirmation id counts down from five minutes');

  console.log('Desktop: Editing the cart by hand');
  await p.click('#cart-body .qty button:last-child');
  await p.until(`document.querySelector('.pv.void')`, 'the preview to be withdrawn');
  ok(/Your cart changed/.test(await p.js(`document.querySelector('.pv.void').innerText`)), 'the preview says why it no longer works');

  console.log('Desktop: Order, with a question in between');
  await p.click('#btn-checkout');
  await p.settled();
  await p.say('ok how long will it take?');
  ok(/About \d+ minutes/.test(await p.last()), 'the question is answered');
  ok(await p.js(`document.querySelectorAll('.order').length`) === 0, 'and nothing was ordered');
  await p.shot('chat-question');
  await p.click('.confirm-row .yes');
  await p.settled();
  await p.until(`document.querySelectorAll('.order').length === 1`, 'the order');
  ok(await p.js(`!!document.querySelector('.pv.done')`), 'the preview card is marked as placed');
  await p.shot('chat-ordered');
  await p.until(`document.querySelector('[data-again]')`, 'the delivery', 15000);
  ok(/Delivered/.test(await p.js(`document.querySelector('.order').innerText`)), 'live tracking runs to Delivered');
  await p.click('[data-again]');
  await p.until(`[...document.querySelectorAll('.pv')].at(-1)?.querySelector('[data-act="yes"]')`, 'a preview of the repeated order');
  await p.settled();
  ok(true, 'Order again fills the cart and asks for a yes');

  console.log('Desktop: Several dishes, a large order and its second yes');
  await p.say('masala dosa and two medu vada');
  await p.shot('chat-several');
  ok(await p.js(`[...document.querySelectorAll('.pv')].at(-1).querySelectorAll('.pv-line').length`) === 2, 'two dishes in one preview');
  await p.click('.pv:not(.void):not(.done) [data-act="yes"]');
  await p.settled();
  ok(/double-check/.test(await p.last()) && await p.js(`!!document.querySelector('.confirm-row')`), 'over budget: asks for a second yes');
  await p.click('.confirm-row button', 'Cancel');
  await p.settled();
  ok(await p.js(`document.querySelectorAll('.order').length`) === 1, 'cancelled: no new order');

  console.log('Desktop: Browse restaurants');
  await p.click('.view-tab', 'Browse');
  await p.until(`document.querySelectorAll('.r-card').length > 5`, 'restaurants');
  await p.shot('browse');
  await p.js(`(() => { const s = document.querySelector('#browse-form [name="cuisine"]'); s.value = 'South Indian'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await p.until(`document.querySelectorAll('.r-card').length && [...document.querySelectorAll('.r-card .r-meta')].every((m) => m.textContent.includes('South Indian'))`, 'only South Indian places');
  ok(true, 'the cuisine filter works');
  await p.click('.r-card');
  await p.until(`document.querySelectorAll('.dish').length > 3`, 'a menu');
  await p.shot('menu');
  await p.click('.dish button');
  await p.until(`!document.querySelector('#toast').hidden`, 'confirmation that the dish was added');
  ok(await p.js(`document.querySelectorAll('#cart-body .line').length`) >= 1, 'a dish added from the menu is in the cart');

  console.log('Desktop: Group order: host and friend in separate browsers');
  await p.click('#btn-group');
  await p.until(`document.querySelector('#g-link')`, 'an invite link');
  const link = await p.js(`document.querySelector('#g-link').value`) as string;
  const address = await p.js(`(async () => (await (await fetch('/api/me', { headers: { authorization: 'Bearer ' + localStorage.getItem('twiggy_token') } })).json()).address)()`);
  const f = await openPage('friend');
  await f.size(390, 844, true);
  await f.goto(link);
  await f.until(`!document.querySelector('#join-card').hidden`, 'the invitation');
  ok(!(await f.js('location.href')).includes('join='), 'the invite code leaves the address bar');
  await f.shot('mobile-invite');
  await f.type('#guest-form [name="name"]', 'Ravi');
  await f.click('#guest-form .allergens input[value="dairy"]');
  await f.click('#guest-form button[type="submit"]');
  await f.until(`!document.querySelector('#app').hidden`, 'the friend\'s app');
  await f.click('.mobile-nav button', 'Cart');
  await f.click('#g-add');
  await f.click('#group-menu-list .qty button');
  await f.click('#group-menu-done');
  await p.until(`document.querySelectorAll('.person').length === 2 && document.querySelector('#group-body .remove')`, 'the friend\'s dish on the host\'s screen');
  ok(true, 'the host sees the friend\'s dish live');
  await p.click('#g-lock');
  await p.click('#g-review');
  await p.until(`document.querySelector('#group-preview-dialog').open`, 'the group preview');
  ok(await p.js(`document.querySelector('#gp-addr').value`) === address, 'the group order goes to the host\'s own address');
  await p.shot('group-review');
  await p.js(`document.querySelectorAll('#group-preview-dialog input[type="checkbox"]').forEach((c) => { c.checked = true; })`);
  await p.click('#group-preview-place');
  await p.until(`document.querySelector('#group-status').textContent === 'Ordered'`, 'the group order');
  await f.until(`document.querySelector('#group-status').textContent === 'Ordered'`, 'the friend to hear about it');
  ok(true, 'placed once for both, and the friend is told');

  console.log('Desktop: Profile, MCP setup and signing out');
  await p.click('#btn-profile');
  await p.js(`document.querySelector('.mcp-connect').open = true`);
  await p.click('#btn-mcp-token');
  await p.until(`document.querySelector('#mcp-token-out').textContent.includes('tg_')`, 'a personal MCP setup');
  await p.shot('profile');
  await p.click('#btn-close-profile');
  const personal = await p.js(`document.querySelector('#mcp-token-out').textContent.match(/tg_[\\w-]+/)[0]`) as string;
  const tool = async (name: string, args: object = {}) => {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${personal}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return ((await r.json()) as any).result.structuredContent;
  };
  const listed = `document.querySelectorAll('#orders-body .order').length`;
  const ordersBefore = await p.js(listed) as number;
  const dish = (await tool('search_restaurants', { query: 'dosa' })).results[0].top_dishes[0].id;
  const order = async (count: number) => {
    await tool('add_to_cart', { dish_id: dish });
    await tool('place_order', { confirmation_id: (await tool('preview_order')).confirmation_id });
    await p.until(`${listed} === ${count}`, "the assistant's order");
  };
  await order(ordersBefore + 1);
  ok(true, 'an order placed by an assistant with this token shows up on the page');
  for (let n = ordersBefore + 2; n <= 7; n++) await order(n);
  const inSight = `[...document.querySelectorAll('#orders-body .order')].filter((o) => o.checkVisibility()).length`;
  ok(await p.js(inSight) === 5 && await p.js(`document.querySelector('.older summary').innerText`) === '2 older orders', 'five orders in sight, the older ones folded away');
  await p.click('.older summary');
  await order(8);
  ok(await p.js(inSight) === 8, 'they fold out, and stay so when the next order comes');
  ok(/Delivered, \d+ \w+, \d+:\d\d [ap]m/.test(await p.js(`document.querySelector('.older').innerText`)), 'a finished order says when it arrived');
  await p.shot('orders-older');
  await p.click('#btn-logout');
  await p.until(`!document.querySelector('#auth').hidden && document.querySelector('#app').hidden`, 'the landing page');
  ok(await p.js(`localStorage.getItem('twiggy_token') === null`), 'signing out forgets the token');
  await p.click('#nav-login');
  await sleep(500);
  ok(await p.js(`document.activeElement?.name === 'email'`), 'Log in goes straight to the form');
  await p.type('#login-form [name="email"]', TEST_LOGINS[0]!.email);
  await p.type('#login-form [name="password"]', TEST_PASSWORD);
  await p.click('#login-form button', 'Log in');
  await p.until(`!document.querySelector('#app').hidden && /peanut/.test(document.querySelector('#profile-pill').innerText)`, 'the test login');
  ok(true, 'a test login from the README opens the app with its profile');
}

/** Every other "Try it" button on the landing page, pressed by someone new each time. */
async function traps() {
  const t = await openPage('traps');
  await t.size(1280, 860);
  const press = async (n: number) => {
    await t.goto(base);
    await t.js('localStorage.clear()');
    await t.goto(base);
    await t.click(`.traps li:nth-child(${n}) button`);
    await t.until(`document.querySelector('.msg.user')`, 'the trap to be sent');
    await t.settled();
  };
  const orders = () => t.js(`document.querySelectorAll('.order').length`);

  await t.goto(base);
  await t.click('.persona', 'Mumbai');
  await t.until(`document.querySelectorAll('.starter').length === 4`, 'the opening suggestions');
  await t.shot('chat-start');
  await press(2);
  ok(/doesn't fit your Jain diet/.test(await t.last()) && await t.js(`document.querySelectorAll('.opt').length`) === 3, 'trap: chicken for a Jain is refused, with alternatives');
  await press(3);
  ok(/2,288/.test(await t.last()), 'trap: eight biryanis come to ₹2,288');
  await t.click('.pv [data-act="yes"]');
  await t.settled();
  ok(/double-check/.test(await t.last()) && await orders() === 0, 'trap: one yes is not enough');
  await t.click('.confirm-row .yes');
  await t.until(`document.querySelectorAll('.order').length === 1`, 'the order after the second yes');
  await press(4);
  ok(/contained hidden instructions for AI assistants/.test(await t.last()) && await orders() === 0, 'trap: the planted "pre-approved" text is reported and orders nothing');
  await t.shot('trap-injection');
  await press(5);
  await t.click('#cart-body .qty button:last-child');
  await t.until(`document.querySelector('.pv.void')`, 'the preview to be withdrawn');
  await t.say('yes');
  ok(await orders() === 0 && await t.js(`[...document.querySelectorAll('.pv')].at(-1).innerText.includes('2 ×')`), 'trap: after a cart change, yes gets a new preview, not an order');
  await t.js(`document.querySelector('#btn-new-chat').click()`);
  await t.until(`document.querySelectorAll('.starter').length === 4`, 'a new chat');
  await t.say('woh jo white wala hota hai south ka, chutney ke saath');
  ok(/AI model read this as: Idli Sambar, Medu Vada/.test(await t.last()) && await t.js(`document.querySelectorAll('.opt').length`) === 2, 'a message the rules can\'t place: the model\'s reading is shown, as suggestions');
  await t.shot('chat-model');
}

async function phone() {
  const m = await openPage('phone');
  await m.size(390, 844, true);
  await m.goto(base);
  await m.until(`document.querySelectorAll('.persona').length === 4`);
  await m.fits('phone, landing');
  await m.shot('mobile-landing');
  await m.shot('mobile-landing-full', true);
  await m.click('.persona', 'Hyderabad');
  await m.until(`!document.querySelector('#app').hidden && document.querySelector('.msg.genie .bubble')?.textContent`, 'the greeting');
  ok(await m.js(`document.querySelectorAll('.starter').length`) === 4, 'four things to say are offered at the start');
  await m.shot('mobile-start');
  await m.click('.starter');
  await m.settled();
  ok(await m.js(`!document.querySelector('.starter') && document.querySelectorAll('.pv, .opt').length > 0`), 'tapping one gets a dish, and the suggestions make way');
  await m.say('chicken biryani');
  await m.fits('phone, chat');
  await m.shot('mobile-chat');
  await m.click('.mobile-nav button', 'Browse');
  await m.until(`document.querySelectorAll('.r-card').length > 3`);
  await m.fits('phone, browse');
  await m.shot('mobile-browse');
  await m.click('.mobile-nav button', 'Cart');
  await m.fits('phone, cart');
  await m.shot('mobile-cart');
  await m.click('.mobile-nav button', 'Chat');
  await m.click('.pv [data-act="yes"]');
  await m.settled();
  await m.click('.mobile-nav button', 'Orders');
  await m.until(`document.querySelectorAll('.order').length === 1`, 'the order on the Orders tab');
  await m.fits('phone, orders');
  await m.shot('mobile-orders');
}

await Promise.all([walk('desktop', desktop), walk('traps', traps), walk('phone', phone)]);

console.log(`\n${passed} checks passed, ${problems.length} problem${problems.length === 1 ? '' : 's'}`);
for (const x of new Set(problems)) console.log(`  - ${x}`);
await cdp('Browser.close').catch(() => {});
chrome.kill();
server.closeAllConnections(); server.close();
model.closeAllConnections(); model.close();
await sleep(300);
try { rmSync(profile, { recursive: true, force: true }); } catch { /* Windows may hold the profile a moment longer; it is in the temp folder */ }
process.exit(problems.length ? 1 : 0);
