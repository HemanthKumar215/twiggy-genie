// Twiggy for Claude Desktop.
// Claude starts this small program on your computer and talks to it over stdin and stdout, one JSON
// message per line. Every message goes on to the Twiggy server and the answer comes back the same way.
// The rules (allergies, budget, confirmation ids) are all on the server. Nothing is decided here.
'use strict';

const SITE = (process.env.TWIGGY_URL || 'https://twiggy-genie-qct4.onrender.com').replace(/\/+$/, '');
const WAIT_MS = 55_000; // a free server that was asleep needs most of a minute to wake up
// Without a token of your own you get a demo account, with the same profile as the website's "Get a test token" button.
const DEMO = { name: 'Claude Desktop', diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 };

// The token field is optional. When it is empty, some versions of the app send the placeholder's
// own text instead, so only something that looks like a Twiggy token counts.
const ownToken = /tg_[\w-]+/.exec(process.env.TWIGGY_TOKEN || '')?.[0];
let demo; // a promise, so messages that arrive together share one demo account
let protocolVersion; // agreed in "initialize", sent along with every message after it

const post = (path, body, headers = {}) => fetch(SITE + path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(WAIT_MS),
});

async function newDemoToken() {
  const r = await post('/api/eval/token', DEMO);
  if (!r.ok) throw new Error(`Twiggy couldn't create a demo account (${r.status}).`);
  return (await r.json()).token;
}

/** The token to use. Pass the one the server just refused to get a fresh demo account instead. */
async function token(refused) {
  if (ownToken) return ownToken;
  const current = demo;
  if (current && refused && (await current) === refused && demo === current) demo = undefined;
  demo ??= newDemoToken().catch((e) => { demo = undefined; throw e; });
  return demo;
}

async function forward(message) {
  const send = (t) => post('/mcp', message, {
    authorization: `Bearer ${t}`,
    ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}),
  });
  let t = await token();
  let r = await send(t);
  if (r.status === 401 && !ownToken) { // the server restarted and forgot the demo account
    t = await token(t);
    r = await send(t);
  }
  if (r.status === 401) {
    throw new Error(`Your Twiggy token no longer works. Get a new one at ${SITE}, or clear the token in this extension's settings to use a demo account.`);
  }
  const text = await r.text();
  if (!text) return; // notifications have no answer
  let answer;
  try { answer = JSON.parse(text); } catch { throw new Error(`Twiggy sent an answer that can't be read (${r.status}).`); }
  if (message.method === 'initialize' && answer.result) protocolVersion = answer.result.protocolVersion;
  if (message.id !== undefined) reply({ ...answer, id: message.id });
}

function reply(message) { process.stdout.write(`${JSON.stringify(message)}\n`); }

async function handle(line) {
  let message;
  try { message = JSON.parse(line); } catch { console.error('[twiggy] skipped a line that is not JSON'); return; }
  try {
    await forward(message);
  } catch (e) {
    const offline = e.name === 'TimeoutError' || e instanceof TypeError; // how fetch reports "no answer" and "no connection"
    const text = offline ? "Twiggy isn't answering right now. Check your internet connection, then try again in a minute." : e.message;
    console.error(`[twiggy] ${message.method ?? 'message'}: ${text}`);
    if (message.id !== undefined) reply({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: text } });
  }
}

let rest = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  rest = Buffer.concat([rest, Buffer.from(chunk)]);
  for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) { // 10 is a line break
    const line = rest.subarray(0, end).toString('utf8').trim();
    rest = rest.subarray(end + 1);
    if (line) handle(line);
  }
});
