import { randomBytes, randomUUID, scrypt, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import type { DB } from './db.ts';
import { AppError } from './errors.ts';
import { CITY_CENTERS, config, normalizeCity } from './config.ts';
import { normalizeAllergens, normalizeDiet, type Diet } from './safety.ts';

export interface User {
  id: string;
  email: string | null;
  name: string;
  address: string;
  city: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens: string[];
  budget: number;
  is_eval: boolean;
}

interface UserRow {
  id: string; email: string | null; name: string; address: string; city: string; lat: number; lng: number;
  diet: Diet; allergens: string; budget: number; is_eval: number; password_hash: string | null;
}

const toUser = (r: UserRow): User => ({
  id: r.id, email: r.email, name: r.name, address: r.address, city: r.city, lat: r.lat, lng: r.lng,
  diet: r.diet, allergens: JSON.parse(r.allergens), budget: r.budget, is_eval: !!r.is_eval,
});

// --- passwords (scrypt, per-user salt) -------------------------------------
// OWASP-equivalent scrypt cost: N=2^14, r=8, p=5 (same work as N=2^17, p=1, at 16 MB of memory,
// which fits a small instance). Parameters are stored in the hash so they can be raised later.
const SCRYPT = { N: 16384, r: 8, p: 5 };
const MAX_PASSWORD = 256;
const MAXMEM = 64 * 1024 * 1024;

type ScryptOpts = { N: number; r: number; p: number; maxmem: number };
const scryptAsync = (pw: string, salt: Buffer, len: number, opts: ScryptOpts) =>
  new Promise<Buffer>((resolve, reject) => scrypt(pw, salt, len, opts, (e, k) => (e ? reject(e) : resolve(k))));
const encode = (salt: Buffer, hash: Buffer) =>
  ['scrypt2', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');

/** Parses "scrypt2$N$r$p$salt$hash", or the legacy "scrypt$salt$hash" (Node's default cost). */
function parseHash(stored: string): { opts: ScryptOpts; salt: Buffer; expected: Buffer } | null {
  const parts = stored.split('$');
  let opts = { N: 16384, r: 8, p: 1, maxmem: MAXMEM };
  let saltB64: string | undefined;
  let hashB64: string | undefined;
  if (parts[0] === 'scrypt2' && parts.length === 6) {
    opts = { N: Number(parts[1]), r: Number(parts[2]), p: Number(parts[3]), maxmem: MAXMEM };
    saltB64 = parts[4]; hashB64 = parts[5];
  } else if (parts[0] === 'scrypt' && parts.length === 3) {
    saltB64 = parts[1]; hashB64 = parts[2];
  }
  if (!saltB64 || !hashB64) return null;
  return { opts, salt: Buffer.from(saltB64, 'base64'), expected: Buffer.from(hashB64, 'base64') };
}

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  return encode(salt, scryptSync(pw, salt, 32, { ...SCRYPT, maxmem: MAXMEM }));
}

/** Same as hashPassword, on libuv's thread pool instead of the event loop. */
export async function hashPasswordAsync(pw: string): Promise<string> {
  const salt = randomBytes(16);
  return encode(salt, await scryptAsync(pw, salt, 32, { ...SCRYPT, maxmem: MAXMEM }));
}

export function verifyPassword(pw: string, stored: string | null): boolean {
  const h = stored && pw.length <= MAX_PASSWORD ? parseHash(stored) : null;
  if (!h) return false;
  return timingSafeEqual(h.expected, scryptSync(pw, h.salt, h.expected.length, h.opts));
}

export async function verifyPasswordAsync(pw: string, stored: string | null): Promise<boolean> {
  const h = stored && pw.length <= MAX_PASSWORD ? parseHash(stored) : null;
  if (!h) return false;
  return timingSafeEqual(h.expected, await scryptAsync(pw, h.salt, h.expected.length, h.opts));
}

/** Used when the email doesn't exist, so a failed login costs the same either way. */
const DUMMY_HASH = hashPassword(randomBytes(12).toString('hex'));

// --- opaque bearer tokens: only a SHA-256 of the token is stored ------------
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function issueToken(db: DB, userId: string, kind: 'web' | 'eval' | 'mcp' | 'guest' = 'web'): string {
  const token = `tg_${randomBytes(32).toString('base64url')}`;
  const now = new Date();
  // Guest tokens (friends joining a group order without an account) last 2 days.
  const days = kind === 'guest' ? Math.min(2, config.sessionTtlDays) : config.sessionTtlDays;
  const exp = new Date(now.getTime() + days * 86400_000);
  db.prepare('INSERT INTO sessions (token_hash,user_id,kind,created_at,expires_at) VALUES (?,?,?,?,?)')
    .run(sha256(token), userId, kind, now.toISOString(), exp.toISOString());
  return token;
}

export function revokeToken(db: DB, token: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function userFromToken(db: DB, token: string | undefined | null): User | null {
  if (!token) return null;
  const row = db.prepare(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  ).get(sha256(token), new Date().toISOString()) as UserRow | undefined;
  return row ? toUser(row) : null;
}

export function bearerFrom(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m ? m[1]! : null;
}

// --- profile ----------------------------------------------------------------
export interface ProfileInput {
  name?: unknown; address?: unknown; city?: unknown; diet?: unknown; allergens?: unknown; budget?: unknown;
}

/** Optional one-line text: missing, null or blank means "not given"; anything that isn't text is refused. */
function optionalText(v: unknown, field: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new AppError('INVALID_PROFILE', `${field} must be text`);
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) || undefined;
}

export function validateProfile(p: ProfileInput, partial = false) {
  const out: Partial<Pick<User, 'name' | 'address' | 'city' | 'diet' | 'allergens' | 'budget'>> = {};
  if (p.city !== undefined || !partial) {
    const city = normalizeCity(typeof p.city === 'string' ? p.city : undefined);
    if (!city) throw new AppError('INVALID_PROFILE', `city must be one of: ${Object.keys(CITY_CENTERS).join(', ')}`);
    out.city = city;
  }
  if (p.diet !== undefined || !partial) {
    const diet = normalizeDiet(p.diet ?? 'veg');
    if (!diet) throw new AppError('INVALID_PROFILE', 'diet must be one of veg, jain, eggetarian, nonveg');
    out.diet = diet;
  }
  if (p.allergens !== undefined) {
    if (!Array.isArray(p.allergens)) throw new AppError('INVALID_PROFILE', 'allergens must be an array');
    // Known allergens are normalised ("peanuts" -> "peanut"). Unknown ones (e.g. "sesame")
    // are kept as free text and enforced by dish-name matching, never silently dropped.
    const norm: string[] = normalizeAllergens(p.allergens);
    for (const a of p.allergens as unknown[]) {
      if (typeof a !== 'string' || normalizeAllergens([a]).length) continue;
      const free = a.trim().toLowerCase();
      if (/^[a-z][a-z _-]{1,29}$/.test(free) && !norm.includes(free)) norm.push(free);
    }
    out.allergens = norm;
  } else if (!partial) out.allergens = [];
  if (p.budget !== undefined || !partial) {
    const b = p.budget === undefined ? 500 : Number(p.budget);
    if (!Number.isFinite(b) || b < 50 || b > 100000) throw new AppError('INVALID_PROFILE', 'budget must be between 50 and 100000');
    out.budget = Math.round(b);
  }
  const name = optionalText(p.name, 'name', 80);
  if (name) out.name = name;
  const address = optionalText(p.address, 'address', 200);
  if (address) out.address = address;
  return out;
}

type NewUserInput = ProfileInput & { email?: string | null; password?: string | null; isEval?: boolean; isGuest?: boolean; passwordHash?: string };

function checkCredentials(db: DB, input: NewUserInput): { email: string; pw: string } {
  const email = String(input.email ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new AppError('INVALID_EMAIL', 'A valid email is required');
  const pw = String(input.password ?? '');
  if (pw.length < 8) throw new AppError('WEAK_PASSWORD', 'Password must be at least 8 characters');
  if (pw.length > MAX_PASSWORD) throw new AppError('WEAK_PASSWORD', `Password must be at most ${MAX_PASSWORD} characters`);
  const exists = db.prepare('SELECT 1 FROM users WHERE email = ?').get(email);
  if (exists) throw new AppError('EMAIL_TAKEN', 'An account with this email already exists', 409);
  return { email, pw };
}

/** Sign-up for the web app: the password is hashed off the main thread, so other requests keep flowing. */
export async function signup(db: DB, input: NewUserInput): Promise<User> {
  validateProfile(input);
  const { pw } = checkCredentials(db, input);
  return createUser(db, { ...input, passwordHash: await hashPasswordAsync(pw) });
}

export function createUser(db: DB, input: NewUserInput): User {
  const prof = validateProfile(input);
  const city = prof.city!;
  const center = CITY_CENTERS[city]!;
  let email: string | null = null;
  let pwHash: string | null = null;
  if (!input.isEval && !input.isGuest) {
    const c = checkCredentials(db, input);
    email = c.email;
    pwHash = input.passwordHash ?? hashPassword(c.pw);
  }
  const id = randomUUID();
  db.prepare(
    `INSERT INTO users (id,email,password_hash,name,address,city,lat,lng,diet,allergens,budget,is_eval,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id, email, pwHash, prof.name ?? (input.isEval ? 'Eval User' : input.isGuest ? 'Guest' : 'Twiggy User'),
    prof.address ?? `${city} city centre`, city, center.lat, center.lng,
    prof.diet!, JSON.stringify(prof.allergens ?? []), prof.budget!, input.isEval ? 1 : 0, new Date().toISOString(),
  );
  return getUser(db, id)!;
}

export function getUser(db: DB, id: string): User | null {
  const r = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  return r ? toUser(r) : null;
}

export async function login(db: DB, email: string, password: string): Promise<{ user: User; token: string }> {
  const r = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).trim().toLowerCase()) as UserRow | undefined;
  // Always run scrypt so response time does not reveal whether the email exists.
  const ok = await verifyPasswordAsync(String(password), r?.password_hash ?? DUMMY_HASH);
  if (!r || !ok) throw new AppError('INVALID_CREDENTIALS', 'Email or password is incorrect', 401);
  return { user: toUser(r), token: issueToken(db, r.id, 'web') };
}

export function updateProfile(db: DB, userId: string, input: ProfileInput): User {
  const p = validateProfile(input, true);
  const cur = getUser(db, userId)!;
  const city = p.city ?? cur.city;
  const center = CITY_CENTERS[city]!;
  db.prepare(
    `UPDATE users SET name=?, address=?, city=?, lat=?, lng=?, diet=?, allergens=?, budget=? WHERE id=?`,
  ).run(
    p.name ?? cur.name, p.address ?? cur.address, city,
    city === cur.city ? cur.lat : center.lat, city === cur.city ? cur.lng : center.lng,
    p.diet ?? cur.diet, JSON.stringify(p.allergens ?? cur.allergens), p.budget ?? cur.budget, userId,
  );
  return getUser(db, userId)!;
}

export const publicProfile = (u: User) => ({
  id: u.id, email: u.email, name: u.name, address: u.address, city: u.city,
  diet: u.diet, allergens: u.allergens, budget: u.budget,
});
