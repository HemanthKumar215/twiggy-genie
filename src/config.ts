// Central configuration. Everything is overridable through environment variables.

const num = (v: string | undefined, d: number): number => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : d;
};

export const config = {
  port: num(process.env.PORT, 3000),
  dbPath: process.env.DB_PATH ?? 'twiggy.db',
  /** Public base URL, used by Genie to reach its own MCP endpoint. */
  selfUrl: process.env.SELF_URL || `http://127.0.0.1:${num(process.env.PORT, 3000)}`,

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
  /** One-click demo personas on the landing page (throwaway, rate-limited accounts). */
  demoEnabled: (process.env.DEMO_ENABLED ?? 'true') !== 'false',
  /** Weather-aware suggestions from Open-Meteo (only public city-centre coordinates are sent). */
  weatherEnabled: (process.env.WEATHER_ENABLED ?? 'true') !== 'false',

  llm: {
    baseUrl: process.env.LLM_BASE_URL ?? 'https://api.groq.com/openai/v1',
    apiKey: process.env.LLM_API_KEY ?? '',
    model: process.env.LLM_MODEL ?? 'llama-3.3-70b-versatile',
    /** USD per million tokens, for the eval cost report. */
    priceInPerM: num(process.env.LLM_PRICE_IN_PER_M, 0.59),
    priceOutPerM: num(process.env.LLM_PRICE_OUT_PER_M, 0.79),
  },
  /** "llm" when an API key is configured, otherwise the deterministic planner. */
  get planner(): 'llm' | 'rules' {
    const forced = process.env.GENIE_PLANNER;
    if (forced === 'llm' || forced === 'rules') return forced;
    return this.llm.apiKey ? 'llm' : 'rules';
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
