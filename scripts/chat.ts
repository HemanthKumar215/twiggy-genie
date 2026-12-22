// Terminal client for Genie. Usage:
//   node scripts/chat.ts [baseUrl] '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru"}' "message 1" "message 2" ...
// With no messages it reads lines from stdin.
import { createInterface } from 'node:readline';

const base = process.argv[2] ?? 'http://localhost:3000';
const profile = JSON.parse(process.argv[3] ?? '{"diet":"veg","allergens":[],"city":"Bengaluru","budget":500}');
const messages = process.argv.slice(4);

const tokenRes = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) });
const { token } = await tokenRes.json() as { token: string };

async function send(message: string) {
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ message, session_id: 'cli' }),
  });
  const text = await res.text();
  process.stdout.write(`\n\x1b[1myou>\x1b[0m ${message}\n`);
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const e = JSON.parse(line.slice(6));
    if (e.type === 'tool_call') process.stdout.write(`\x1b[2m  → ${e.name}(${JSON.stringify(e.args)})\x1b[0m\n`);
    else if (e.type === 'tool_result') process.stdout.write(`\x1b[2m  ← ${e.ok ? 'ok' : 'ERR'} ${e.summary}\x1b[0m\n`);
    else if (e.type === 'text') process.stdout.write(e.delta);
    else if (e.type === 'done') process.stdout.write(`\n\x1b[2m  [${e.metrics.tool_calls} tools, ${e.metrics.latency_ms} ms${e.metrics.order_placed ? `, order ${e.metrics.order_placed}` : ''}]\x1b[0m\n`);
  }
}

if (messages.length) {
  for (const m of messages) await send(m);
} else {
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) if (line.trim()) await send(line.trim());
}
