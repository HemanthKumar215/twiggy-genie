import { getDb } from './db.ts';
import { createApp } from './app.ts';
import { config } from './config.ts';
import { startSimulator } from './simulator.ts';

const db = getDb(config.dbPath);
const { app, commerce } = createApp(db);
startSimulator(commerce);

app.listen(config.port, () => {
  console.log(`Twiggy Genie listening on http://localhost:${config.port}`);
  console.log(`  MCP endpoint: http://localhost:${config.port}/mcp  (Bearer token from POST /api/eval/token)`);
  console.log(`  Genie planner: ${config.planner}${config.planner === 'llm' ? ` (${config.llm.model})` : ' (set LLM_API_KEY to use an LLM)'}`);
});
