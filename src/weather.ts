// Weather-aware suggestions (bonus). Current conditions for the six city centres come from
// Open-Meteo (free, no key). Only public city-centre coordinates are sent, never anything about
// a user. Reads never wait on the network: the greeting uses whatever is cached, and a
// background refresh keeps the cache warm.

import { CITY_CENTERS, config } from './config.ts';

export type WeatherKind = 'rain' | 'storm' | 'hot' | 'cold' | 'clear' | 'cloudy' | 'fog';
export interface Weather { city: string; tempC: number; kind: WeatherKind; isDay: boolean; fetchedAt: number }

const cache = new Map<string, Weather>();
const FRESH_MS = 2 * 3600_000;

/** WMO weather code + temperature to one of a few kinds a suggestion can use. */
export function classify(code: number, tempC: number): WeatherKind {
  if (code >= 95) return 'storm';
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return 'rain';
  if (code === 45 || code === 48) return 'fog';
  if (tempC >= 33) return 'hot';
  if (tempC <= 18) return 'cold';
  return code <= 1 ? 'clear' : 'cloudy';
}

export function weatherFor(city: string): Weather | null {
  const w = cache.get(city);
  return w && Date.now() - w.fetchedAt < FRESH_MS ? w : null;
}

/** For tests: put a reading in the cache. */
export function setWeather(w: Weather): void { cache.set(w.city, w); }

export async function refreshWeather(fetchImpl: typeof fetch = fetch): Promise<number> {
  let ok = 0;
  await Promise.all(Object.entries(CITY_CENTERS).map(async ([city, c]) => {
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${c.lat}&longitude=${c.lng}&current=temperature_2m,weather_code,is_day`;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return;
      const cur = ((await res.json()) as any)?.current;
      if (typeof cur?.temperature_2m !== 'number' || typeof cur?.weather_code !== 'number') return;
      const tempC = Math.round(cur.temperature_2m);
      cache.set(city, { city, tempC, kind: classify(cur.weather_code, tempC), isDay: cur.is_day === 1, fetchedAt: Date.now() });
      ok++;
    } catch { /* offline or slow: suggestions simply skip the weather */ }
  }));
  return ok;
}

export function startWeather(): void {
  if (!config.weatherEnabled) return;
  void refreshWeather();
  setInterval(() => { void refreshWeather(); }, 30 * 60_000).unref();
}

/** A greeting line and a suggestion chip for notable weather; null when nothing is worth saying. */
export function weatherSuggestion(city: string, streetFood = true): { line: string; chip: string; weather: Weather } | null {
  const w = weatherFor(city);
  if (!w) return null;
  switch (w.kind) {
    case 'rain': case 'storm':
      return streetFood
        ? { weather: w, line: `It's raining in ${city} (${w.tempC}°C): good weather for something hot from a street food stall.`, chip: 'Street food snack under ₹200' }
        : { weather: w, line: `It's raining in ${city} (${w.tempC}°C): good weather for something hot and spicy.`, chip: 'Something spicy under ₹350' };
    case 'hot':
      return { weather: w, line: `It's ${w.tempC}°C in ${city}, so maybe something light.`, chip: 'Something light under ₹300' };
    case 'cold':
      return { weather: w, line: `A cool ${w.tempC}°C in ${city}: a spicy curry might be just right.`, chip: 'Something spicy under ₹350' };
    default:
      return null;
  }
}
