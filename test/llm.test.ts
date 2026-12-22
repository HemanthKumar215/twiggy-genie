// Exercises the LLM planner's streaming + tool-call loop against a mock OpenAI-compatible API.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startServer, evalToken, chat, type TestServer } from './helpers.ts';
import { config } from '../src/config.ts';

let srv: TestServer;
let mock: Server;
const requests: any[] = [];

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
      if (last.role === 'user' && /dosa/.test(last.content)) {
        // Step 1: the model asks for a tool, streamed in two argument fragments. It also tries place_order.
        sse(res, [
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'add_to_cart', arguments: '{"dish_id":"D0' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '001","quantity":1}' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 1, id: 'c2', function: { name: 'place_order', arguments: '{"confirmation_id":"x"}' } }] } }] },
          { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } },
        ]);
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
