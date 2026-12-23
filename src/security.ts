// HTTP hardening: security headers, rate limits and a security event log.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/** The web app loads only its own script, styles and a data: favicon, so the policy can be strict. */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function securityHeaders(req: Request, res: Response, next: NextFunction) {
  res.set({
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    // Voice input needs the microphone on this origin only; nothing else is used.
    'Permissions-Policy': 'microphone=(self), camera=(), geolocation=(), payment=(), usb=()',
  });
  // HSTS only over HTTPS (Render terminates TLS; `trust proxy` makes req.secure reliable).
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  // API responses carry tokens and personal data: never cache them.
  if (req.path.startsWith('/api/') || req.path === '/mcp') res.set('Cache-Control', 'no-store');
  next();
}

/** One JSON line per security-relevant event. Never logs tokens, passwords or request bodies. */
/**
 * A random secret made at startup and known only to this process. Genie's own MCP connection
 * sends it, which is how the MCP server tells the in-app Genie apart from outside assistants.
 */
export const GENIE_INTERNAL_KEY = randomBytes(32).toString('hex');
export function isGenieInternal(header: unknown): boolean {
  if (typeof header !== 'string' || header.length !== GENIE_INTERNAL_KEY.length) return false;
  return timingSafeEqual(Buffer.from(header), Buffer.from(GENIE_INTERNAL_KEY));
}

export function secLog(event: string, req: Request, extra: Record<string, unknown> = {}) {
  console.warn(JSON.stringify({ sec: event, at: new Date().toISOString(), ip: req.ip, method: req.method, path: req.path, ...extra }));
}

/**
 * Whose word counts for who is asking: the host's own proxies (private addresses) and Cloudflare, which
 * Render puts in front of every site. Express walks X-Forwarded-For back from the last proxy and takes the
 * first address that isn't one of these, so anything a visitor writes into that header is ignored.
 * Without this every visitor looks like the same proxy, and strangers share one rate limit.
 * Cloudflare's ranges: https://www.cloudflare.com/ips
 */
export const TRUSTED_PROXIES = ['loopback', 'linklocal', 'uniquelocal',
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'];

/** Rate-limit key: the bearer token's hash when present (one user), else the client IP. */
export function clientKey(req: Request): string {
  const auth = req.headers.authorization;
  if (auth && /^Bearer\s+\S+/i.test(auth)) return 't:' + createHash('sha256').update(auth.trim()).digest('hex').slice(0, 32);
  return 'ip:' + req.ip;
}

/**
 * Fixed-window rate limiter. Expired windows are swept on a timer, so the map cannot grow
 * without bound under a flood of distinct clients.
 */
export function rateLimit(name: string, max: number, windowMs: number, keyOf: (req: Request) => string = (r) => 'ip:' + r.ip) {
  const hits = new Map<string, { n: number; reset: number }>();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, e] of hits) if (e.reset < now) hits.delete(k);
  }, Math.max(windowMs, 10_000));
  sweep.unref();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = keyOf(req);
    const now = Date.now();
    const e = hits.get(key);
    if (!e || e.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++e.n > max) {
      res.set('Retry-After', String(Math.ceil((e.reset - now) / 1000)));
      if (e.n === max + 1) secLog('rate_limited', req, { limiter: name });
      res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests, slow down.' } });
      return;
    }
    next();
  };
}
