import { getDb } from './db.ts';
import { openCopy } from './copy.ts';
import { createApp } from './app.ts';
import { config } from './config.ts';
import { addTestLogins } from './demo.ts';
import { startSimulator } from './simulator.ts';
import { startWeather } from './weather.ts';
import { KEEP_AWAKE_MS, startKeepAwake } from './keepawake.ts';

const db = getDb(config.dbPath);
const copy = openCopy(db, config.databaseUrl);
const { app, commerce } = createApp(db, copy);
await copy?.start(); // accounts and orders from before the last update or restart
if (config.demoEnabled) addTestLogins(db);
startSimulator(commerce);
startWeather();
startKeepAwake(config.keepAwakeUrl);

// Housekeeping: expired bearer tokens are deleted hourly (they are already rejected once expired).
const purge = () => db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date().toISOString());
purge();
setInterval(purge, 3600_000).unref();

const server = app.listen(config.port, () => {
  console.log(`Twiggy Genie listening on http://localhost:${config.port}`);
  console.log(`  MCP endpoint: http://localhost:${config.port}/mcp  (Bearer token from POST /api/eval/token)`);
  console.log(`  Genie: ${config.planner === 'rules' ? 'rules only (set LLM_API_KEY to add an AI model)' : `${config.planner} (${config.llm.model})`}`);
  if (config.keepAwakeUrl) console.log(`  Keep-awake: visits ${config.keepAwakeUrl} every ${KEEP_AWAKE_MS / 60_000} minutes`);
  if (copy) console.log(`  Copy of accounts and orders: ${JSON.stringify(copy.status())}`);
});

// A host that replaces this server says so first: take no new requests and save what changed in the last seconds.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.close();
    setTimeout(() => process.exit(0), 10_000).unref();
    void Promise.resolve(copy?.stop()).finally(() => process.exit(0));
  });
}
