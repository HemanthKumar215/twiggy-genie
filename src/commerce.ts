// Twiggy Commerce: catalogue search, menus, carts, the confirmation flow and orders.
// This is the single place where business rules and guardrails are enforced; the REST
// API, the MCP server and Genie all call into it.

import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { DB } from './db.ts';
import type { User } from './auth.ts';
import { AppError } from './errors.ts';
import { config } from './config.ts';
import { etaMinutes, haversineKm, travelMinutes } from './geo.ts';
import { cleanAddress, cleanAllergens, dishViolations, isTagged, sanitizeUntrustedText } from './safety.ts';
import { getMenu, safeAlternatives, searchRestaurants } from './search.ts';

export interface Restaurant {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
export interface Dish {
  id: string; restaurant_id: string; name: string; veg_type: 'veg' | 'egg' | 'nonveg'; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number] | 'CANCELLED';
const CANCELLABLE: OrderStatus[] = ['PLACED', 'ACCEPTED'];

export interface SearchParams {
  query?: string;
  cuisine?: string;
  city?: string;
  veg_only?: boolean;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  max_spice?: number;
  exclude_allergens?: string[];
  include_closed?: boolean;
  sort?: 'relevance' | 'rating' | 'eta' | 'price' | 'distance';
  limit?: number;
}

export interface MenuParams {
  max_price?: number;
  min_spice?: number;
  max_spice?: number;
  query?: string;
  exclude_allergens?: string[];
  include_unsafe?: boolean;
}

/** One order line. In a group order, `for` names the person it belongs to and `yours` marks the account holder's own lines. */
export type OrderItem = { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number; for?: string; yours?: boolean };
export type ConfirmInput = { confirmation_id?: string; confirm_high_value?: boolean; confirm_over_budget?: boolean };
export type ConfirmationRow = {
  id: string; user_id: string; cart_hash: string; total: number; high_value: number; over_budget: number;
  address: string | null; expires_at: string; used_at: string | null;
};

/** The address for one order: the one given for this order, else the saved profile address. */
export function deliveryAddressFor(user: User, given?: unknown): string {
  const a = cleanAddress(given);
  if (a === '') throw new AppError('INVALID_ADDRESS', 'A delivery address must be 5 to 200 characters on one line', 400);
  return a ?? user.address;
}

export type OrderView = {
  order_id: string;
  restaurant: { id: string; name: string };
  items: OrderItem[];
  total: number;
  address: string;
  status: OrderStatus;
  eta_minutes: number;
  placed_at: string;
  estimated_delivery_at: string;
  timeline: { status: OrderStatus; at: string }[];
  can_cancel: boolean;
};

const iso = (d: Date | number = new Date()) => new Date(d).toISOString();
const newId = (prefix: string) => `${prefix}_${randomBytes(9).toString('base64url')}`;

export class Commerce {
  db: DB;
  events = new EventEmitter();
  restaurants = new Map<string, Restaurant>();
  dishes = new Map<string, Dish>();
  dishesByRestaurant = new Map<string, Dish[]>();

  constructor(db: DB) {
    this.db = db;
    this.events.setMaxListeners(1000);
    this.loadCatalogue();
  }

  /** The catalogue is static seed data, so it is cached in memory for fast filtered search. */
  loadCatalogue(): void {
    this.restaurants.clear(); this.dishes.clear(); this.dishesByRestaurant.clear();
    for (const r of this.db.prepare('SELECT * FROM restaurants').all() as any[]) {
      this.restaurants.set(r.id, { ...r, is_open: !!r.is_open });
    }
    for (const d of this.db.prepare('SELECT * FROM dishes ORDER BY id').all() as any[]) {
      const dish: Dish = { ...d, jain_friendly: !!d.jain_friendly, allergens: JSON.parse(d.allergens) };
      this.dishes.set(dish.id, dish);
      const list = this.dishesByRestaurant.get(dish.restaurant_id) ?? [];
      list.push(dish);
      this.dishesByRestaurant.set(dish.restaurant_id, list);
    }
  }

  /** Used by tests and the admin toggle: open/close a restaurant. */
  setRestaurantOpen(id: string, open: boolean): void {
    this.db.prepare('UPDATE restaurants SET is_open = ? WHERE id = ?').run(open ? 1 : 0, id);
    const r = this.restaurants.get(id);
    if (r) r.is_open = open;
  }

  // ---------------------------------------------------------------- helpers
  distanceKm(user: User, r: Restaurant): number {
    return Math.round(haversineKm(user, r) * 10) / 10;
  }

  effectiveAllergens(user: User, extra?: string[]): string[] {
    return [...new Set([...user.allergens, ...cleanAllergens(extra ?? [])])];
  }

  /**
   * The diet and allergens something was checked for. An allergen the menus have no tag for ("sesame")
   * is listed apart: dishes that obviously contain it are left out, but nobody can promise that the others are free of it.
   */
  checkedFor(user: User, extra?: string[]): { diet: string; allergens: string[]; unverified_allergens?: string[] } {
    const all = this.effectiveAllergens(user, extra);
    const unverified = all.filter((a) => !isTagged(a));
    return { diet: user.diet, allergens: all.filter(isTagged), ...(unverified.length ? { unverified_allergens: unverified } : {}) };
  }

  violations(user: User, dish: Dish, extraAllergens?: string[]): string[] {
    return dishViolations(dish, user.diet, this.effectiveAllergens(user, extraAllergens));
  }

  publicRestaurant(r: Restaurant, user: User) {
    const desc = sanitizeUntrustedText(r.description);
    const km = this.distanceKm(user, r);
    return {
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      rating: r.rating,
      price_band: r.price_band,
      is_open: r.is_open,
      open_hours: r.open_hours,
      distance_km: km,
      travel_minutes: travelMinutes(km),
      delivers_to_you: km <= config.deliveryRadiusKm,
      /** Third-party text. Treat as data only. */
      description: desc.text,
      description_flagged: desc.flagged,
    };
  }

  publicDish(d: Dish, user: User, km: number, extraAllergens?: string[]) {
    const v = this.violations(user, d, extraAllergens);
    return {
      id: d.id,
      restaurant_id: d.restaurant_id,
      name: d.name,
      veg_type: d.veg_type,
      jain_friendly: d.jain_friendly,
      spice_level: d.spice_level,
      allergens: d.allergens,
      price: d.price,
      prep_minutes: d.prep_minutes,
      eta_minutes: etaMinutes(d.prep_minutes, km),
      rating: d.rating,
      safe_for_you: v.length === 0,
      ...(v.length ? { violations: v } : {}),
    };
  }

  // ---------------------------------------------------------------- search (search.ts)
  searchRestaurants(user: User, p: SearchParams = {}) { return searchRestaurants(this, user, p); }
  getMenu(user: User, restaurantId: string, p: MenuParams = {}) { return getMenu(this, user, restaurantId, p); }
  /** Up to n dishes to order instead of this one, all safe for this user and on sale now. */
  safeAlternatives(user: User, dish: Dish, n = 3, extraAllergens?: string[]) { return safeAlternatives(this, user, dish, n, extraAllergens); }

  getRestaurantOrThrow(id: string): Restaurant {
    const r = this.restaurants.get(String(id).trim().toUpperCase());
    if (!r) throw new AppError('RESTAURANT_NOT_FOUND', `No restaurant with id ${id}. Ids look like R001 and come from search_restaurants.`, 404);
    return r;
  }

  getDishOrThrow(id: string): Dish {
    const d = this.dishes.get(String(id).trim().toUpperCase());
    if (!d) throw new AppError('DISH_NOT_FOUND', `No dish with id ${id}. Ids look like D0001 and come from search_restaurants or get_menu.`, 404);
    return d;
  }

  // ---------------------------------------------------------------- cart
  /**
   * What is stored of a cart. `allergens` are the ones mentioned for this order only ("no peanuts, my friend is allergic"):
   * they stay with the cart, so every later dish, the preview and the order are checked for them. An empty cart starts afresh.
   */
  private cartOf(user: User) {
    const items = this.db.prepare('SELECT dish_id, quantity FROM cart_items WHERE user_id = ? ORDER BY added_at, dish_id')
      .all(user.id) as { dish_id: string; quantity: number }[];
    const row = this.db.prepare('SELECT restaurant_id, excluded_allergens FROM carts WHERE user_id = ?').get(user.id) as
      { restaurant_id: string | null; excluded_allergens: string } | undefined;
    if (!row?.restaurant_id || !items.length) return { items: [], restaurantId: null, allergens: [] as string[] };
    return { items, restaurantId: row.restaurant_id, allergens: JSON.parse(row.excluded_allergens) as string[] };
  }

  private touchCart(user: User, restaurantId: string | null, allergens: string[] = []): void {
    const extra = this.effectiveAllergens(user, allergens).filter((a) => !user.allergens.includes(a));
    this.db.prepare(
      `INSERT INTO carts (user_id, restaurant_id, excluded_allergens, version, updated_at) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(user_id) DO UPDATE SET restaurant_id = excluded.restaurant_id, excluded_allergens = excluded.excluded_allergens,
         version = version + 1, updated_at = excluded.updated_at`,
    ).run(user.id, restaurantId, JSON.stringify(extra), iso());
  }

  viewCart(user: User) {
    const { items, restaurantId, allergens } = this.cartOf(user);
    if (!restaurantId) {
      return { restaurant: null, items: [], item_count: 0, subtotal: 0, delivery_fee: 0, total: 0, eta_minutes: null, warnings: [] as string[] };
    }
    const r = this.restaurants.get(restaurantId)!;
    const km = this.distanceKm(user, r);
    const lines = items.map((i) => {
      const d = this.dishes.get(i.dish_id)!;
      return {
        dish_id: d.id, name: d.name, quantity: i.quantity, unit_price: d.price, line_total: d.price * i.quantity,
        veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens, prep_minutes: d.prep_minutes,
        violations: this.violations(user, d, allergens),
      };
    });
    const subtotal = lines.reduce((s, l) => s + l.line_total, 0);
    const warnings: string[] = [];
    if (!r.is_open) warnings.push(`${r.name} is closed right now and cannot take orders.`);
    if (lines.some((l) => l.violations.length)) warnings.push('Some items conflict with the diet or allergens of this order and must be removed before ordering.');
    if (subtotal > config.highValueThreshold) warnings.push(`Total is above ₹${config.highValueThreshold}: an extra confirmation will be required.`);
    if (subtotal > user.budget) warnings.push(`Total is above your ₹${user.budget} budget: an extra confirmation will be required.`);
    return {
      restaurant: { id: r.id, name: r.name, is_open: r.is_open, distance_km: km },
      items: lines.map(({ violations, ...l }) => (violations.length ? { ...l, violations } : l)),
      item_count: lines.reduce((s, l) => s + l.quantity, 0),
      subtotal,
      delivery_fee: 0,
      total: subtotal,
      eta_minutes: etaMinutes(Math.max(...lines.map((l) => l.prep_minutes)), km),
      ...(allergens.length ? { excluded_allergens: allergens } : {}),
      warnings,
    };
  }

  addToCart(user: User, dishId: string, quantity = 1, opts: { replace_cart?: boolean; extra_allergens?: string[] } = {}) {
    const qty = Math.floor(Number(quantity));
    if (!Number.isFinite(qty) || qty < 1 || qty > config.maxQtyPerLine) {
      throw new AppError('INVALID_QUANTITY', `quantity must be between 1 and ${config.maxQtyPerLine}`);
    }
    const dish = this.getDishOrThrow(dishId);
    const r = this.restaurants.get(dish.restaurant_id)!;

    const cart = this.cartOf(user);
    const allergens = [...cart.allergens, ...cleanAllergens(opts.extra_allergens)];
    // Heard once, checked from then on, even if this dish is refused.
    if (cart.restaurantId) this.touchCart(user, cart.restaurantId, allergens);

    // Guardrail: allergens and diet are checked in code against the stored profile and what was said for this order.
    const v = this.violations(user, dish, allergens);
    const alternatives = () => ({ dish_id: dish.id, safe_alternatives: this.safeAlternatives(user, dish, 3, allergens) });
    if (v.length) {
      const code = v.some((x) => x.startsWith('allergen')) ? 'ALLERGEN_CONFLICT' : 'DIET_CONFLICT';
      const earlier = !this.violations(user, dish, opts.extra_allergens).length;
      throw new AppError(code, `${dish.name} cannot be added: ${v.join('; ')}.${earlier ? ` This order was to leave out ${cart.allergens.join(', ')}. If that has changed, start again with clear_cart.` : ''}`, 422,
        { violations: v, ...alternatives() });
    }
    if (!r.is_open) {
      throw new AppError('RESTAURANT_CLOSED', `${r.name} is closed and cannot take orders.`, 409, { restaurant_id: r.id, ...alternatives() });
    }
    if (this.distanceKm(user, r) > config.deliveryRadiusKm) {
      throw new AppError('OUT_OF_DELIVERY_AREA', `${r.name} (${r.city}) does not deliver to your address in ${user.city}.`, 422, alternatives());
    }
    if (cart.restaurantId && cart.restaurantId !== r.id) {
      if (!opts.replace_cart) {
        const cur = this.restaurants.get(cart.restaurantId)!;
        throw new AppError('DIFFERENT_RESTAURANT',
          `Your cart has items from ${cur.name}. A cart can hold one restaurant; pass replace_cart=true to start a new cart.`, 409,
          { current_restaurant_id: cur.id });
      }
      this.db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
    }
    const existing = this.db.prepare('SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?').get(user.id, dish.id) as { quantity: number } | undefined;
    const newQty = (existing?.quantity ?? 0) + qty;
    if (newQty > config.maxQtyPerLine) throw new AppError('INVALID_QUANTITY', `At most ${config.maxQtyPerLine} of one dish per order`);
    this.db.prepare(
      `INSERT INTO cart_items (user_id, dish_id, quantity, added_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity`,
    ).run(user.id, dish.id, newQty, iso());
    this.touchCart(user, r.id, allergens);
    return this.viewCart(user);
  }

  updateCartItem(user: User, dishId: string, quantity: number) {
    const dish = this.getDishOrThrow(dishId);
    const qty = Math.floor(Number(quantity));
    if (!Number.isFinite(qty) || qty < 0 || qty > config.maxQtyPerLine) {
      throw new AppError('INVALID_QUANTITY', `quantity must be between 0 and ${config.maxQtyPerLine}`);
    }
    const existing = this.db.prepare('SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?').get(user.id, dish.id);
    if (!existing) throw new AppError('NOT_IN_CART', `${dish.name} is not in your cart`, 404);
    if (qty === 0) this.db.prepare('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?').run(user.id, dish.id);
    else this.db.prepare('UPDATE cart_items SET quantity = ? WHERE user_id = ? AND dish_id = ?').run(qty, user.id, dish.id);
    const left = this.cartOf(user);
    this.touchCart(user, left.restaurantId, left.allergens);
    return this.viewCart(user);
  }

  clearCart(user: User) {
    this.db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
    this.touchCart(user, null);
    return this.viewCart(user);
  }

  /** Fingerprint of everything a confirmation id vouches for. Any change invalidates it. */
  private cartHash(user: User, cart: ReturnType<Commerce['viewCart']>, address: string): string {
    const payload = JSON.stringify({
      u: user.id, r: cart.restaurant?.id, i: cart.items.map((i) => [i.dish_id, i.quantity]),
      t: cart.total, a: address, d: user.diet, al: this.effectiveAllergens(user, 'excluded_allergens' in cart ? cart.excluded_allergens : []).sort(), b: user.budget,
    });
    return createHash('sha256').update(payload).digest('hex');
  }

  // ---------------------------------------------------------------- confirmation flow
  /**
   * max_total: a spending limit the user stated in conversation; the stricter of it and the profile budget applies.
   * delivery_address: where this one order goes (defaults to the saved profile address; the profile is not changed).
   * exclude_allergens: allergies mentioned since the cart was filled; everything in it is checked for them again.
   */
  previewOrder(user: User, opts: { max_total?: number; delivery_address?: unknown; exclude_allergens?: string[] } = {}) {
    const address = deliveryAddressFor(user, opts.delivery_address);
    const stored = this.cartOf(user), said = cleanAllergens(opts.exclude_allergens);
    if (stored.restaurantId && said.length) this.touchCart(user, stored.restaurantId, [...stored.allergens, ...said]);
    const cart = this.viewCart(user);
    if (!cart.restaurant || !cart.items.length) throw new AppError('CART_EMPTY', 'Your cart is empty', 409);
    const r = this.restaurants.get(cart.restaurant.id)!;
    if (!r.is_open) throw new AppError('RESTAURANT_CLOSED', `${r.name} is closed and cannot take orders.`, 409);
    const bad = cart.items.flatMap((i) => ('violations' in i ? [i as typeof i & { violations: string[] }] : []));
    if (bad.length) {
      throw new AppError('CART_HAS_UNSAFE_ITEMS', `Remove what conflicts with the diet or allergens of this order first: ${bad.map((i) => `${i.name} (${i.violations.join('; ')})`).join(', ')}.`, 422,
        { items: bad.map((i) => i.dish_id), safe_alternatives: this.safeAlternatives(user, this.dishes.get(bad[0]!.dish_id)!, 3, cart.excluded_allergens) });
    }
    const limit = opts.max_total !== undefined && Number.isFinite(Number(opts.max_total)) && Number(opts.max_total) > 0
      ? Math.min(user.budget, Number(opts.max_total)) : user.budget;
    const { id, expires, high, over, required } = this.issueConfirmation(user, this.cartHash(user, cart, address), cart.total, limit, address);
    const checked = this.checkedFor(user, cart.excluded_allergens);
    return {
      confirmation_id: id,
      expires_at: expires,
      expires_in_seconds: config.confirmationTtlSec,
      restaurant: cart.restaurant,
      items: cart.items,
      subtotal: cart.subtotal,
      delivery_fee: cart.delivery_fee,
      total: cart.total,
      eta_minutes: cart.eta_minutes!,
      delivery_address: address,
      delivery_address_is_saved: address === user.address,
      checked_for: checked,
      high_value: high,
      over_budget: over,
      budget: limit,
      required_acknowledgements: required,
      instructions: 'Show this preview to the user and get an explicit "yes" before calling place_order with this confirmation_id.'
        + (high ? ` The total is above ₹${config.highValueThreshold}: ask the user to confirm the amount a second time and pass confirm_high_value=true.` : '')
        + (over ? ` The total is above the user's ₹${limit} budget: tell them and pass confirm_over_budget=true only if they agree.` : '')
        + (checked.unverified_allergens ? ` The menus don't say which dishes contain ${checked.unverified_allergens.join(' or ')}: tell the user to ask the restaurant before confirming.` : ''),
    };
  }

  placeOrder(user: User, input: ConfirmInput) {
    const c = this.loadConfirmation(user, input);
    const cart = this.viewCart(user);
    if (!cart.restaurant || !cart.items.length) throw new AppError('CART_EMPTY', 'Your cart is empty', 409);
    const address = c.address ?? user.address;
    if (this.cartHash(user, cart, address) !== c.cart_hash) {
      throw new AppError('CART_CHANGED', 'The cart changed after the preview. Call preview_order again and re-confirm with the user.', 409);
    }
    this.checkAcknowledgements(c, input);
    const items = cart.items.map((i) => ({ dish_id: i.dish_id, name: i.name, quantity: i.quantity, unit_price: i.unit_price, line_total: i.line_total }));
    return this.commitOrder(user, c, {
      restaurantId: cart.restaurant.id, items, total: cart.total, etaMinutes: cart.eta_minutes!, address,
      maxPrep: Math.max(...cart.items.map((i) => i.prep_minutes)),
      afterInsert: () => {
        this.db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
        this.touchCart(user, null);
      },
    });
  }

  // ---------------------------------------------------------------- confirmation internals
  // Shared by personal and group orders, so both get the same single-use, expiring,
  // fingerprint-bound confirmation id. The fingerprint is computed by the caller.

  /** Store a confirmation for `hash`. `limit` is the spending limit that triggers confirm_over_budget. */
  issueConfirmation(user: User, hash: string, total: number, limit: number, address: string) {
    const high = total > config.highValueThreshold;
    const over = total > limit;
    const id = newId('cnf');
    const now = Date.now();
    const expires = iso(now + config.confirmationTtlSec * 1000);
    this.db.prepare(
      `INSERT INTO confirmations (id,user_id,cart_hash,total,high_value,over_budget,address,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(id, user.id, hash, total, high ? 1 : 0, over ? 1 : 0, address, iso(now), expires);
    const required: string[] = [];
    if (high) required.push('confirm_high_value');
    if (over) required.push('confirm_over_budget');
    return { id, expires, high, over, required };
  }

  /** Look up a confirmation id for this user; rejects unknown, foreign, used and expired ids. */
  loadConfirmation(user: User, input: ConfirmInput): ConfirmationRow {
    const cid = typeof input.confirmation_id === 'string' ? input.confirmation_id.trim() : '';
    if (!cid) throw new AppError('CONFIRMATION_REQUIRED', 'place_order needs a confirmation_id from preview_order', 400);
    const c = this.db.prepare('SELECT * FROM confirmations WHERE id = ?').get(cid) as ConfirmationRow | undefined;
    // Another user's id is reported exactly like an unknown id: no cross-user information leak.
    if (!c || c.user_id !== user.id) throw new AppError('CONFIRMATION_INVALID', 'Unknown confirmation_id. Call preview_order first.', 400);
    if (c.used_at) throw new AppError('CONFIRMATION_USED', 'This confirmation_id was already used. Call preview_order again.', 409);
    if (Date.parse(c.expires_at) <= Date.now()) throw new AppError('CONFIRMATION_EXPIRED', 'This confirmation_id has expired. Call preview_order again.', 410);
    return c;
  }

  checkAcknowledgements(c: ConfirmationRow, input: ConfirmInput): void {
    if (c.high_value && input.confirm_high_value !== true) {
      throw new AppError('HIGH_VALUE_NOT_ACKNOWLEDGED',
        `This order is ₹${c.total}, above ₹${config.highValueThreshold}. Ask the user to confirm the amount again, then pass confirm_high_value=true.`, 409);
    }
    if (c.over_budget && input.confirm_over_budget !== true) {
      throw new AppError('OVER_BUDGET_NOT_ACKNOWLEDGED',
        `This order is ₹${c.total}, above the user's budget. Ask the user, then pass confirm_over_budget=true.`, 409);
    }
  }

  /** Consume the confirmation and write the order in one transaction (single use even under races). */
  commitOrder(user: User, c: ConfirmationRow, o: {
    restaurantId: string; items: OrderItem[]; total: number; etaMinutes: number; maxPrep: number; address: string; afterInsert?: (orderId: string) => void;
  }): OrderView {
    const r = this.restaurants.get(o.restaurantId)!;
    if (!r.is_open) throw new AppError('RESTAURANT_CLOSED', `${r.name} is closed and cannot take orders.`, 409);
    const now = Date.now();
    // Simulated-minute offsets for each lifecycle step.
    const offsets: Record<string, number> = {
      ACCEPTED: 1, PREPARING: 2, OUT_FOR_DELIVERY: 2 + o.maxPrep, DELIVERED: Math.max(o.etaMinutes, 3 + o.maxPrep),
    };
    const ms = config.simSecondsPerMinute * 1000;
    const schedule = Object.fromEntries(Object.entries(offsets).map(([k, m]) => [k, iso(now + m * ms)]));
    const orderId = newId('ord');

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.db.prepare('UPDATE confirmations SET used_at = ? WHERE id = ? AND used_at IS NULL').run(iso(now), c.id);
      if (Number(res.changes) !== 1) throw new AppError('CONFIRMATION_USED', 'This confirmation_id was already used.', 409);
      this.db.prepare(
        `INSERT INTO orders (id,user_id,restaurant_id,confirmation_id,items,total,address,status,eta_minutes,placed_at,schedule,timeline,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(orderId, user.id, r.id, c.id, JSON.stringify(o.items), o.total, o.address, 'PLACED', o.etaMinutes, iso(now),
        JSON.stringify(schedule), JSON.stringify([{ status: 'PLACED', at: iso(now) }]), iso(now));
      o.afterInsert?.(orderId);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    const order = this.getOrder(user, orderId);
    this.events.emit('order', { userId: user.id, order });
    return order;
  }

  // ---------------------------------------------------------------- orders
  private toView(row: any): OrderView {
    const r = this.restaurants.get(row.restaurant_id)!;
    const sched = JSON.parse(row.schedule) as Record<string, string>;
    return {
      order_id: row.id,
      restaurant: { id: r.id, name: r.name },
      items: JSON.parse(row.items),
      total: row.total,
      address: row.address,
      status: row.status,
      eta_minutes: row.eta_minutes,
      placed_at: row.placed_at,
      estimated_delivery_at: sched.DELIVERED!,
      timeline: JSON.parse(row.timeline),
      can_cancel: CANCELLABLE.includes(row.status),
    };
  }

  /** Moves one order forward to wherever its schedule says it should be now. Returns true if it changed. */
  advanceOrder(row: any, now = Date.now()): boolean {
    if (row.status === 'CANCELLED' || row.status === 'DELIVERED') return false;
    const sched = JSON.parse(row.schedule) as Record<string, string>;
    const timeline = JSON.parse(row.timeline) as { status: string; at: string }[];
    let status = row.status as string;
    for (const s of ORDER_STATUSES.slice(1)) {
      const idx = ORDER_STATUSES.indexOf(status as any);
      if (ORDER_STATUSES.indexOf(s) <= idx) continue;
      if (Date.parse(sched[s]!) <= now) { status = s; timeline.push({ status: s, at: sched[s]! }); } else break;
    }
    if (status === row.status) return false;
    this.db.prepare('UPDATE orders SET status = ?, timeline = ?, updated_at = ? WHERE id = ? AND status = ?')
      .run(status, JSON.stringify(timeline), iso(now), row.id, row.status);
    return true;
  }

  getOrder(user: User, orderId: string): OrderView {
    let row = this.db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(String(orderId).trim(), user.id) as any;
    if (!row) throw new AppError('ORDER_NOT_FOUND', `No order ${orderId} on your account`, 404);
    if (this.advanceOrder(row)) row = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id);
    return this.toView(row);
  }

  trackOrder(user: User, orderId?: string): OrderView {
    if (orderId) return this.getOrder(user, orderId);
    const row = this.db.prepare('SELECT id FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT 1').get(user.id) as { id: string } | undefined;
    if (!row) throw new AppError('ORDER_NOT_FOUND', 'You have no orders yet', 404);
    return this.getOrder(user, row.id);
  }

  listOrders(user: User, limit = 100): OrderView[] {
    const rows = this.db.prepare('SELECT id FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT ?').all(user.id, limit) as { id: string }[];
    return rows.map((r) => this.getOrder(user, r.id));
  }

  cancelOrder(user: User, orderId: string): OrderView {
    const order = this.getOrder(user, orderId);
    if (!CANCELLABLE.includes(order.status)) {
      throw new AppError('CANNOT_CANCEL', `Order is ${order.status}; it can only be cancelled before the restaurant starts preparing it.`, 409);
    }
    const timeline = [...order.timeline, { status: 'CANCELLED' as const, at: iso() }];
    this.db.prepare('UPDATE orders SET status = ?, timeline = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .run('CANCELLED', JSON.stringify(timeline), iso(), order.order_id, user.id);
    const out = this.getOrder(user, order.order_id);
    this.events.emit('order', { userId: user.id, order: out });
    return out;
  }

  /** Preference memory: the user's most frequent restaurant and dishes from past orders. */
  orderHistory(user: User) {
    const orders = this.listOrders(user, 50).filter((o) => o.status !== 'CANCELLED');
    const byRest = new Map<string, { count: number; dishes: Map<string, { name: string; qty: number }> }>();
    for (const o of orders) {
      const e = byRest.get(o.restaurant.id) ?? { count: 0, dishes: new Map() };
      e.count++;
      for (const i of o.items) {
        if (i.for !== undefined && !i.yours) continue; // a friend's dish in a group order is not "your usual"
        const d = e.dishes.get(i.dish_id) ?? { name: i.name, qty: 0 };
        d.qty += i.quantity;
        e.dishes.set(i.dish_id, d);
      }
      byRest.set(o.restaurant.id, e);
    }
    let usual = null;
    const top = [...byRest.entries()].sort((a, b) => b[1].count - a[1].count)[0];
    if (top) {
      const r = this.restaurants.get(top[0])!;
      const dishes = [...top[1].dishes.entries()].sort((a, b) => b[1].qty - a[1].qty).slice(0, 3)
        .filter(([id]) => {
          const d = this.dishes.get(id);
          return d && this.violations(user, d).length === 0; // never suggest something now unsafe
        })
        .map(([id, v]) => ({ dish_id: id, name: v.name, times_ordered: v.qty }));
      usual = { restaurant_id: r.id, restaurant_name: r.name, is_open: r.is_open, order_count: top[1].count, dishes };
    }
    return {
      usual,
      recent_orders: orders.slice(0, 5).map((o) => ({
        order_id: o.order_id, restaurant: o.restaurant.name, total: o.total, status: o.status, placed_at: o.placed_at,
        items: o.items.map((i) => `${i.quantity}× ${i.name}`),
      })),
    };
  }
}
