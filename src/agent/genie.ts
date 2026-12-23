// Genie orchestrator. Planners (deterministic or LLM) decide what to search and what to put
// in the cart. Two decisions are never left to a planner and are enforced here in code:
//   1. An order is placed only when a preview is pending AND the user's latest message is a yes
//      and nothing but a yes ("ok, how long will it take?" is not one). The planner cannot even
//      see the place_order tool.
//   2. Orders above ₹2,000 (or above the user's budget) need a second "yes".
//   3. Allergies mentioned in chat ("my friend can't have gluten") are forwarded on every
//      search, and dishes already in the cart that conflict with them are removed.
//   4. "deliver to ..." sets this conversation's delivery address; every preview carries it,
//      and the confirmation id is bound to it.
// Whenever the cart changes in a turn, Genie shows a fresh preview and waits.

import { createHash } from 'node:crypto';
import type { User } from '../auth.ts';
import type { Commerce } from '../commerce.ts';
import { config } from '../config.ts';
import { TwiggyMcpClient, type ToolOutcome } from './mcpClient.ts';
import { extractAddress, isAffirmative, isNegative } from './nlu.ts';
import { cleanAddress, dishViolations, type Diet } from '../safety.ts';
import { weatherFor, weatherSuggestion } from '../weather.ts';
import { RulesPlanner } from './rules.ts';
import { LlmPlanner } from './llm.ts';
import type { GenieEvent, SessionState, TurnContext, TurnMetrics } from './types.ts';

export type { GenieEvent } from './types.ts';

const rupee = (n: number) => `₹${n.toLocaleString('en-IN')}`;
const CART_TOOLS = new Set(['add_to_cart', 'update_cart_item', 'clear_cart']);
const SESSION_IDLE_MS = 6 * 3600_000;

function summarize(name: string, o: ToolOutcome): string {
  if (!o.ok) return `${o.error.code}: ${o.error.message}`;
  const d = o.data;
  switch (name) {
    case 'search_restaurants': return `${d.results.length} of ${d.total_matches} restaurants${d.results[0] ? `, top: ${d.results[0].name}` : ''}`;
    case 'get_menu': return `${d.dishes.length} safe dishes at ${d.restaurant.name}${d.hidden_unsafe_count ? ` (${d.hidden_unsafe_count} hidden for your profile)` : ''}`;
    case 'add_to_cart': case 'update_cart_item': case 'clear_cart': case 'view_cart':
      return d.items.length ? `${d.item_count} item(s), total ${rupee(d.total)}` : 'cart is empty';
    case 'preview_order': return `confirmation ${d.confirmation_id.slice(0, 10)}…, total ${rupee(d.total)}, ETA ${d.eta_minutes} min`;
    case 'place_order': return `order ${d.order_id} ${d.status}`;
    case 'track_order': case 'cancel_order': return `order ${d.order_id}: ${d.status}`;
    case 'order_history': return d.usual ? `usual: ${d.usual.restaurant_name}` : 'no past orders';
    default: return 'ok';
  }
}

const DIET_LABEL: Record<string, string> = { veg: 'vegetarian', jain: 'Jain', eggetarian: 'eggetarian', nonveg: 'non-veg' };

/** The diet every item is checked against this conversation (Jain if asked for in chat). */
function chatDiet(user: User, s: SessionState): Diet {
  return s.sessionJain ? 'jain' : user.diet;
}

export function formatPreview(p: any, s?: SessionState, user?: User): string {
  const lines = p.items.map((i: any) => `• ${i.quantity} × ${i.name}: ${rupee(i.line_total)}`).join('\n');
  const warn: string[] = [];
  if (p.high_value) warn.push(`This order is above ${rupee(config.highValueThreshold)}, so I'll ask you to confirm twice.`);
  if (p.over_budget) warn.push(`Heads-up: that's above your ${rupee(p.budget)} budget.`);
  const allergens = [...new Set([...(p.checked_for?.allergens ?? []), ...(s?.sessionAllergens ?? [])])].map((a: string) => a.replace(/_/g, ' '));
  const diet = user && s ? chatDiet(user, s) : p.checked_for?.diet;
  return `\n\n🛒 **Order preview: ${p.restaurant.name}**\n${lines}\n**Total ${rupee(p.total)}** · about ${p.eta_minutes} min`
    + `\n📍 Deliver to: **${p.delivery_address}**${p.delivery_address_is_saved === false ? ' (this order only)' : ''}`
    + (diet ? `\n🛡️ Checked for: ${DIET_LABEL[diet] ?? diet}${allergens.length ? ` · no ${allergens.join(', ')}` : ''}` : '')
    + (warn.length ? `\n⚠️ ${warn.join(' ')}` : '')
    + `\n\nReply **yes** to place this order, or tell me what to change. Sending it somewhere else? Say "deliver to …". Ordering for someone with other allergies? Tell me what they can't have.`;
}

export class Genie {
  commerce: Commerce;
  private sessions = new Map<string, SessionState>();
  private clients = new Map<string, TwiggyMcpClient>();
  private rules = new RulesPlanner();
  private llm = new LlmPlanner();

  constructor(commerce: Commerce) {
    this.commerce = commerce;
  }

  private key(userId: string, sessionId: string) { return `${userId}:${sessionId}`; }

  private state(userId: string, sessionId: string): SessionState {
    const k = this.key(userId, sessionId);
    let s = this.sessions.get(k);
    if (!s && this.sessions.size >= 5000) this.pruneSessions();
    if (!s || Date.now() - s.updatedAt > SESSION_IDLE_MS) {
      s = { history: [], pending: null, sessionAllergens: [], sessionJain: false, suggestions: [], lastAddedDishId: null, lastSearch: null, restaurants: [], deliveryAddress: null, updatedAt: Date.now() };
      this.sessions.set(k, s);
    }
    s.updatedAt = Date.now();
    return s;
  }

  /** Drops idle sessions, then the oldest ones, so memory stays bounded however many users chat. */
  private pruneSessions() {
    const now = Date.now();
    for (const [k, s] of this.sessions) if (now - s.updatedAt > SESSION_IDLE_MS) this.sessions.delete(k);
    const extra = this.sessions.size - 4000;
    if (extra > 0) [...this.sessions.entries()].sort((x, y) => x[1].updatedAt - y[1].updatedAt).slice(0, extra).forEach(([k]) => this.sessions.delete(k));
  }

  reset(userId: string, sessionId: string) { this.sessions.delete(this.key(userId, sessionId)); }

  private client(token: string): TwiggyMcpClient {
    const k = createHash('sha256').update(token).digest('hex');
    let c = this.clients.get(k);
    if (!c) {
      if (this.clients.size > 500) { const first = this.clients.keys().next().value!; void this.clients.get(first)?.close(); this.clients.delete(first); }
      c = new TwiggyMcpClient(token);
      this.clients.set(k, c);
    }
    return c;
  }

  /** The best-rated dish (by base name) served in the user's city, safe for them, from the first cuisine that has one. */
  private popularSafeDish(user: User, cuisines: string[]): string | null {
    for (const cuisine of cuisines) {
      const score = new Map<string, number>();
      for (const d of this.commerce.dishes.values()) {
        const r = this.commerce.restaurants.get(d.restaurant_id)!;
        if (r.city !== user.city || r.cuisine !== cuisine || !r.is_open || this.commerce.violations(user, d).length) continue;
        const base = d.name.split(' (')[0]!;
        score.set(base, (score.get(base) ?? 0) + d.rating);
      }
      const best = [...score.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0];
      if (best) return best[0];
    }
    return null;
  }

  /** Greeting with preference memory (G2) and a time-of-day suggestion (bonus). */
  greeting(user: User) {
    const hist = this.commerce.orderHistory(user);
    const hour = Number(new Date().toLocaleString('en-IN', { hour: 'numeric', hour12: false, timeZone: 'Asia/Kolkata' }));
    const slot = hour < 11 ? 'breakfast' : hour < 16 ? 'lunch' : hour < 19 ? 'snack' : hour < 23 ? 'dinner' : 'late-night';
    // Dish suggestions come from what is actually served in the user's city and safe for them,
    // so a vegetarian is never offered chicken and nobody is offered a dish their city lacks.
    const dish = (cuisines: string[], fallback: string) => this.popularSafeDish(user, cuisines) ?? fallback;
    const ideas: Record<string, string[]> = {
      breakfast: ['A South Indian breakfast under ₹200', `${dish(['South Indian'], 'Something light')}, quick`],
      lunch: ['A light lunch under ₹300', `${dish(['Biryani', 'North Indian', 'South Indian'], 'A filling lunch')} for two`],
      snack: ['Street food snack under ₹150', 'Something spicy in 30 minutes'],
      dinner: ['A North Indian dinner under ₹400', `${dish(['Biryani', 'North Indian', 'Chinese'], 'Something hearty')} for two`],
      'late-night': ['A dessert under ₹150', 'Something quick and cheap'],
    };
    const u = hist.usual;
    const wx = weatherSuggestion(user.city);
    const suggestions = [...(u?.dishes.length ? ['My usual'] : []), ...(wx ? [wx.chip] : []), ...ideas[slot]!].slice(0, 4);
    const base = u?.dishes.length
      ? `Welcome back, ${user.name.split(' ')[0]}! Your usual from **${u.restaurant_name}** (${u.dishes[0]!.name})? Or tell me what you're craving.`
      : `Hi ${user.name.split(' ')[0]}! I'm Genie. Tell me what you'd like, e.g. "something spicy under ₹300 in 30 minutes". I'll stick to your ${user.diet} diet${user.allergens.length ? ` and avoid ${user.allergens.join(', ')}` : ''}.`;
    const text = wx ? `${base}\n\n${wx.line}` : base;
    const w = weatherFor(user.city);
    return { text, suggestions, slot, weather: w ? { city: w.city, temp_c: w.tempC, kind: w.kind, is_day: w.isDay } : null };
  }

  async handle(opts: { user: User; token: string; sessionId: string; message: string; emit: (e: GenieEvent) => void }): Promise<TurnMetrics> {
    const { user, token, sessionId, emit } = opts;
    let message = opts.message.trim();
    const started = Date.now();
    const state = this.state(user.id, sessionId);
    const mcp = this.client(token);
    const metrics: TurnMetrics = {
      planner: config.planner, tool_calls: 0, latency_ms: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0,
      asked_clarifying_question: false, awaiting_confirmation: false, order_placed: null,
    };
    let cartChanged = false;
    let previewedThisTurn: any = null;
    let lastCart: any = null; // the newest cart a tool returned this turn
    let tc = 0;

    const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> => {
      const id = `t${++tc}`;
      const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
      // Code guardrail: allergens the user mentioned in chat are always forwarded to the server.
      if (['search_restaurants', 'get_menu', 'add_to_cart'].includes(name) && state.sessionAllergens.length) {
        const ex = new Set([...(Array.isArray(clean.exclude_allergens) ? clean.exclude_allergens as string[] : []), ...state.sessionAllergens]);
        clean.exclude_allergens = [...ex];
      }
      // Code: the delivery address comes only from the user's own words ("deliver to ..."),
      // never from a planner, so injected restaurant text can't redirect an order.
      if (name === 'preview_order') {
        delete clean.delivery_address;
        if (state.deliveryAddress) clean.delivery_address = state.deliveryAddress;
      }
      emit({ type: 'tool_call', id, name, args: clean });
      metrics.tool_calls++;
      let outcome: ToolOutcome;
      try {
        outcome = await mcp.call(name, clean);
      } catch (e) {
        outcome = { ok: false, error: { code: 'TRANSPORT', message: (e as Error).message } };
      }
      emit({ type: 'tool_result', id, name, ok: outcome.ok, summary: summarize(name, outcome) });
      // A cart change makes any earlier preview from this turn stale.
      if (outcome.ok && CART_TOOLS.has(name)) { cartChanged = true; previewedThisTurn = null; emit({ type: 'cart', cart: outcome.data }); }
      if (outcome.ok && name === 'preview_order') previewedThisTurn = outcome.data;
      if (outcome.ok && (CART_TOOLS.has(name) || name === 'view_cart')) lastCart = outcome.data;
      return outcome;
    };
    const say = (text: string) => {
      emit({ type: 'text', delta: text });
    };
    // The web app draws the preview as a card; it also needs the allergies added in this chat.
    const emitPreview = (p: any) => emit({ type: 'preview', preview: { ...p, session_allergens: [...state.sessionAllergens], session_jain: state.sessionJain } });
    const finish = () => {
      // Alternatives offered this turn, with enough detail for the web app to draw dish cards.
      if (state.suggestions.length) {
        const ord = ['the first one', 'the second one', 'the third one'];
        emit({
          type: 'options',
          options: state.suggestions.map((s, i) => {
            const d = this.commerce.dishes.get(s.dish_id);
            return { ...s, reply: ord[i] ?? s.name, veg_type: d?.veg_type, spice_level: d?.spice_level, rating: d?.rating, allergens: d?.allergens ?? [] };
          }),
        });
      }
      metrics.latency_ms = Date.now() - started;
      metrics.cost_usd = Number(((metrics.tokens_in * config.llm.priceInPerM + metrics.tokens_out * config.llm.priceOutPerM) / 1e6).toFixed(6));
      metrics.awaiting_confirmation = !!state.pending;
      if (metrics.asked_clarifying_question) emit({ type: 'clarify' });
      emit({ type: 'done', metrics });
      return metrics;
    };

    if (!message) { say('Tell me what you would like to eat.'); return finish(); }

    // ---- 1. Confirmation gate (code, not prompt) --------------------------------
    const waiting = state.pending;
    if (state.pending) {
      const pending = state.pending;
      if (isAffirmative(message)) {
        const p = pending.preview;
        const needsSecond = p.high_value || p.over_budget;
        if (needsSecond && pending.stage === 'first') {
          pending.stage = 'second';
          const why = [p.high_value ? `above ${rupee(config.highValueThreshold)}` : '', p.over_budget ? `above your ${rupee(p.budget)} budget` : ''].filter(Boolean).join(' and ');
          say(`Just to double-check: this order is **${rupee(p.total)}**, which is ${why}. Reply **yes** again to place it, or tell me what to change.`);
          return finish();
        }
        const res = await call('place_order', {
          confirmation_id: p.confirmation_id,
          confirm_high_value: p.high_value && pending.stage === 'second' ? true : undefined,
          confirm_over_budget: p.over_budget && pending.stage === 'second' ? true : undefined,
        });
        state.pending = null;
        if (res.ok) {
          metrics.order_placed = res.data.order_id;
          emit({ type: 'order', order: res.data });
          emit({ type: 'cart', cart: { restaurant: null, items: [], item_count: 0, subtotal: 0, delivery_fee: 0, total: 0, eta_minutes: null, warnings: [] } });
          say(`✅ Order placed! **${res.data.restaurant.name}** is on it: ${rupee(res.data.total)}, arriving in about ${res.data.eta_minutes} min. I'll post live updates here. Say "track my order" anytime, or "cancel my order" before it's being prepared.`);
          return finish();
        }
        if (['CONFIRMATION_EXPIRED', 'CART_CHANGED', 'CONFIRMATION_USED'].includes(res.error.code)) {
          const again = await call('preview_order');
          if (again.ok) {
            state.pending = { preview: again.data, stage: 'first' };
            emitPreview(again.data);
            say(`That preview ${res.error.code === 'CONFIRMATION_EXPIRED' ? 'expired' : 'is out of date'}, so here is a fresh one.${formatPreview(again.data, state, user)}`);
            return finish();
          }
        }
        say(`I couldn't place the order: ${res.error.message}`);
        return finish();
      }
      // Anything that is not a "yes" voids the pending confirmation.
      state.pending = null;
      if (isNegative(message)) {
        // "cancel my order" here means the one on screen, never an earlier order that is already on its way.
        const earlier = /\bcancel\b.*\border\b/i.test(message) ? this.commerce.listOrders(user, 1).find((o) => o.can_cancel) : undefined;
        say(`Okay, I haven't placed anything. Your cart is still there; tell me what to change, or say "clear my cart".${earlier ? ` If you meant your earlier order from ${earlier.restaurant.name}, say "cancel my last order".` : ''}`);
        return finish();
      }
    }

    // ---- 2a. "deliver to ..." (code, both planners) ------------------------------
    let addressChanged = false;
    const addr = extractAddress(message);
    if (addr) {
      if (addr.address === 'saved') {
        state.deliveryAddress = null;
      } else {
        const a = cleanAddress(addr.address);
        if (!a) { say('That address looks too short or too long. Please send it on one line, for example "deliver to 12 MG Road, Indiranagar".'); return finish(); }
        state.deliveryAddress = a;
      }
      addressChanged = true;
      message = addr.rest;
      if (!message) {
        const where = state.deliveryAddress ?? `your saved address (${user.address})`;
        const cart = await call('view_cart');
        if (cart.ok && cart.data.items.length) {
          const pr = await call('preview_order');
          if (pr.ok) {
            state.pending = { preview: pr.data, stage: 'first' };
            emitPreview(pr.data);
            say(`📍 Got it: this order goes to **${where}**. Your saved address stays the same.${formatPreview(pr.data, state, user)}`);
          } else say(`I couldn't update the preview: ${pr.error.message}`);
        } else {
          say(`📍 Got it: I'll deliver this order to **${where}**. What would you like to eat?`);
        }
        return finish();
      }
    }

    // ---- 2. Planner turn (no place_order available) -----------------------------
    const allergensBefore = state.sessionAllergens.length + (state.sessionJain ? 1 : 0);
    let onlyAnswered = false;
    const ctx: TurnContext = {
      user, message, state, commerce: this.commerce, call, say,
      clarify: () => { metrics.asked_clarifying_question = true; },
      informational: () => { onlyAnswered = true; },
      usage: (i, o) => { metrics.tokens_in += i; metrics.tokens_out += o; },
    };
    if (config.planner === 'llm') {
      try {
        await this.llm.run(ctx, await mcp.listTools());
      } catch (e) {
        console.error('[genie] LLM failed, falling back to rules', e);
        say('\n');
        await this.rules.run(ctx);
      }
    } else {
      await this.rules.run(ctx);
    }

    // A question was answered and nothing changed: the preview that was waiting still stands.
    // It needs its full confirmation again, including both yeses for a large order.
    if (onlyAnswered && waiting && !cartChanged && !addressChanged) {
      state.pending = { preview: waiting.preview, stage: 'first' };
      say(`\n\nYour order from ${waiting.preview.restaurant.name} is still waiting. Reply **yes** to place it, or tell me what to change.`);
      return finish();
    }

    // ---- 3a. New allergies from chat: re-check what is already in the cart -------
    const allergensAdded = state.sessionAllergens.length + (state.sessionJain ? 1 : 0) > allergensBefore;
    let needPreview = false;
    if (allergensAdded || ((cartChanged || previewedThisTurn) && (state.sessionAllergens.length || state.sessionJain))) {
      const cart = lastCart ? { ok: true as const, data: lastCart } : await call('view_cart');
      if (cart.ok && cart.data.items.length) {
        const all = [...new Set([...user.allergens, ...state.sessionAllergens])];
        const removed: string[] = [];
        for (const line of cart.data.items as any[]) {
          const dish = this.commerce.dishes.get(line.dish_id);
          const v = dish ? dishViolations(dish, chatDiet(user, state), all) : [];
          if (v.length) {
            const r = await call('update_cart_item', { dish_id: line.dish_id, quantity: 0 });
            if (r.ok) removed.push(`**${line.name}** (${v[0]!.replace(/^(allergen|diet): /, '')})`);
          }
        }
        if (removed.length) say(`\n\n⚠️ I removed ${removed.join(', ')} from the cart because of the allergies you mentioned.`);
        else if (allergensAdded && !cartChanged) say(`\n\n🛡️ Everything in your cart is still safe.`);
        if (allergensAdded) needPreview = true; // show a fresh preview that lists the new allergies
      }
    }

    // ---- 3. Always end a cart-changing turn with a fresh preview ----------------
    // Never leave a preview waiting for "yes" while alternatives are on offer: a "yes" there
    // must pick the alternative, not place the old cart.
    if (state.suggestions.length || (metrics.asked_clarifying_question && !cartChanged)) {
      if (addressChanged) say(`\n\n📍 Noted: this order goes to **${state.deliveryAddress ?? `your saved address (${user.address})`}**.`);
      return finish();
    }
    if (cartChanged || previewedThisTurn || addressChanged || needPreview) {
      let preview = previewedThisTurn;
      if (!preview) {
        const cart = await call('view_cart');
        if (cart.ok && cart.data.items.length) {
          const pr = await call('preview_order');
          if (pr.ok) preview = pr.data;
          else say(`\n\n${pr.error.message}`);
        }
      }
      if (preview) {
        state.pending = { preview, stage: 'first' };
        emitPreview(preview);
        if (config.planner === 'rules' || !/\byes\b/i.test(lastAssistantText(state))) say(formatPreview(preview, state, user));
      }
    }
    return finish();
  }
}

function lastAssistantText(s: SessionState): string {
  for (let i = s.history.length - 1; i >= 0; i--) {
    const m = s.history[i];
    if (m.role === 'assistant' && typeof m.content === 'string' && m.content) return m.content;
    if (m.role === 'user') break;
  }
  return '';
}
