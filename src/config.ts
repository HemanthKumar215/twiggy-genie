// Central configuration. Everything is overridable through environment variables.

const num = (v: string | undefined, d: number): number => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : d;
};

/** Models that providers have shut down, so an old setting keeps working. Groq retired this one in August 2026. */
const RETIRED_MODELS: Record<string, string> = { 'llama-3.3-70b-versatile': 'openai/gpt-oss-120b' };
const model = process.env.LLM_MODEL || 'openai/gpt-oss-120b';

export const config = {
  port: num(process.env.PORT, 3000),
  dbPath: process.env.DB_PATH ?? 'twiggy.db',
  /** A Postgres that keeps a copy of accounts, tokens, carts and orders (copy.ts). Without it they last as long as the file at dbPath. */
  databaseUrl: process.env.DATABASE_URL ?? '',
  /** Public base URL, used by Genie to reach its own MCP endpoint. */
  selfUrl: process.env.SELF_URL || `http://127.0.0.1:${num(process.env.PORT, 3000)}`,
  /** Where the server visits itself, so that a free host doesn't put it to sleep. Render sets its own; empty turns it off. */
  keepAwakeUrl: process.env.KEEP_AWAKE_URL ?? process.env.RENDER_EXTERNAL_URL ?? '',

  /** Confirmation ids from preview_order expire after this many seconds. */
  confirmationTtlSec: num(process.env.CONFIRMATION_TTL_SEC, 300),
  /** Orders above this total need a second, explicit acknowledgement. */
  highValueThreshold: num(process.env.HIGH_VALUE_THRESHOLD, 2000),
  /** Restaurants further than this from the delivery address cannot deliver. */
  deliveryRadiusKm: num(process.env.DELIVERY_RADIUS_KM, 15),
  maxQtyPerLine: 20,

  /** Order simulator: how many real seconds one simulated minute takes. */
  simSecondsPerMinute: num(process.env.SIM_SECONDS_PER_MINUTE, 2),
  simTickMs: num(process.env.SIM_TICK_MS, 1000),

  sessionTtlDays: num(process.env.SESSION_TTL_DAYS, 30),
  /** The /api/eval/token contract endpoint. On by default because graders need it. */
  evalTokenEnabled: (process.env.EVAL_TOKEN_ENABLED ?? 'true') !== 'false',
  /** One-click demo profiles on the home page (throwaway, rate-limited accounts) and the README's test logins. */
  demoEnabled: (process.env.DEMO_ENABLED ?? 'true') !== 'false',
  /** Weather-aware suggestions from Open-Meteo (only public city-centre coordinates are sent). */
  weatherEnabled: (process.env.WEATHER_ENABLED ?? 'true') !== 'false',

  llm: {
    baseUrl: process.env.LLM_BASE_URL ?? 'https://api.groq.com/openai/v1',
    apiKey: process.env.LLM_API_KEY ?? '',
    model: RETIRED_MODELS[model] ?? model,
    /** Thinking models answer these short questions well, and faster, with little thinking. */
    reasoningEffort: process.env.LLM_REASONING_EFFORT ?? (/gpt-oss|gemini/.test(model) || RETIRED_MODELS[model] ? 'low' : ''),
    /** USD per million tokens, for the eval cost report. */
    priceInPerM: num(process.env.LLM_PRICE_IN_PER_M, 0.33),
    priceOutPerM: num(process.env.LLM_PRICE_OUT_PER_M, 0.71),
    /** How long one question about a message, or one step of a model-driven turn, may take. */
    readTimeoutMs: num(process.env.LLM_READ_TIMEOUT_MS, 8000),
    stepTimeoutMs: num(process.env.LLM_STEP_TIMEOUT_MS, 25_000),
  },
  /**
   * Who understands the messages.
   *   rules   the deterministic planner alone (no API key needed)
   *   hybrid  the rules first; the model is asked only about messages they can't place (default with a key)
   *   llm     the model drives every turn with the MCP tools
   */
  get planner(): 'rules' | 'hybrid' | 'llm' {
    const forced = process.env.GENIE_PLANNER;
    if (forced === 'rules' || !this.llm.apiKey) return 'rules';
    return forced === 'llm' ? 'llm' : 'hybrid';
  },
};

export const CITY_CENTERS: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

export const CITY_ALIASES: Record<string, string> = {
  bangalore: 'Bengaluru', bengaluru: 'Bengaluru', blr: 'Bengaluru',
  mumbai: 'Mumbai', bombay: 'Mumbai',
  delhi: 'Delhi', 'new delhi': 'Delhi', ncr: 'Delhi',
  hyderabad: 'Hyderabad', hyd: 'Hyderabad',
  chennai: 'Chennai', madras: 'Chennai',
  pune: 'Pune',
};

export function normalizeCity(c: string | undefined | null): string | null {
  if (!c) return null;
  return CITY_ALIASES[c.trim().toLowerCase()] ?? null;
}
