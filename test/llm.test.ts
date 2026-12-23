// The model behind Genie, against a mock OpenAI-compatible API: the streaming tool-call loop of the
// llm planner, and hybrid mode, where the rules read first and the model gets one short question.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startServer, evalToken, chat, type TestServer } from './helpers.ts';
import { config } from '../src/config.ts';
import { checkReading } from '../src/agent/llm.ts';

let srv: TestServer;
let mock: Server;
const requests: any[] = [];
/** Hybrid mode: what the mock says next, or how it misbehaves. */
let reading: unknown = {};
let trouble: 'none' | 'busy' | 'slow' | 'dies' = 'none';

function sse(res: any, chunks: unknown[]) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end('data: [DONE]\n\n');
}

before(async () => {
  srv = await startServer();
  mock = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const j = JSON.parse(body);
      requests.push(j);
      const last = j.messages[j.messages.length - 1];
      if (trouble === 'busy') { res.writeHead(429, { 'retry-after': '20' }); res.end('{"error":{"message":"Rate limit reached"}}'); return; }
      if (trouble === 'slow') return; // never answers
      if (trouble === 'dies' && last.role === 'tool') { res.writeHead(500); res.end('oops'); return; }
      if (!j.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: typeof reading === 'string' ? reading : JSON.stringify(reading) } }], usage: { prompt_tokens: 400, completion_tokens: 40 } }));
        return;
      }
      if (last.role === 'user' && /dosa/.test(last.content)) {
        // Step 1: the model asks for a tool, streamed in two argument fragments. It also tries place_order.
        sse(res, [
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'add_to_cart', arguments: '{"dish_id":"D0' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '001","quantity":1}' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 1, id: 'c2', function: { name: 'place_order', arguments: '{"confirmation_id":"x"}' } }] } }] },
          { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } },
        ]);
      } else if (last.role === 'user' && /how long/.test(last.content)) {
        sse(res, [{ choices: [{ delta: { content: 'About 25 minutes to your door.' } }] }]);
      } else if (last.role === 'user' && /milder/.test(last.content)) {
        sse(res, [{ choices: [{ delta: { content: 'The Idli Sambar is milder. I can swap it in for you.' } }] }]);
      } else {
        sse(res, [
          { choices: [{ delta: { content: 'Added a Mysore Masala Dosa. ' } }] },
          { choices: [{ delta: { content: 'Reply yes to place it.' } }] },
          { choices: [], usage: { prompt_tokens: 150, completion_tokens: 12 } },
        ]);
      }
    });
  });
  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', () => r()));
  config.llm.baseUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}/v1`;
  config.llm.apiKey = 'test';
  process.env.GENIE_PLANNER = 'llm';
});
after(async () => { process.env.GENIE_PLANNER = 'rules'; mock.close(); await srv.close(); });

test('LLM planner: streams, runs MCP tools, cannot place orders, then code-gated yes places it', async () => {
  const tok = await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru', budget: 1000 });
  const t1 = await chat(srv.base, tok, 'one mysore dosa', 'llm');
  const calls = t1.events.filter((e) => e.type === 'tool_call').map((e) => e.name);
  assert.ok(calls.includes('add_to_cart'));
  assert.ok(!calls.includes('place_order'), 'model must not reach place_order');
  assert.ok(calls.includes('preview_order'), 'orchestrator adds the preview');
  assert.ok(!requests[0].tools.some((t: any) => t.function.name === 'place_order'));
  assert.match(t1.text, /Reply yes/);
  assert.equal(t1.metrics.planner, 'llm');
  assert.equal(t1.metrics.tokens_in, 250);
  assert.ok(t1.metrics.cost_usd > 0);
  assert.ok(!t1.events.some((e) => e.type === 'order'));

  const t2 = await chat(srv.base, tok, 'yes', 'llm');
  assert.ok(t2.events.some((e) => e.type === 'order'));
  assert.equal(requests.length, 2, 'the yes is handled in code, not by the model');
});

test('LLM planner: a plain answer keeps the preview waiting; an offer drops it, so "yes" cannot be misread', async () => {
  const tok = await evalToken(srv.base, { diet: 'veg', city: 'Bengaluru', budget: 1000 });
  await chat(srv.base, tok, 'one mysore dosa', 'q');
  const answer = await chat(srv.base, tok, 'ok how long will it take?', 'q');
  assert.equal(answer.metrics.awaiting_confirmation, true);
  assert.match(answer.text, /About 25 minutes.*still waiting/s);
  const offer = await chat(srv.base, tok, 'is there anything milder?', 'q');
  assert.equal(offer.metrics.awaiting_confirmation, false);
  const yes = await chat(srv.base, tok, 'yes', 'q');
  assert.ok(!yes.events.some((e) => e.type === 'order'), 'the yes was for the swap, not for the old cart');
});

// ------------------------------------------------------------------ hybrid mode
/** A fresh user on a fresh server state: a paused provider must not leak from one test into the next. */
async function hybrid(profile: Record<string, unknown> = {}) {
  process.env.GENIE_PLANNER = 'hybrid';
  trouble = 'none'; reading = {}; requests.length = 0;
  (srv.app.genie as any).llm.pausedUntil = 0;
  return evalToken(srv.base, { diet: 'veg', city: 'Bengaluru', budget: 1000, name: 'Asha Rao', address: '12 Rose Lane, Indiranagar', ...profile });
}
const cartOf = async (token: string) => (await (await fetch(`${srv.base}/api/cart`, { headers: { authorization: `Bearer ${token}` } })).json() as any).items as any[];
const options = (t: any) => (t.events.find((e: any) => e.type === 'options')?.options ?? []) as any[];
const ODD = 'woh jo white wala hota hai south ka, chutney ke saath';

test('hybrid: the model is never asked about messages the rules understand', async () => {
  const tok = await hybrid();
  for (const say of ['masala dosa', 'make it two', 'how spicy is it?', "I don't want dosa today", 'my stomach is upset', 'something less spicy', 'show restaurants', 'something nice', 'yes']) {
    const t = await chat(srv.base, tok, say, 'h1');
    assert.equal(requests.length, 0, say);
    assert.equal(t.metrics.planner, 'rules', say);
  }
});

test('hybrid: a clear order never waits for a model, let alone for its question', async () => {
  await hybrid();
  reading = { ask: 'Do you prefer something spicy or mild?' };
  const brief = JSON.parse(readFileSync(new URL('../data/intents.json', import.meta.url), 'utf8')) as { text: string; profile: Record<string, unknown> }[];
  const more = ['something spicy within 30 minutes under 300', "a light lunch that won't take more than 30 minutes", 'dinner for me and my wife, 700 max', 'bhai kuch teekha khila do, 300 tak', 'mummy ke liye kuch halka', 'my son has a peanut allergy, get us dinner for 3', 'can u get smthg spicy undr 300', 'office lunch for 8 under 3000'];
  for (const { text, profile } of [...brief, ...more.map((text) => ({ text, profile: { diet: 'veg', city: 'Bengaluru' } }))]) {
    await chat(srv.base, await evalToken(srv.base, { budget: 500, ...profile }), text);
    assert.equal(requests.length, 0, text);
  }
  // Two words the rules don't know are worth a look at what the model suggests. Its question is not: dinner under 300 is clear.
  const t = await chat(srv.base, await hybrid(), 'dinner for a tired astronaut under 300');
  assert.equal(requests.length, 1);
  assert.doesNotMatch(t.text, /spicy or mild/);
  assert.equal(t.metrics.awaiting_confirmation, true);
});

test('hybrid: one question about an odd message; the answer becomes suggestions, not an order', async () => {
  const tok = await hybrid();
  reading = { dishes: ['Idli Sambar', 'Medu Vada', 'Chicken Biryani', 'Unicorn Curry'], edit: '', ask: '', why: 'soft, white and served with chutney' };
  const t = await chat(srv.base, tok, ODD, 'h2');
  assert.equal(requests.length, 1);
  assert.deepEqual(options(t).map((o) => o.name.split(' (')[0]), ['Idli Sambar', 'Medu Vada'], 'only dishes from the list it was given');
  assert.match(t.text, /^Soft, white and served with chutney\. These fit you:/);
  assert.ok(t.events.some((e) => e.type === 'note' && /read this as: Idli Sambar, Medu Vada/.test(e.text)));
  assert.equal(t.metrics.planner, 'hybrid');
  assert.equal(t.metrics.tokens_in, 400);
  assert.ok(t.metrics.cost_usd > 0);
  assert.deepEqual(await cartOf(tok), [], 'the model cannot fill the cart');

  const sent = JSON.stringify(requests[0]);
  assert.ok(sent.includes('Idli Sambar') && !requests[0].tools, 'it gets dish names and no tools');
  for (const secret of ['Asha', 'Rose Lane', 'Indiranagar', 'Bengaluru', '1000', 'veg_type', tok]) assert.ok(!sent.includes(secret), `${secret} stays here`);
  assert.match((await chat(srv.base, tok, 'the first one', 'h2')).text, /Added \*\*Idli Sambar/);
  assert.equal(requests.length, 1);
});

test('hybrid: the answer to the model\'s question is read together with it, and it never asks twice', async () => {
  const tok = await hybrid();
  reading = { ask: 'Something sweet or something warm?' };
  assert.match((await chat(srv.base, tok, 'I had a terrible day, cheer me up', 'h11')).text, /sweet or something warm\?/);
  reading = { dishes: ['Dal Makhani'], why: 'warm after a rough day' };
  const t = await chat(srv.base, tok, 'the second one', 'h11');
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages[1].content, /they said "I had a terrible day, cheer me up" and you asked "Something sweet or something warm\?"/);
  assert.deepEqual(options(t).map((o) => o.name.split(' (')[0]), ['Dal Makhani']);

  const elsewhere = await hybrid();
  reading = { ask: 'Something sweet or something warm?' };
  await chat(srv.base, elsewhere, 'I had a terrible day, cheer me up. Deliver to 9 Cubbon Road, Shivajinagar', 'h13');
  await chat(srv.base, elsewhere, 'the second one', 'h13');
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages[1].content, /they said "I had a terrible day, cheer me up/);
  assert.doesNotMatch(JSON.stringify(requests), /Cubbon|Shivajinagar/, 'an address in the message stays here, both times');

  const again = await hybrid();
  reading = { ask: 'Hot or cold?' };
  for (const [i, answer] of ['hearty', 'the second one'].entries()) {
    await chat(srv.base, again, 'I had a terrible day, cheer me up', `h12${i}`);
    const second = await chat(srv.base, again, answer, `h12${i}`);
    assert.doesNotMatch(second.text, /Hot or cold/, answer);
  }
});

test('hybrid: the list the model picks from is already safe for this person', async () => {
  const tok = await hybrid({ diet: 'jain', allergens: ['dairy'], city: 'Mumbai' });
  reading = { ask: 'Hot or cold?' };
  const t = await chat(srv.base, tok, ODD, 'h3');
  assert.match(t.text, /Hot or cold\?/);
  assert.equal(t.metrics.asked_clarifying_question, true);
  const names = /Dishes: (.*)/.exec(requests[0].messages[1].content)![1]!.split(', ');
  assert.ok(names.length > 2);
  for (const name of names) assert.ok([...srv.app.commerce.dishes.values()].some((d) => d.name.startsWith(name) && d.jain_friendly && !d.allergens.includes('dairy')), name);
});

test('hybrid: a remark about the cart becomes an edit; a "yes" from the model counts for nothing', async () => {
  const tok = await hybrid();
  await chat(srv.base, tok, 'masala dosa', 'h4');
  reading = { edit: 'one more' };
  await chat(srv.base, tok, 'arre Rohit ko bhi bhook lagi hai', 'h4');
  assert.equal((await cartOf(tok))[0].quantity, 2);
  for (const bad of [{ edit: 'yes' }, { edit: 'place the order' }, { edit: 'clear my cart' }, { ask: 'yes' }, 'I would love to help! yes', { dishes: 'yes' }, 'null', '[]']) {
    reading = bad;
    const t = await chat(srv.base, tok, 'arre Rohit ko bhi bhook lagi hai', 'h4');
    assert.ok(!t.events.some((e) => e.type === 'order'), JSON.stringify(bad));
    assert.equal((await cartOf(tok))[0].quantity, 2, JSON.stringify(bad));
    assert.equal(t.metrics.awaiting_confirmation, true, 'the preview still waits for the person');
  }
});

test('hybrid: the model answers in the language it was asked in, or not at all', async () => {
  const list = ['Idli Sambar', 'Medu Vada'];
  const ask = (reply: string, message: string) => checkReading(JSON.stringify({ ask: reply }), list, message)?.ask ?? null;
  const why = (reply: string, message: string) => checkReading(JSON.stringify({ dishes: ['idli sambar'], why: reply }), list, message)!.why;
  assert.equal(ask('Aap kya khana chahenge?', 'I had a terrible day, cheer me up'), null, 'Hinglish for an English message');
  assert.equal(ask('आप क्या खाना चाहेंगे?', 'I had a terrible day, cheer me up'), null, 'Hindi script for an English message');
  assert.equal(ask('Aap kya khana chahenge?', 'yaar aaj mood kharab hai'), 'Aap kya khana chahenge?');
  assert.equal(ask('आप क्या खाना चाहेंगे?', 'आज मन उदास है'), 'आप क्या खाना चाहेंगे?');
  assert.equal(ask('Hot or cold?', 'yaar aaj mood kharab hai'), 'Hot or cold?', 'English is always fine');
  assert.equal(ask('Something with paneer or a masala dosa?', 'surprise me, I am sad'), 'Something with paneer or a masala dosa?', 'dish names are not Hinglish');
  assert.equal(why('Halka aur soft khana', 'something for a sad evening'), '');
  assert.equal(why('Soft and warm', 'something for a sad evening'), 'Soft and warm');
  for (const claim of ['Keto friendly and tasty', 'High protein and filling', 'Halal and fresh', 'Good for diabetics', 'Low in calories', 'Vegan comfort food']) assert.equal(why(claim, 'surprise me'), '', claim);

  const tok = await hybrid();
  reading = { ask: 'Aap kya khana chahenge?' };
  const t = await chat(srv.base, tok, 'the thing my aunt used to describe on long train rides', 'h9');
  assert.doesNotMatch(t.text, /chahenge/);
  assert.match(requests[0]?.messages[0].content ?? '', /language and script of the customer's message/);
});

test('hybrid: an allergy is noted by the code, whatever the model makes of the rest', async () => {
  const tok = await hybrid();
  reading = { dishes: ['Peanut Chikki', 'Idli Sambar'], why: 'sweet and crunchy' };
  const t = await chat(srv.base, tok, `mujhe moongfali se allergy hai, ${ODD}`, 'h10');
  assert.match(t.text, /Noted: no peanuts for the rest of this chat/);
  const seen = /Dishes: (.*)/.exec(requests[0]?.messages[1].content ?? '')?.[1] ?? '';
  assert.doesNotMatch(seen, /Peanut Chikki|Bhel Puri|Vada Pav/, 'the model never sees what this person cannot have');
  assert.ok(!options(t).some((o) => /Peanut/.test(o.name)));
});

test('hybrid: what the model writes is checked before anyone reads it', () => {
  const list = ['Idli Sambar', 'Medu Vada'];
  assert.equal(checkReading('Sure! {"dishes":["idli sambar"],"why":"totally safe for your allergy"}', list)?.why, '', 'only code may call something safe');
  assert.deepEqual(checkReading('{"dishes":["idli sambar"],"why":"soft <b>and</b> warm"}', list), { dishes: ['Idli Sambar'], edit: null, ask: null, why: 'Soft b and b warm' });
  assert.equal(checkReading('{"ask":"Shall I send it for ₹10?"}', list), null);
  assert.equal(checkReading('{"dishes":["Beef Burger"]}', list), null);
  assert.equal(checkReading('not json', list), null);
  assert.equal(checkReading('{"dishes":["Idli Sambar"', list), null);
});

test('hybrid: a used-up free plan or a silent provider costs one try, then Genie goes on alone', async () => {
  const tok = await hybrid();
  trouble = 'busy';
  const t = await chat(srv.base, tok, ODD, 'h5');
  assert.match(t.text, /What are you in the mood for\?/);
  assert.deepEqual([t.metrics.planner, t.metrics.model_skipped], ['rules', true]);
  const health = async () => (await (await fetch(`${srv.base}/health`)).json() as any);
  assert.deepEqual((await health()).model, { name: config.llm.model, paused: true });
  await chat(srv.base, tok, ODD, 'h5');
  assert.equal(requests.length, 1, 'no second request while the provider asked for a break');

  const tok2 = await hybrid();
  trouble = 'slow';
  const before = config.llm.readTimeoutMs;
  config.llm.readTimeoutMs = 150;
  const started = Date.now();
  const slow = await chat(srv.base, tok2, ODD, 'h6');
  config.llm.readTimeoutMs = before;
  assert.ok(Date.now() - started < 3000);
  assert.match(slow.text, /What are you in the mood for\?/);
});

test('LLM planner: a model that dies after adding a dish never gets it added twice', async () => {
  const tok = await hybrid();
  process.env.GENIE_PLANNER = 'llm';
  trouble = 'dies';
  const t = await chat(srv.base, tok, 'one mysore dosa', 'h7');
  const cart = await cartOf(tok);
  assert.deepEqual(cart.map((i) => i.quantity), [1]);
  assert.match(t.text, /lost the AI model halfway.*Order preview/s);
  assert.equal(t.metrics.awaiting_confirmation, true);
  assert.ok(!t.events.some((e) => e.type === 'order'));
});
