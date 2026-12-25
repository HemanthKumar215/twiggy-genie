import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb } from '../src/db.ts';
import { createApp } from '../src/app.ts';
import { config } from '../src/config.ts';
import { SiteCopy, type CopyStore } from '../src/copy.ts';

export interface TestServer { base: string; close: () => Promise<void>; app: ReturnType<typeof createApp>; copy?: SiteCopy }

/** Boots the whole app on a random port with an in-memory database. With `store` it first reads back the copy in there. */
export async function startServer(store?: CopyStore): Promise<TestServer> {
  process.env.GENIE_PLANNER = 'rules';
  const db = openDb(':memory:');
  const copy = store && new SiteCopy(db, store);
  const app = createApp(db, copy);
  await copy?.sync();
  const server: Server = await new Promise((resolve) => { const s = app.app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.selfUrl = base;
  return { base, app, copy, close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

export async function evalToken(base: string, profile: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) });
  if (!res.ok) throw new Error(`token ${res.status}`);
  return ((await res.json()) as { token: string }).token;
}

export interface ChatTurn { text: string; events: any[]; metrics: any }

export async function chat(base: string, token: string, message: string, sessionId = 't'): Promise<ChatTurn> {
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ message, session_id: sessionId }),
  });
  const raw = await res.text();
  const events = raw.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  return {
    events,
    text: events.filter((e) => e.type === 'text').map((e) => e.delta).join(''),
    metrics: events.find((e) => e.type === 'done')?.metrics,
  };
}
