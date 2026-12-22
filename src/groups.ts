// Group orders (bonus): the host shares a link, friends add their own dishes from one
// restaurant, and the host places a single order for everyone.
//
// Guardrails, all in code:
// - Each person's dishes are checked against *that person's* diet and allergens, when added
//   and again at checkout (profiles can change in between).
// - Only members can see a group; joining needs the invite code, stored only as a hash.
// - Checkout uses the same confirmation ids as personal orders: the host previews a locked
//   group, gets a single-use, expiring id bound to a fingerprint of every line and every
//   member's profile, and must still acknowledge totals above ₹2,000 or above their budget.

import { createHash, randomBytes } from 'node:crypto';
import type { DB } from './db.ts';
import { getUser, type User } from './auth.ts';
import { deliveryAddressFor, type Commerce, type ConfirmInput, type OrderItem, type OrderView } from './commerce.ts';
import { AppError } from './errors.ts';
import { config } from './config.ts';
import { etaMinutes } from './geo.ts';

const GROUP_TTL_MS = 3 * 3600_000;
const MAX_MEMBERS = 10;
const MAX_LINES_PER_MEMBER = 15;

type GroupStatus = 'open' | 'locked' | 'ordered' | 'cancelled';
interface GroupRow {
  id: string; host_id: string; restaurant_id: string; invite_hash: string; status: GroupStatus;
  order_id: string | null; created_at: string; expires_at: string;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const iso = (d: number | Date = new Date()) => new Date(d).toISOString();
const newCode = () => randomBytes(16).toString('base64url');

/** A display name typed by a person: plain text, trimmed, short. Rendered escaped by the client. */
export function cleanName(v: unknown, fallback: string): string {
  const s = String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return s || fallback;
}

export class Groups {
  private db: DB;
  private commerce: Commerce;
  constructor(db: DB, commerce: Commerce) { this.db = db; this.commerce = commerce; }

  // ------------------------------------------------------------ lookups
  private row(groupId: string): GroupRow | undefined {
    const g = this.db.prepare('SELECT * FROM group_orders WHERE id = ?').get(String(groupId)) as GroupRow | undefined;
    if (g && (g.status === 'open' || g.status === 'locked') && Date.parse(g.expires_at) <= Date.now()) {
      this.db.prepare('UPDATE group_orders SET status = ? WHERE id = ?').run('cancelled', g.id);
      g.status = 'cancelled';
    }
    return g;
  }

  private isMember(groupId: string, userId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?').get(groupId, userId);
  }

  /** The group, if this user may see it. Non-members get the same 404 as a missing group. */
  private forMember(groupId: string, user: User): GroupRow {
    const g = this.row(groupId);
    if (!g || !this.isMember(g.id, user.id)) throw new AppError('GROUP_NOT_FOUND', 'No such group order', 404);
    return g;
  }

  private forHost(groupId: string, user: User): GroupRow {
    const g = this.forMember(groupId, user);
    if (g.host_id !== user.id) throw new AppError('NOT_HOST', 'Only the host can do this', 403);
    return g;
  }

  private byInvite(code: string): GroupRow {
    const c = String(code ?? '').trim();
    const g = c ? this.db.prepare('SELECT * FROM group_orders WHERE invite_hash = ?').get(sha256(c)) as GroupRow | undefined : undefined;
    const live = g ? this.row(g.id) : undefined;
    if (!live) throw new AppError('INVITE_INVALID', 'This group link is not valid', 404);
    return live;
  }

  private changed(groupId: string): void {
    this.commerce.events.emit('group', { groupId, memberIds: this.memberIds(groupId) });
  }

  memberIds(groupId: string): string[] {
    return (this.db.prepare('SELECT user_id FROM group_members WHERE group_id = ?').all(groupId) as { user_id: string }[]).map((r) => r.user_id);
  }

  /** The active (open or locked) group this user belongs to, if any. */
  activeFor(user: User): string | null {
    const rows = this.db.prepare(
      `SELECT g.id FROM group_orders g JOIN group_members m ON m.group_id = g.id
       WHERE m.user_id = ? AND g.status IN ('open','locked') ORDER BY g.created_at DESC`,
    ).all(user.id) as { id: string }[];
    for (const r of rows) {
      const st = this.row(r.id)?.status;
      if (st === 'open' || st === 'locked') return r.id;
    }
    return null;
  }

  /** The group to show this user: their most recent one that is still live or was just ordered. */
  recentFor(user: User): string | null {
    const r = this.db.prepare(
      `SELECT g.id FROM group_orders g JOIN group_members m ON m.group_id = g.id
       WHERE m.user_id = ? AND g.status != 'cancelled' AND g.created_at > ? ORDER BY g.created_at DESC LIMIT 1`,
    ).get(user.id, iso(Date.now() - GROUP_TTL_MS)) as { id: string } | undefined;
    if (!r) return null;
    return this.row(r.id)?.status === 'cancelled' ? null : r.id;
  }

  // ------------------------------------------------------------ host actions
  /**
   * Start a group at the restaurant in the host's cart (whose items become the host's lines),
   * or at `restaurant_id` when the cart is empty. Returns the invite code once; only its hash is kept.
   */
  create(host: User, opts: { restaurant_id?: string } = {}) {
    if (this.activeFor(host)) throw new AppError('GROUP_ACTIVE', 'You already have an active group order. Finish or cancel it first.', 409);
    const cart = this.commerce.viewCart(host);
    const restaurantId = cart.restaurant?.id ?? (opts.restaurant_id ? String(opts.restaurant_id).trim().toUpperCase() : '');
    if (!restaurantId) throw new AppError('CART_EMPTY', 'Add a dish from the restaurant you want first, then start the group order.', 409);
    const r = this.commerce.restaurants.get(restaurantId);
    if (!r) throw new AppError('RESTAURANT_NOT_FOUND', `No restaurant ${restaurantId}`, 404);
    if (!r.is_open) throw new AppError('RESTAURANT_CLOSED', `${r.name} is closed and cannot take orders.`, 409);
    if (this.commerce.distanceKm(host, r) > config.deliveryRadiusKm) {
      throw new AppError('OUT_OF_DELIVERY_AREA', `${r.name} does not deliver to your address.`, 422);
    }
    const id = `grp_${randomBytes(9).toString('base64url')}`;
    const code = newCode();
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO group_orders (id,host_id,restaurant_id,invite_hash,status,created_at,expires_at) VALUES (?,?,?,?,?,?,?)')
        .run(id, host.id, r.id, sha256(code), 'open', iso(now), iso(now + GROUP_TTL_MS));
      this.db.prepare('INSERT INTO group_members (group_id,user_id,name,joined_at) VALUES (?,?,?,?)').run(id, host.id, cleanName(host.name, 'Host'), iso(now));
      if (cart.restaurant?.id === r.id) {
        const ins = this.db.prepare('INSERT INTO group_items (group_id,user_id,dish_id,quantity,added_at) VALUES (?,?,?,?,?)');
        for (const i of cart.items) if (!('violations' in i)) ins.run(id, host.id, i.dish_id, i.quantity, iso(now));
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    if (cart.restaurant) this.commerce.clearCart(host); // the host's dishes now live in the group
    return { invite_code: code, group: this.view(id, host) };
  }

  /** Replace the invite link (the old one stops working). */
  newInvite(groupId: string, host: User) {
    const g = this.forHost(groupId, host);
    if (g.status !== 'open' && g.status !== 'locked') throw new AppError('GROUP_CLOSED', 'This group order is finished', 409);
    const code = newCode();
    this.db.prepare('UPDATE group_orders SET invite_hash = ? WHERE id = ?').run(sha256(code), g.id);
    return { invite_code: code };
  }

  setLocked(groupId: string, host: User, locked: boolean) {
    const g = this.forHost(groupId, host);
    if (g.status !== 'open' && g.status !== 'locked') throw new AppError('GROUP_CLOSED', 'This group order is finished', 409);
    this.db.prepare('UPDATE group_orders SET status = ? WHERE id = ?').run(locked ? 'locked' : 'open', g.id);
    this.changed(g.id);
    return this.view(g.id, host);
  }

  cancel(groupId: string, host: User) {
    const g = this.forHost(groupId, host);
    if (g.status === 'ordered') throw new AppError('GROUP_CLOSED', 'This group order was already placed', 409);
    this.db.prepare('UPDATE group_orders SET status = ? WHERE id = ?').run('cancelled', g.id);
    this.changed(g.id);
    return this.view(g.id, host);
  }

  // ------------------------------------------------------------ joining
  /** What the join screen shows before joining. Deliberately minimal. */
  invitePreview(code: string) {
    const g = this.byInvite(code);
    const r = this.commerce.restaurants.get(g.restaurant_id)!;
    const host = getUser(this.db, g.host_id)!;
    return {
      restaurant: { name: r.name, cuisine: r.cuisine, city: r.city },
      host_name: cleanName(host.name, 'Your friend').split(' ')[0],
      status: g.status,
      member_count: this.memberIds(g.id).length,
      joinable: g.status === 'open',
    };
  }

  join(code: string, user: User, name?: unknown) {
    const g = this.byInvite(code);
    if (this.isMember(g.id, user.id)) return this.view(g.id, user);
    if (g.status !== 'open') throw new AppError('GROUP_LOCKED', 'The host has stopped taking items for this group order', 409);
    if (this.memberIds(g.id).length >= MAX_MEMBERS) throw new AppError('GROUP_FULL', `A group order can have at most ${MAX_MEMBERS} people`, 409);
    this.db.prepare('INSERT INTO group_members (group_id,user_id,name,joined_at) VALUES (?,?,?,?)')
      .run(g.id, user.id, cleanName(name ?? user.name, 'Friend'), iso());
    this.changed(g.id);
    return this.view(g.id, user);
  }

  /** Where a guest who joins without an account is "located": the host's address, since the order goes there. */
  hostOfInvite(code: string): User {
    return getUser(this.db, this.byInvite(code).host_id)!;
  }

  // ------------------------------------------------------------ items
  setItem(groupId: string, user: User, dishId: string, quantity: unknown, forUserId?: string) {
    const g = this.forMember(groupId, user);
    if (g.status !== 'open') throw new AppError('GROUP_LOCKED', g.status === 'locked' ? 'The host has locked the group for checkout' : 'This group order is finished', 409);
    // The host may remove (not add) other people's lines; everyone else edits only their own.
    const ownerId = forUserId && forUserId !== user.id ? forUserId : user.id;
    if (ownerId !== user.id && (g.host_id !== user.id || Number(quantity) !== 0)) throw new AppError('NOT_HOST', 'You can only change your own items', 403);
    const qty = Math.floor(Number(quantity));
    if (!Number.isFinite(qty) || qty < 0 || qty > config.maxQtyPerLine) {
      throw new AppError('INVALID_QUANTITY', `quantity must be between 0 and ${config.maxQtyPerLine}`);
    }
    const dish = this.commerce.getDishOrThrow(dishId);
    if (qty === 0) {
      this.db.prepare('DELETE FROM group_items WHERE group_id = ? AND user_id = ? AND dish_id = ?').run(g.id, ownerId, dish.id);
      this.changed(g.id);
      return this.view(g.id, user);
    }
    if (dish.restaurant_id !== g.restaurant_id) {
      throw new AppError('DIFFERENT_RESTAURANT', 'A group order is from one restaurant only', 409);
    }
    const r = this.commerce.restaurants.get(g.restaurant_id)!;
    if (!r.is_open) throw new AppError('RESTAURANT_CLOSED', `${r.name} is closed and cannot take orders.`, 409);
    const v = this.commerce.violations(user, dish);
    if (v.length) {
      const code = v.some((x) => x.startsWith('allergen')) ? 'ALLERGEN_CONFLICT' : 'DIET_CONFLICT';
      throw new AppError(code, `${dish.name} cannot be added for you: ${v.join('; ')}.`, 422, { dish_id: dish.id, violations: v });
    }
    const lines = (this.db.prepare('SELECT COUNT(*) AS n FROM group_items WHERE group_id = ? AND user_id = ? AND dish_id != ?')
      .get(g.id, user.id, dish.id) as { n: number }).n;
    if (lines >= MAX_LINES_PER_MEMBER) throw new AppError('TOO_MANY_ITEMS', `At most ${MAX_LINES_PER_MEMBER} different dishes per person`, 409);
    this.db.prepare(
      `INSERT INTO group_items (group_id,user_id,dish_id,quantity,added_at) VALUES (?,?,?,?,?)
       ON CONFLICT(group_id,user_id,dish_id) DO UPDATE SET quantity = excluded.quantity`,
    ).run(g.id, user.id, dish.id, qty, iso());
    this.changed(g.id);
    return this.view(g.id, user);
  }

  // ------------------------------------------------------------ views
  /** Every line with its owner, checked against the owner's *current* profile. */
  private lines(g: GroupRow) {
    const rows = this.db.prepare(
      `SELECT i.user_id, i.dish_id, i.quantity, m.name FROM group_items i
       JOIN group_members m ON m.group_id = i.group_id AND m.user_id = i.user_id
       WHERE i.group_id = ? ORDER BY m.joined_at, i.added_at, i.dish_id`,
    ).all(g.id) as { user_id: string; dish_id: string; quantity: number; name: string }[];
    const owners = new Map<string, User | null>();
    return rows.map((x) => {
      if (!owners.has(x.user_id)) owners.set(x.user_id, getUser(this.db, x.user_id));
      const owner = owners.get(x.user_id)!;
      const d = this.commerce.dishes.get(x.dish_id)!;
      const violations = owner ? this.commerce.violations(owner, d) : ['owner no longer exists'];
      return {
        user_id: x.user_id, for: x.name, dish_id: d.id, name: d.name, quantity: x.quantity,
        unit_price: d.price, line_total: d.price * x.quantity, veg_type: d.veg_type, spice_level: d.spice_level,
        allergens: d.allergens, prep_minutes: d.prep_minutes, violations,
        owner_profile: owner ? { diet: owner.diet, allergens: [...owner.allergens].sort() } : null,
      };
    });
  }

  view(groupId: string, viewer: User) {
    const g = this.forMember(groupId, viewer);
    const r = this.commerce.restaurants.get(g.restaurant_id)!;
    const host = getUser(this.db, g.host_id)!;
    const members = this.db.prepare('SELECT user_id, name FROM group_members WHERE group_id = ? ORDER BY joined_at').all(g.id) as { user_id: string; name: string }[];
    const lines = this.lines(g);
    const total = lines.reduce((s, l) => s + l.line_total, 0);
    const km = this.commerce.distanceKm(host, r);
    let order: OrderView | null = null;
    if (g.order_id) { try { order = this.commerce.getOrder(host, g.order_id); } catch { order = null; } }
    // The viewer's menu: only dishes safe for the viewer.
    const menu = (this.commerce.dishesByRestaurant.get(r.id) ?? [])
      .filter((d) => this.commerce.violations(viewer, d).length === 0)
      .map((d) => ({ id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens, rating: d.rating }));
    return {
      group_id: g.id,
      status: g.status,
      is_host: g.host_id === viewer.id,
      you: viewer.id,
      host_name: cleanName(host.name, 'Host'),
      restaurant: { ...this.commerce.publicRestaurant(r, host), eta_minutes: lines.length ? etaMinutes(Math.max(...lines.map((l) => l.prep_minutes)), km) : null },
      expires_at: g.expires_at,
      members: members.map((m, ref) => ({
        ref, name: m.name, is_you: m.user_id === viewer.id, is_host: m.user_id === g.host_id,
        items: lines.filter((l) => l.user_id === m.user_id).length,
        subtotal: lines.filter((l) => l.user_id === m.user_id).reduce((s, l) => s + l.line_total, 0),
      })),
      // Other people's allergens and diet stay private; each line says only whether it is safe for its owner.
      items: lines.map(({ user_id, owner_profile, violations, ...l }) => ({
        ...l, mine: user_id === viewer.id, member: members.findIndex((m) => m.user_id === user_id),
        ...(g.host_id === viewer.id ? { owner_id: user_id } : {}),
        ...(violations.length ? { unsafe_for_owner: true } : {}),
      })),
      total,
      menu,
      order: order ? { order_id: order.order_id, status: order.status, total: order.total, estimated_delivery_at: order.estimated_delivery_at } : null,
    };
  }

  // ------------------------------------------------------------ checkout (host)
  private fingerprint(g: GroupRow, host: User, lines: ReturnType<Groups['lines']>, total: number, address: string): string {
    return sha256(JSON.stringify({
      kind: 'group', g: g.id, u: host.id, r: g.restaurant_id,
      i: lines.map((l) => [l.user_id, l.dish_id, l.quantity, l.owner_profile]),
      t: total, a: address, b: host.budget,
    }));
  }

  private checkoutState(groupId: string, host: User) {
    const g = this.forHost(groupId, host);
    if (g.status === 'ordered' || g.status === 'cancelled') {
      throw new AppError('GROUP_CLOSED', g.status === 'ordered' ? 'This group order was already placed' : 'This group order was cancelled', 409);
    }
    if (g.status !== 'locked') throw new AppError('GROUP_NOT_LOCKED', 'Lock the group first so nobody changes it while you review.', 409);
    const lines = this.lines(g);
    if (!lines.length) throw new AppError('CART_EMPTY', 'Nobody has added anything yet', 409);
    const bad = lines.filter((l) => l.violations.length);
    if (bad.length) {
      throw new AppError('CART_HAS_UNSAFE_ITEMS', `Some items no longer fit the person they are for (${bad.map((b) => `${b.name} for ${b.for}`).join(', ')}). Unlock and remove them first.`, 422);
    }
    const r = this.commerce.restaurants.get(g.restaurant_id)!;
    if (!r.is_open) throw new AppError('RESTAURANT_CLOSED', `${r.name} is closed and cannot take orders.`, 409);
    const total = lines.reduce((s, l) => s + l.line_total, 0);
    const km = this.commerce.distanceKm(host, r);
    const eta = etaMinutes(Math.max(...lines.map((l) => l.prep_minutes)), km);
    return { g, r, lines, total, eta };
  }

  preview(groupId: string, host: User, opts: { delivery_address?: unknown } = {}) {
    const address = deliveryAddressFor(host, opts.delivery_address);
    const { g, r, lines, total, eta } = this.checkoutState(groupId, host);
    const c = this.commerce.issueConfirmation(host, this.fingerprint(g, host, lines, total, address), total, host.budget, address);
    const people = new Map<string, number>();
    for (const l of lines) people.set(l.for, (people.get(l.for) ?? 0) + l.line_total);
    return {
      confirmation_id: c.id, expires_at: c.expires, expires_in_seconds: config.confirmationTtlSec,
      restaurant: { id: r.id, name: r.name },
      items: lines.map((l) => ({ for: l.for, dish_id: l.dish_id, name: l.name, quantity: l.quantity, unit_price: l.unit_price, line_total: l.line_total })),
      per_person: [...people.entries()].map(([name, subtotal]) => ({ name, subtotal })),
      total, eta_minutes: eta, delivery_address: address, delivery_address_is_saved: address === host.address,
      high_value: c.high, over_budget: c.over, budget: host.budget, required_acknowledgements: c.required,
    };
  }

  place(groupId: string, host: User, input: ConfirmInput) {
    const { g, lines, total, eta } = this.checkoutState(groupId, host); // host-only, locked, all lines safe
    const c = this.commerce.loadConfirmation(host, input);
    const address = c.address ?? host.address;
    if (this.fingerprint(g, host, lines, total, address) !== c.cart_hash) {
      throw new AppError('CART_CHANGED', 'The group order changed after the preview. Review it again.', 409);
    }
    this.commerce.checkAcknowledgements(c, input);
    const items: OrderItem[] = lines.map((l) => ({ dish_id: l.dish_id, name: l.name, quantity: l.quantity, unit_price: l.unit_price, line_total: l.line_total, for: l.for, yours: l.user_id === host.id }));
    const order = this.commerce.commitOrder(host, c, {
      restaurantId: g.restaurant_id, items, total, etaMinutes: eta, maxPrep: Math.max(...lines.map((l) => l.prep_minutes)), address,
      afterInsert: (orderId) => {
        const res = this.db.prepare(`UPDATE group_orders SET status = 'ordered', order_id = ? WHERE id = ? AND status = 'locked'`).run(orderId, g.id);
        if (Number(res.changes) !== 1) throw new AppError('GROUP_CLOSED', 'This group order is no longer open for checkout', 409);
      },
    });
    this.changed(g.id);
    return order;
  }

  /** Group ids whose order is this order (so members can be told about status changes). */
  groupOfOrder(orderId: string): string | null {
    const r = this.db.prepare('SELECT id FROM group_orders WHERE order_id = ?').get(orderId) as { id: string } | undefined;
    return r?.id ?? null;
  }
}
