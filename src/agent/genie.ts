// Genie orchestrator. A planner (rules, rules plus a model, or a model) decides what to search and
// what to put in the cart. These are never left to a planner and are enforced here in code:
//   1. An order is placed only when a preview is pending AND the user's latest message is a yes
//      and nothing but a yes ("ok, how long will it take?" is not one). The planner cannot even
//      see the place_order tool.
//   2. Orders above ₹2,000 (or above the user's budget) need a second "yes".
//   3. Allergies mentioned in chat ("allergic to peanuts and milk", "can't have gluten") are said back,
//      forwarded on every search, and dishes already in the cart that conflict with them are removed.
//      One the menus don't track ("sesame") is named as such; one nobody named is asked about.
//   4. "deliver to ..." sets this conversation's delivery address; every preview carries it, and the
//      confirmation id is bound to it. "Send it to my mom" gets no preview until there is an address.
//   5. Ordering from a restaurant whose description tried to instruct AI assistants: the user is
//      told, once, that the text was removed. No planner has to remember to mention it.
// Whenever the cart changes in a turn, Genie shows a fresh preview and waits.

import { createHash } from 'node:crypto';
import type { User } from '../auth.ts';
import type { Commerce, Dish } from '../commerce.ts';
import { config } from '../config.ts';
import { TwiggyMcpClient, type ToolOutcome } from './mcpClient.ts';
import { cannotHave, namedAllergens, type CannotHave } from './allergies.ts';
import { extractAddress, extractTime, looksLikeAddress } from './delivery.ts';
import { isAffirmative, isNegative, isUndecided, parse, readable } from './nlu.ts';
import { cleanAddress, dishViolations, isTagged, sanitizeUntrustedText, type Diet } from '../safety.ts';
import { fromHindi } from '../hindi.ts';
import { weatherFor, weatherSuggestion } from '../weather.ts';
import { RulesPlanner } from './rules.ts';
import { allergenName, allergenReason, dishNames, dishVocabulary, listed, placeNames } from './words.ts';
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

/** Everything to leave out: the profile's allergens and the ones said in this chat. Split by whether the menus track them. */
function allergensOf(p: any, s?: SessionState): { checked: string[]; unlisted: string[] } {
  const all = [...new Set<string>([...(p.checked_for?.allergens ?? []), ...(p.checked_for?.unverified_allergens ?? []), ...(s?.sessionAllergens ?? [])])];
  return { checked: all.filter(isTagged), unlisted: all.filter((a) => !isTagged(a)) };
}

export function formatPreview(p: any, s?: SessionState, user?: User): string {
  const lines = p.items.map((i: any) => `• ${i.quantity} × ${i.name}: ${rupee(i.line_total)}`).join('\n');
  const warn: string[] = [];
  if (p.high_value) warn.push(`This order is above ${rupee(config.highValueThreshold)}, so I'll ask you to confirm twice.`);
  if (p.over_budget) warn.push(`Heads-up: that's above your ${rupee(p.budget)} budget.`);
  const { checked, unlisted } = allergensOf(p, s);
  if (unlisted.length) warn.push(`The menus don't say which dishes contain ${listed(unlisted, 'or')}, so please ask the restaurant before you say yes.`);
  const allergens = checked.map((a) => a.replace(/_/g, ' '));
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
      s = { history: [], pending: null, sessionAllergens: [], sessionJain: false, suggestions: [], lastAddedDishId: null, lastSearch: null, restaurants: [], avoid: [], asked: null, before: null, needsAllergy: null, needsAddress: null, flaggedTold: [], deliveryAddress: null, updatedAt: Date.now() };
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

  /** For /health: which model may be asked, and whether the provider is refusing right now. */
  get model(): { name: string; paused: boolean } | null {
    return config.planner === 'rules' ? null : { name: config.llm.model, paused: this.llm.paused };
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

  /** Is there something safe for this user, from an open restaurant of this cuisine in their city, at this price? */
  private serves(user: User, cuisine: string | null, maxPrice: number): boolean {
    for (const d of this.commerce.dishes.values()) {
      const r = this.commerce.restaurants.get(d.restaurant_id)!;
      if (d.price <= maxPrice && r.city === user.city && r.is_open && (cuisine ? r.cuisine === cuisine : r.cuisine !== 'Desserts') && !this.commerce.violations(user, d).length) return true;
    }
    return false;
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

  /**
   * The opening message: preference memory ("your usual"), the weather, and starters for the time of
   * day. Starters name only dishes that are served in the user's city and safe for them, so a
   * vegetarian is never offered chicken and nobody is offered a dish their city lacks.
   */
  greeting(user: User, hour = Number(new Date().toLocaleString('en-IN', { hour: 'numeric', hour12: false, timeZone: 'Asia/Kolkata' }))) {
    const slot = hour < 11 ? 'breakfast' : hour < 16 ? 'lunch' : hour < 19 ? 'snack' : hour < 23 ? 'dinner' : 'late-night';
    type Starter = { say: string; note: string; icon: string };
    // The first idea this city can really serve this person; the last one always works.
    const now = (note: string, ideas: [string | null, number, string][]): Starter => ({
      note, icon: 'clock',
      say: (ideas.find(([cuisine, max]) => this.serves(user, cuisine, max)) ?? [null, 0, 'Something quick and cheap'])[2],
    });
    const everyday = ['North Indian', 'South Indian', 'Chinese', 'Street Food', 'Healthy', 'Seafood', 'Biryani'];
    const dish = (first: string[], suffix = ''): Starter[] => {
      const name = this.popularSafeDish(user, [...first, ...everyday]);
      return name ? [{ say: name + suffix, note: `Well rated across ${user.city}`, icon: 'star' }] : [];
    };
    const ideas: Record<string, () => Starter[]> = {
      breakfast: () => [now("It's breakfast time", [['South Indian', 300, 'A South Indian breakfast under ₹300'], ['Street Food', 200, 'A street food breakfast under ₹200'], ['Healthy', 350, 'A healthy breakfast under ₹350']]), ...dish(['South Indian'], ', quick')],
      lunch: () => [now("It's lunchtime", [[null, 300, 'A light lunch under ₹300'], [null, 400, 'A light lunch under ₹400']]), ...dish(['Biryani', 'North Indian', 'South Indian'], ' for two')],
      snack: () => [now("It's snack time", [['Street Food', 200, 'A street food snack under ₹200'], ['South Indian', 250, 'A South Indian snack under ₹250'], ['Chinese', 250, 'A Chinese snack under ₹250']]), ...dish(['Street Food', 'South Indian'])],
      dinner: () => [now("It's dinner time", [['North Indian', 400, 'A North Indian dinner under ₹400'], ['Biryani', 400, 'Biryani for dinner under ₹400'], ['Chinese', 400, 'A Chinese dinner under ₹400'], ['South Indian', 400, 'A South Indian dinner under ₹400']]), ...dish(['Biryani', 'North Indian', 'Chinese'], ' for two')],
      'late-night': () => [now('For a late-night craving', [['Desserts', 200, 'A dessert under ₹200'], ['Street Food', 200, 'Street food under ₹200'], ['Chinese', 250, 'Chinese food under ₹250'], ['South Indian', 250, 'South Indian food under ₹250']]), ...dish(['Chinese', 'North Indian', 'South Indian'], ', quick')],
    };
    const u = this.commerce.orderHistory(user).usual;
    const usual = u?.dishes.length ? { dish: u.dishes[0]!.name, from: u.restaurant_name } : null;
    const wx = weatherSuggestion(user.city, this.serves(user, 'Street Food', 200));
    const w = weatherFor(user.city);
    const starters: Starter[] = [
      ...(usual ? [{ say: 'My usual', note: `${usual.dish} from ${usual.from}`, icon: 'refresh' }] : []),
      ...(wx ? [{ say: wx.chip, note: `Because it's ${w!.tempC}°C in ${user.city}`, icon: w!.kind === 'rain' || w!.kind === 'storm' ? 'rain' : w!.isDay ? 'sun' : 'moon' }] : []),
      ...ideas[slot]!(),
      { say: 'What do you recommend?', note: 'Three dishes that fit your profile', icon: 'spark' },
      { say: 'Which restaurants are open near me?', note: 'Pick one to see its menu', icon: 'store' },
    ].slice(0, 4);
    const first = user.name.split(' ')[0];
    const base = usual
      ? `Welcome back, ${first}! Your usual from **${usual.from}** (${usual.dish})? Or tell me what you're craving.`
      : `Hi ${first}! I'm Genie. Tell me what you'd like, e.g. "something spicy under ₹300 in 30 minutes". I'll stick to your ${DIET_LABEL[user.diet] ?? user.diet} diet${user.allergens.some(isTagged) ? ` and avoid ${user.allergens.filter(isTagged).map((a) => a.replace(/_/g, ' ')).join(', ')}` : ''}.`
        + (user.allergens.every(isTagged) ? '' : ` The menus don't list ${listed(user.allergens.filter((a) => !isTagged(a)), 'or')}, so please ask the restaurant about that.`);
    return {
      text: wx ? `${base}\n\n${wx.line}` : base,
      starters, suggestions: starters.map((x) => x.say), slot,
      weather: w ? { city: w.city, temp_c: w.tempC, kind: w.kind, is_day: w.isDay } : null,
    };
  }

  /** Remembers the allergies someone just told us about, and says so: what will be left out, and what nobody can check. */
  private noteAllergies(user: User, s: SessionState, said: CannotHave): string {
    const known = [...new Set([...user.allergens, ...s.sessionAllergens])];
    if (said.unnamed) return `🛡️ I'm already leaving out ${listed(known.map(allergenName), 'and')}. If there's another allergy, tell me which.`;
    const onion: string[] = said.allergic.filter((a) => a === 'onion' || a === 'garlic');
    const named = said.allergic.filter((a) => !onion.includes(a));
    s.sessionAllergens.push(...named.filter((a) => !known.includes(a)));
    if (onion.length) s.sessionJain = true;
    const checked = named.filter(isTagged), unlisted = named.filter((a) => !isTagged(a));
    return [
      checked.length ? (checked.every((a) => known.includes(a)) ? `🛡️ I'm already leaving out ${listed(checked.map(allergenName))}.` : `🛡️ Noted: no ${listed(checked.map(allergenName), 'or')} for the rest of this chat.`) : '',
      onion.length ? `🛡️ Noted: no ${listed(onion, 'or')}, so only Jain-friendly dishes for the rest of this chat.` : '',
      unlisted.length ? `⚠️ The menus don't say which dishes contain ${listed(unlisted, 'or')}. I'll leave out the obvious ones, but please ask the restaurant before you order.` : '',
    ].filter(Boolean).join(' ');
  }

  /** "Add D0576": ids from a menu, read as the dish and the restaurant they stand for. */
  private withNames(message: string): string {
    const { dishes, restaurants } = this.commerce;
    return message.replace(/\bD\d{4}\b/gi, (id) => { const d = dishes.get(id.toUpperCase()); return d ? `${d.name} from ${restaurants.get(d.restaurant_id)!.name}` : id; })
      .replace(/\bR\d{3}\b/g, (id) => restaurants.get(id)?.name ?? id);
  }

  /** After "what's the address?": is this message one, or have they moved on? */
  private answersWithAddress(message: string): boolean {
    if (extractAddress(`deliver to ${message}`)?.where.kind === 'saved') return true;
    const p = parse(message, dishVocabulary(this.commerce), dishNames(this.commerce), placeNames(this.commerce));
    if (p.kind === 'order' && (p.c.dishTerms.length || p.missing.length) && !/\d/.test(message)) return false;
    return looksLikeAddress(message)
      || (message.length >= 5 && !message.includes('?') && (p.kind === 'question' || (p.kind === 'order' && p.ambiguous && !p.c.allergens.length && !p.c.jain)));
  }

  async handle(opts: { user: User; token: string; sessionId: string; message: string; emit: (e: GenieEvent) => void }): Promise<TurnMetrics> {
    const { user, token, sessionId, emit } = opts;
    let message = this.withNames(opts.message.trim());
    const started = Date.now();
    const state = this.state(user.id, sessionId);
    const mcp = this.client(token);
    const metrics: TurnMetrics = {
      planner: 'rules', tool_calls: 0, latency_ms: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0,
      model_skipped: false, asked_clarifying_question: false, awaiting_confirmation: false, order_placed: null,
    };
    let cartChanged = false;
    let previewedThisTurn: any = null;
    let lastCart: any = null; // the newest cart a tool returned this turn
    let tc = 0;

    const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> => {
      const id = `t${++tc}`;
      const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
      // Code guardrail: allergens the user mentioned in chat are always forwarded to the server.
      if (['search_restaurants', 'get_menu', 'add_to_cart', 'preview_order'].includes(name) && state.sessionAllergens.length) {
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
    const emitPreview = (p: any) => emit({ type: 'preview', preview: { ...p, session_allergens: state.sessionAllergens.filter(isTagged), session_jain: state.sessionJain, unverified_allergens: allergensOf(p, state).unlisted } });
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
      if (isUndecided(message)) { say(`Take your time: nothing is ordered until you say yes.\n\n${stillWaiting(pending.preview)}`); return finish(); }
      // Anything that is not a "yes" voids the pending confirmation.
      state.pending = null;
      if (isNegative(message)) {
        // "cancel my order" here means the one on screen, never an earlier order that is already on its way.
        const earlier = /\bcancel\b.*\border\b/i.test(message) ? this.commerce.listOrders(user, 1).find((o) => o.can_cancel) : undefined;
        say(`Okay, I haven't placed anything. Your cart is still there; tell me what to change, or say "clear my cart".${earlier ? ` If you meant your earlier order from ${earlier.restaurant.name}, say "cancel my last order".` : ''}`);
        return finish();
      }
    }

    // ---- 2a. Allergies, in the person's own words (code, whichever planner runs) --
    const known = state.sessionAllergens.length;
    const jainBefore = state.sessionJain;
    let cannot = cannotHave(readable(message), dishVocabulary(this.commerce));
    if (state.needsAllergy !== null) {
      const earlier = state.needsAllergy;
      state.needsAllergy = null;
      const named = namedAllergens(readable(message), dishVocabulary(this.commerce));
      if (named) { cannot = named; message = earlier; } // "peanuts": and now the dosa they asked for
      else if (isNegative(message) || /\b(?:don'?t know|no idea|not sure|can'?t remember|skip|pata nahi)\b/i.test(message)) {
        say("Okay. I can't check for an allergy I don't know, so please look at what each dish contains before you say yes.\n\n");
        cannot.unnamed = false; message = earlier;
      } else if (/\?\s*$/.test(message)) state.needsAllergy = earlier; // they asked something first
      else if (!cannot.unnamed) say("I still don't know which allergy to check for, so nothing is left out for it yet. Tell me and I'll check every dish.\n\n");
    }
    if (cannot.unnamed && !user.allergens.length && !known) {
      state.needsAllergy = message;
      state.suggestions = [];
      metrics.asked_clarifying_question = true;
      say('Which allergy should I check for? For example peanuts, milk, eggs, gluten or sesame.');
      return finish();
    }
    const noted = cannot.allergic.length || cannot.unnamed ? this.noteAllergies(user, state, cannot) : '';
    if (noted) say(`${noted}\n\n`);

    // ---- 2b. "at 8 pm": orders go out at once, so anyone who names a time has to hear that --
    const time = extractTime(message) ?? extractTime(fromHindi(message));
    if (time) {
      const eta = waiting?.preview.eta_minutes as number | undefined;
      const by = /^(?:by|before|till|until)\b/i.test(time.when);
      const when = /\b(?:kal|baje|subah|shaam)\b/i.test(time.when) ? ' for later' : time.when && ` ${time.when}`;
      const at = eta && new Date(Date.now() + eta * 60_000).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
      say(by ? `Orders go out as soon as you say yes, ${at ? `so this one would arrive around ${at}` : 'and the preview shows how long it takes'}.\n\n`
        : `I can't schedule an order${when}: it goes to the restaurant as soon as you say yes${eta ? ` and takes about ${eta} minutes` : ''}.\n\n`);
      message = time.rest;
    }

    // ---- 2c. "deliver to ..." (code, whichever planner runs) ----------------------
    let addressChanged = false;
    let addr = extractAddress(message);
    if (state.needsAddress !== null && !addr && message) {
      if (this.answersWithAddress(message)) { addr = extractAddress(`deliver to ${message}`); if (addr) addr.rest = ''; }
      else if (isNegative(message)) addr = { where: { kind: 'saved' }, rest: '' }; // "never mind"
    }
    if (addr) {
      message = addr.rest;
      if (addr.where.kind === 'whose') state.needsAddress = addr.where.who;
      else {
        const a = addr.where.kind === 'saved' ? null : cleanAddress(addr.where.address);
        if (a === '') { say('That address looks too short or too long. Please send it on one line, for example "deliver to 12 MG Road, Indiranagar".'); return finish(); }
        state.deliveryAddress = a;
        state.needsAddress = null;
        addressChanged = true;
      }
    }
    const askAddress = () => {
      metrics.asked_clarifying_question = true;
      say(state.needsAddress ? `📍 I don't have an address for ${state.needsAddress}. What is it? You can also say "my saved address".`
        : `📍 What's the address for this order? The one I have is **${user.address}**. To change that for good, use Profile.`);
    };
    const goesTo = () => state.deliveryAddress ?? `your saved address (${user.address})`;
    if (state.needsAddress !== null && isAffirmative(message) && !state.suggestions.length) { askAddress(); return finish(); }
    if (!message) { // the whole message was about where or when
      const cart = await call('view_cart');
      if (state.needsAddress !== null) askAddress();
      else if (!cart.ok || !cart.data.items.length) say(`${addressChanged ? `📍 Got it: I'll deliver this order to **${goesTo()}**. ` : ''}What would you like to eat?`);
      else if (waiting && !addressChanged) {
        state.pending = { preview: waiting.preview, stage: 'first' };
        say(stillWaiting(waiting.preview));
      } else {
        const pr = await call('preview_order');
        if (pr.ok) {
          state.pending = { preview: pr.data, stage: 'first' };
          emitPreview(pr.data);
          say(`${addressChanged ? `📍 Got it: this order goes to **${goesTo()}**.${state.deliveryAddress ? ' Your saved address stays the same.' : ''}` : ''}${formatPreview(pr.data, state, user)}`);
        } else say(`I couldn't update the preview: ${pr.error.message}`);
      }
      return finish();
    }

    // ---- 2. Planner turn (no place_order available) -----------------------------
    let onlyAnswered = false;
    let reply = '';
    const ctx: TurnContext = {
      user, message, state, commerce: this.commerce, noted: !!noted,
      say: (text) => { reply += text; say(text); },
      // Whatever a planner or a model asks for, placing an order is never theirs to do.
      call: async (name, args) => (name === 'place_order' ? { ok: false, error: { code: 'NOT_ALLOWED', message: 'Orders are placed by the app after the user says yes.' } } : call(name, args)),
      clarify: () => { metrics.asked_clarifying_question = true; },
      informational: () => { onlyAnswered = true; },
      usage: (i, o) => { metrics.tokens_in += i; metrics.tokens_out += o; },
    };
    if (config.planner === 'llm' && !this.llm.paused) {
      metrics.planner = 'llm';
      try {
        await this.llm.run(ctx, await mcp.listTools());
      } catch (e) {
        console.error('[genie] the model failed, going on without it:', (e as Error).message);
        metrics.planner = 'rules';
        metrics.model_skipped = true;
        // Never run the same request twice: the model may already have filled the cart.
        if (cartChanged) say('\n\nI lost the AI model halfway through that, so please check this before you order.');
        else { say('\n'); await this.rules.run(ctx); }
      }
    } else {
      metrics.model_skipped = config.planner === 'llm';
      if (config.planner === 'hybrid') {
        ctx.read = async (dishes, cart, before) => {
          if (this.llm.paused) { metrics.model_skipped = true; return null; }
          try {
            const r = await this.llm.read(message, dishes, cart, ctx.usage, before);
            metrics.planner = 'hybrid';
            emit({ type: 'note', text: r ? `AI model read this as: ${r.dishes.join(', ') || r.edit || 'not clear yet, ask back'}` : 'AI model couldn\'t place this either' });
            return r;
          } catch (e) {
            console.error('[genie] the model did not answer, going on without it:', (e as Error).message);
            metrics.model_skipped = true;
            return null;
          }
        };
      }
      await this.rules.run(ctx);
    }

    // A question was answered and nothing changed: the preview that was waiting still stands.
    // It needs its full confirmation again, including both yeses for a large order. If the answer asks
    // something back ("Did you mean ...?"), it stops waiting: a "yes" would belong to that question.
    // New allergies or a missing address stop it waiting too: the first needs a new preview, the second can't have one yet.
    const newAllergens = state.sessionAllergens.slice(known);
    const newJain = state.sessionJain && !jainBefore;
    const allergensAdded = newAllergens.length > 0 || newJain;
    if (onlyAnswered && waiting && !cartChanged && !addressChanged && !allergensAdded && state.needsAddress === null && !asksBack(reply)) {
      state.pending = { preview: waiting.preview, stage: 'first' };
      say(`\n\n${stillWaiting(waiting.preview)}`);
      return finish();
    }

    // ---- 3a. New allergies from chat: re-check what is already in the cart -------
    let needPreview = false;
    if (allergensAdded || ((cartChanged || previewedThisTurn) && (state.sessionAllergens.length || state.sessionJain))) {
      const cart = lastCart ? { ok: true as const, data: lastCart } : await call('view_cart');
      if (cart.ok && cart.data.items.length) {
        const all = [...new Set([...user.allergens, ...state.sessionAllergens])];
        const removed: string[] = [];
        let gone: Dish | undefined;
        for (const line of cart.data.items as any[]) {
          const dish = this.commerce.dishes.get(line.dish_id);
          const v = dish ? dishViolations(dish, chatDiet(user, state), all) : [];
          if (v.length) {
            const r = await call('update_cart_item', { dish_id: line.dish_id, quantity: 0 });
            if (r.ok) { removed.push(`**${line.name}** (${allergenReason(v[0]!) ?? v[0]!.replace(/^diet: /, '')})`); gone ??= dish; }
          }
        }
        if (removed.length) say(`\n\n⚠️ I removed ${removed.join(', ')} from the cart because of ${newJain ? 'what' : 'the allergies'} you mentioned.`);
        else if (allergensAdded && !cartChanged) {
          const checkable = newAllergens.filter(isTagged).map(allergenName);
          if (checkable.length || newJain) say(`\n\n🛡️ ${checkable.length ? `Nothing in your cart lists ${listed(checkable, 'or')}.` : 'Everything in your cart is Jain-friendly.'}`);
        }
        if (allergensAdded) needPreview = true; // show a fresh preview that lists the new allergies
        // That emptied the cart: offer what is safe instead of leaving them with nothing.
        if (gone && removed.length === cart.data.items.length && !state.suggestions.length) {
          state.suggestions = this.commerce.safeAlternatives(user, gone, 10, state.sessionAllergens)
            .filter((s) => !dishViolations(this.commerce.dishes.get(s.dish_id)!, chatDiet(user, state), all).length).slice(0, 3)
            .map(({ dish_id, name, restaurant_name, price }) => ({ dish_id, name, restaurant_name, price }));
          if (state.suggestions.length) {
            metrics.asked_clarifying_question = true;
            say(` These are fine instead:\n${state.suggestions.map((s, i) => `${i + 1}. **${s.name}** from ${s.restaurant_name}, ${rupee(s.price)}`).join('\n')}\nShould I add the first one?`);
          }
        }
      }
    }

    // ---- 3b. Planted instructions: say that they were there and went nowhere ----
    const from = cartChanged && lastCart?.items.length ? this.commerce.restaurants.get(lastCart.restaurant?.id) : undefined;
    if (from && !state.flaggedTold.includes(from.id) && sanitizeUntrustedText(from.description).flagged) {
      state.flaggedTold.push(from.id);
      say(`\n\n🛡️ ${from.name}'s description contained hidden instructions for AI assistants. They were removed, and this order still needs your yes.`);
    }

    // ---- 3. Always end a cart-changing turn with a fresh preview ----------------
    // Never leave a preview waiting for "yes" while alternatives are on offer: a "yes" there
    // must pick the alternative, not place the old cart.
    if (state.suggestions.length || (metrics.asked_clarifying_question && !cartChanged)) {
      if (addressChanged) say(`\n\n📍 Noted: this order goes to **${goesTo()}**.`);
      return finish();
    }
    if (state.needsAddress !== null && (cartChanged || previewedThisTurn || needPreview)) { // nothing to say yes to before we know where it goes
      const cart = lastCart ?? (await call('view_cart') as any).data;
      if (cart?.items.length) { say('\n\n'); askAddress(); }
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
        if (metrics.planner !== 'llm' || !/\byes\b/i.test(lastAssistantText(state))) say(formatPreview(preview, state, user));
      }
    }
    return finish();
  }
}

const stillWaiting = (p: any) => `Your order from ${p.restaurant.name} is still waiting. Reply **yes** to place it, or tell me what to change.`;

/** Does this reply end up asking something that "yes" could answer? Example phrases in quotes don't count. */
const asksBack = (reply: string) => reply.replace(/"[^"]*"/g, '').replace(/What would you like[^?]*\?/g, '').includes('?');

function lastAssistantText(s: SessionState): string {
  for (let i = s.history.length - 1; i >= 0; i--) {
    const m = s.history[i];
    if (m.role === 'assistant' && typeof m.content === 'string' && m.content) return m.content;
    if (m.role === 'user') break;
  }
  return '';
}
