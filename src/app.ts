import express, { type NextFunction, type Request, type Response } from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { DB } from './db.ts';
import type { SiteCopy } from './copy.ts';
import {
  bearerFrom, createUser, issueToken, login, signup, publicProfile, revokeToken, updateProfile, userFromToken, type User,
} from './auth.ts';
import { Commerce } from './commerce.ts';
import { Groups } from './groups.ts';
import { AppError } from './errors.ts';
import { config } from './config.ts';
import { mcpHandler } from './mcp.ts';
import { Genie, type GenieEvent } from './agent/genie.ts';
import { clientKey, rateLimit, secLog, securityHeaders, TRUSTED_PROXIES } from './security.ts';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

/** Demo personas for the landing page. Addresses are illustrative; the cities are the dataset's. */
export const DEMO_PERSONAS = [
  { id: 'veg-bengaluru', label: 'Vegetarian in Bengaluru', detail: 'No peanut · ₹500 budget', name: 'Asha', diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500, address: '12 MG Road, Bengaluru' },
  { id: 'jain-mumbai', label: 'Jain in Mumbai', detail: 'No onion or garlic · ₹400 budget', name: 'Meera', diet: 'jain', allergens: [] as string[], city: 'Mumbai', budget: 400, address: 'Linking Road, Bandra West, Mumbai' },
  { id: 'nonveg-hyderabad', label: 'Non-veg in Hyderabad', detail: 'No shellfish · ₹300 budget', name: 'Imran', diet: 'nonveg', allergens: ['shellfish'], city: 'Hyderabad', budget: 300, address: 'Road No. 36, Jubilee Hills, Hyderabad' },
  { id: 'egg-pune', label: 'Eggetarian in Pune', detail: 'No dairy · ₹600 budget', name: 'Kabir', diet: 'eggetarian', allergens: ['dairy'], city: 'Pune', budget: 600, address: 'FC Road, Shivajinagar, Pune' },
];

declare module 'express-serve-static-core' {
  interface Request { user?: User; token?: string }
}

export function createApp(db: DB, copy?: SiteCopy) {
  const app = express();
  const commerce = new Commerce(db);
  const genie = new Genie(commerce);
  const groups = new Groups(db, commerce);
  app.disable('x-powered-by');
  app.set('trust proxy', TRUSTED_PROXIES);
  app.use(securityHeaders);
  // Broad per-client ceilings; tighter limits sit on the routes that need them.
  app.use('/api', rateLimit('api', 600, 60_000, clientKey));
  app.use('/mcp', rateLimit('mcp', 600, 60_000, clientKey));
  app.use(express.json({ limit: '100kb' }));

  const auth = (req: Request, res: Response, next: NextFunction) => {
    const token = bearerFrom(req.headers.authorization);
    const user = userFromToken(db, token);
    if (!user) {
      secLog(token ? 'bad_token' : 'missing_token', req);
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: { code: 'UNAUTHORIZED', message: 'Sign in first' } });
      return;
    }
    req.user = user;
    req.token = token!;
    next();
  };
  const h = (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (e) { next(e); }
  };

  const upSince = new Date().toISOString();
  app.get('/health', (_req, res) => {
    res.json({ ok: true, up_since: upSince, restaurants: commerce.restaurants.size, dishes: commerce.dishes.size, planner: config.planner, model: genie.model, copy: copy?.status() ?? 'off' });
  });

  // ---------------------------------------------------------- eval contract
  app.post('/api/eval/token', rateLimit('eval_token', 120, 60_000), h((req) => {
    if (!config.evalTokenEnabled) throw new AppError('DISABLED', 'Eval tokens are disabled on this deployment', 404);
    const b = req.body ?? {};
    const user = createUser(db, {
      isEval: true, diet: b.diet ?? 'veg', allergens: b.allergens ?? [], city: b.city ?? 'Bengaluru',
      budget: b.budget === null || b.budget === '' ? undefined : b.budget, name: b.name, address: b.address,
    });
    return { token: issueToken(db, user.id, 'eval'), user: publicProfile(user), mcp_url: '/mcp' };
  }));

  // ---------------------------------------------------------- one-click demo personas
  // Throwaway accounts for judges, like the test-token endpoint: no email or password,
  // a 2-day guest token, rate-limited per IP. Each persona shows off a different guardrail.
  app.get('/api/demo/personas', h(() => ({ enabled: config.demoEnabled, personas: DEMO_PERSONAS.map(({ id, label, detail, diet, city }) => ({ id, label, detail, diet, city })) })));
  app.post('/api/demo', rateLimit('demo', 30, 60_000), h((req, res) => {
    if (!config.demoEnabled) throw new AppError('DISABLED', 'Demo accounts are disabled on this deployment', 404);
    const p = DEMO_PERSONAS.find((x) => x.id === req.body?.persona);
    if (!p) throw new AppError('UNKNOWN_PERSONA', `Pick one of: ${DEMO_PERSONAS.map((x) => x.id).join(', ')}`, 400);
    const user = createUser(db, { isGuest: true, name: p.name, diet: p.diet, allergens: p.allergens, city: p.city, budget: p.budget, address: p.address });
    res.status(201);
    return { token: issueToken(db, user.id, 'guest'), user: publicProfile(user) };
  }));

  // ---------------------------------------------------------- auth + profile
  app.post('/api/auth/signup', rateLimit('signup', 20, 60_000), h(async (req, res) => {
    const user = await signup(db, req.body ?? {});
    res.status(201);
    return { token: issueToken(db, user.id, 'web'), user: publicProfile(user) };
  }));
  app.post('/api/auth/login', rateLimit('login', 20, 60_000), h(async (req) => {
    try {
      const { user, token } = await login(db, req.body?.email, req.body?.password);
      return { token, user: publicProfile(user) };
    } catch (e) {
      if (e instanceof AppError && e.code === 'INVALID_CREDENTIALS') secLog('login_failed', req);
      throw e;
    }
  }));
  app.post('/api/auth/logout', auth, h((req) => { revokeToken(db, req.token!); return { ok: true }; }));
  app.get('/api/me', auth, h((req) => publicProfile(req.user!)));
  app.put('/api/me', auth, h((req) => publicProfile(updateProfile(db, req.user!.id, req.body ?? {}))));
  /** A separate long-lived token for plugging this account into Claude Desktop / Cursor. */
  app.post('/api/me/mcp-token', auth, h((req) => ({ token: issueToken(db, req.user!.id, 'mcp'), mcp_url: '/mcp' })));

  // ---------------------------------------------------------- catalogue
  const numQ = (v: unknown) => (v === undefined || v === '' ? undefined : Number(v));
  app.get('/api/restaurants', auth, h((req) => {
    const q = req.query as Record<string, string | undefined>;
    return commerce.searchRestaurants(req.user!, {
      query: q.query, cuisine: q.cuisine, city: q.city, veg_only: q.veg_only === 'true',
      max_price: numQ(q.max_price), min_rating: numQ(q.min_rating), max_eta_minutes: numQ(q.max_eta_minutes),
      min_spice: numQ(q.min_spice), max_spice: numQ(q.max_spice), include_closed: q.include_closed === 'true',
      sort: q.sort as any, limit: numQ(q.limit),
    });
  }));
  app.get('/api/restaurants/:id/menu', auth, h((req) => commerce.getMenu(req.user!, String(req.params.id), {
    include_unsafe: req.query.include_unsafe === 'true',
  })));

  // ---------------------------------------------------------- cart
  app.get('/api/cart', auth, h((req) => commerce.viewCart(req.user!)));
  app.post('/api/cart/items', auth, h((req) =>
    commerce.addToCart(req.user!, req.body?.dish_id, req.body?.quantity ?? 1, { replace_cart: !!req.body?.replace_cart, extra_allergens: req.body?.exclude_allergens })));
  app.patch('/api/cart/items/:dishId', auth, h((req) => commerce.updateCartItem(req.user!, String(req.params.dishId), req.body?.quantity)));
  app.delete('/api/cart', auth, h((req) => commerce.clearCart(req.user!)));

  // ---------------------------------------------------------- orders
  app.post('/api/orders/preview', auth, h((req) => commerce.previewOrder(req.user!, {
    max_total: req.body?.max_total, delivery_address: req.body?.delivery_address, exclude_allergens: req.body?.exclude_allergens,
  })));
  app.post('/api/orders', auth, h((req, res) => { res.status(201); return commerce.placeOrder(req.user!, req.body ?? {}); }));
  app.get('/api/orders', auth, h((req) => commerce.listOrders(req.user!)));
  app.get('/api/orders/history', auth, h((req) => commerce.orderHistory(req.user!)));
  app.get('/api/orders/:id', auth, h((req) => commerce.getOrder(req.user!, String(req.params.id))));
  app.post('/api/orders/:id/cancel', auth, h((req) => commerce.cancelOrder(req.user!, String(req.params.id))));

  // ---------------------------------------------------------- group orders (bonus)
  // The invite code always travels in a POST body, never in a URL path, so it stays out of logs.
  app.post('/api/groups', auth, h((req, res) => {
    const out = groups.create(req.user!, { restaurant_id: req.body?.restaurant_id });
    res.status(201);
    return { ...out, invite_url: `/?join=${encodeURIComponent(out.invite_code)}` };
  }));
  app.get('/api/groups/active', auth, h((req) => {
    const id = groups.recentFor(req.user!);
    return { group: id ? groups.view(id, req.user!) : null };
  }));
  app.post('/api/groups/invite', rateLimit('group_invite', 60, 60_000), h((req) => groups.invitePreview(req.body?.code)));
  /** Join with your own account (Authorization header), or as a guest with a name, diet and allergies. */
  app.post('/api/groups/join', rateLimit('group_join', 30, 60_000), h((req) => {
    const b = req.body ?? {};
    let user = userFromToken(db, bearerFrom(req.headers.authorization));
    let token: string | undefined;
    if (!user) {
      const host = groups.hostOfInvite(b.code); // validates the code before creating anyone
      if (!String(b.name ?? '').trim()) throw new AppError('NAME_REQUIRED', 'Tell your friends who you are');
      user = createUser(db, { isGuest: true, name: b.name, diet: b.diet ?? 'veg', allergens: b.allergens ?? [], city: host.city });
      token = issueToken(db, user.id, 'guest');
    }
    const group = groups.join(b.code, user, b.name);
    return token ? { token, user: publicProfile(user), group } : { group };
  }));
  app.get('/api/groups/:id', auth, h((req) => groups.view(String(req.params.id), req.user!)));
  app.put('/api/groups/:id/items', auth, h((req) =>
    groups.setItem(String(req.params.id), req.user!, req.body?.dish_id, req.body?.quantity, req.body?.owner_id)));
  app.post('/api/groups/:id/lock', auth, h((req) => groups.setLocked(String(req.params.id), req.user!, req.body?.locked !== false)));
  app.post('/api/groups/:id/invite', auth, h((req) => {
    const out = groups.newInvite(String(req.params.id), req.user!);
    return { ...out, invite_url: `/?join=${encodeURIComponent(out.invite_code)}` };
  }));
  app.post('/api/groups/:id/cancel', auth, h((req) => groups.cancel(String(req.params.id), req.user!)));
  app.post('/api/groups/:id/preview', auth, h((req) => groups.preview(String(req.params.id), req.user!, { delivery_address: req.body?.delivery_address })));
  app.post('/api/groups/:id/order', auth, h((req, res) => {
    res.status(201);
    return groups.place(String(req.params.id), req.user!, req.body ?? {});
  }));

  /** Live order updates (G3), streamed as server-sent events. Read with fetch so the token stays in a header. */
  const openStreams = new Map<string, number>();
  app.get('/api/events', auth, (req, res) => {
    const uid = req.user!.id;
    if ((openStreams.get(uid) ?? 0) >= 5) {
      res.status(429).json({ error: { code: 'TOO_MANY_STREAMS', message: 'Close another tab first.' } });
      return;
    }
    openStreams.set(uid, (openStreams.get(uid) ?? 0) + 1);
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const userId = req.user!.id;
    const onOrder = (e: { userId: string; order: { order_id: string } }) => {
      if (e.userId === userId) { res.write(`event: order\ndata: ${JSON.stringify(e.order)}\n\n`); return; }
      // Friends in a group order hear about its status too (without the host's order details).
      const gid = groups.groupOfOrder(e.order.order_id);
      if (gid && groups.memberIds(gid).includes(userId)) res.write(`event: group\ndata: ${JSON.stringify({ group_id: gid })}\n\n`);
    };
    const onGroup = (e: { groupId: string; memberIds: string[] }) => {
      if (e.memberIds.includes(userId)) res.write(`event: group\ndata: ${JSON.stringify({ group_id: e.groupId })}\n\n`);
    };
    commerce.events.on('order', onOrder);
    commerce.events.on('group', onGroup);
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.on('close', () => {
      clearInterval(ping); commerce.events.off('order', onOrder); commerce.events.off('group', onGroup);
      const n = (openStreams.get(uid) ?? 1) - 1;
      if (n > 0) openStreams.set(uid, n); else openStreams.delete(uid);
    });
  });

  // ---------------------------------------------------------- Genie chat (streams SSE)
  app.post('/api/chat', auth, rateLimit('chat', 30, 60_000, clientKey), async (req, res) => {
    const message = String(req.body?.message ?? '').slice(0, 2000);
    const sessionId = String(req.body?.session_id ?? 'default').slice(0, 64);
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const emit = (e: GenieEvent) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    try {
      await genie.handle({ user: req.user!, token: req.token!, sessionId, message, emit });
    } catch (e) {
      console.error('[chat] failed', e);
      emit({ type: 'error', message: 'Genie hit an error. Please try again.' });
    }
    res.end();
  });
  app.post('/api/chat/reset', auth, h((req) => {
    genie.reset(req.user!.id, String(req.body?.session_id ?? 'default'));
    return { ok: true };
  }));
  app.get('/api/chat/greeting', auth, h((req) => genie.greeting(req.user!)));

  // ---------------------------------------------------------- MCP
  app.all('/mcp', mcpHandler(db, commerce));

  app.use('/api', (_req, res) => { res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such endpoint' } }); });
  app.use(express.static(PUBLIC_DIR, { extensions: ['html'] }));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) { res.status(err.status).json(err.toJSON()); return; }
    if (err instanceof SyntaxError) { res.status(400).json({ error: { code: 'BAD_JSON', message: 'Malformed JSON body' } }); return; }
    // Body-parser and similar errors carry a 4xx status (e.g. 413 body too large): pass it on, without internals.
    const status = (err as { status?: number })?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: { code: status === 413 ? 'BODY_TOO_LARGE' : 'BAD_REQUEST', message: 'Request rejected' } });
      return;
    }
    console.error(err);
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal error' } });
  });

  return { app, commerce, genie, groups };
}
