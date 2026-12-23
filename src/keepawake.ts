// Render's free plan puts a service to sleep after 15 minutes without a visitor. The next request then waits up to a
// minute, and the database file starts empty again. A request to the public address counts as a visitor, so the server
// visits itself. Render describes what that costs: one service that never sleeps uses up to 744 of the workspace's
// 750 free hours a month (https://render.com/articles/do-render-apps-sleep-or-have-cold-starts).

/** Often enough that a visit may fail and the next one still comes in time. */
export const KEEP_AWAKE_MS = 5 * 60_000;

/** Requests `<publicUrl>/health` on a timer and returns a function that stops it. Without an address it does nothing. */
export function startKeepAwake(publicUrl: string, everyMs = KEEP_AWAKE_MS): () => void {
  if (!URL.canParse('/health', publicUrl)) return () => {};
  const url = new URL('/health', publicUrl);
  const visit = async (): Promise<void> => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      await res.text();
      if (!res.ok) console.warn(`keep-awake: ${url.host} answered ${res.status}`);
    } catch (e) {
      console.warn(`keep-awake: no answer from ${url.host} (${(e as Error).message})`);
    }
  };
  const timer = setInterval(() => { void visit(); }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
