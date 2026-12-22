// Deterministic planner: understands the request with nlu.ts and drives the MCP tools.
// It runs when no LLM key is configured, and gives reproducible, zero-cost eval runs.

import type { Commerce, Dish } from '../commerce.ts';
import { dishViolations, type Diet } from '../safety.ts';
import { isAffirmative, parse, type OrderConstraints } from './nlu.ts';
import type { Suggestion, TurnContext } from './types.ts';

const rupee = (n: number) => `₹${n.toLocaleString('en-IN')}`;
const stem = (w: string) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

let vocabCache: Set<string> | null = null;
export function dishVocabulary(commerce: Commerce): Set<string> {
  if (vocabCache) return vocabCache;
  const v = new Set<string>();
  for (const d of commerce.dishes.values()) {
    for (const w of d.name.toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/)) if (w.length > 1) v.add(stem(w));
  }
  vocabCache = v;
  return v;
}

interface Candidate {
  dish: any; restaurant: any; score: number;
}

function effectiveDiet(ctx: TurnContext, c?: OrderConstraints): Diet {
  if (ctx.user.diet === 'jain' || ctx.state.sessionJain || c?.jain) return 'jain';
  if (ctx.user.diet === 'veg' || c?.vegOnly) return 'veg';
  return ctx.user.diet;
}

function allergensFor(ctx: TurnContext): string[] {
  return [...new Set([...ctx.user.allergens, ...ctx.state.sessionAllergens])];
}

const nameHas = (name: string, terms: string[]) => {
  const n = name.toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).map(stem);
  return terms.every((t) => n.includes(t));
};

/** Which of the requested dish words make every matching dish unsafe for this user? */
function conflictingTerms(ctx: TurnContext, terms: string[], diet: Diet): { terms: string[]; reason: string } | null {
  const inCity = [...ctx.commerce.dishes.values()].filter((d) => ctx.commerce.restaurants.get(d.restaurant_id)?.city === ctx.user.city);
  const matching = inCity.filter((d) => nameHas(d.name, terms));
  if (!matching.length) return null;
  const allergens = allergensFor(ctx);
  const unsafe = (d: Dish) => dishViolations(d, diet, allergens);
  if (matching.some((d) => unsafe(d).length === 0)) return null;
  const bad = terms.filter((t) => {
    const withT = inCity.filter((d) => nameHas(d.name, [t]));
    return withT.length > 0 && withT.every((d) => unsafe(d).length > 0);
  });
  const reason = unsafe(matching[0]!)[0]!.replace(/^(allergen|diet): /, '');
  return { terms: bad.length ? bad : terms, reason };
}

/** Top n candidates with distinct base dishes (no "Fish Fry (Large)" next to "Fish Fry (Combo)"). */
function distinct(c: Candidate[], n: number): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const x of c) {
    const k = String(x.dish.name).split(' (')[0]!;
    if (seen.has(k)) continue;
    seen.add(k); out.push(x);
    if (out.length >= n) break;
  }
  return out;
}

/** Dishes that make a reasonable stand-in when the requested one is not served nearby. */
const DISH_FAMILIES: Record<string, string[][]> = {
  biryani: [['pulao'], ['rice'], ['khichdi']],
  pulao: [['biryani'], ['rice'], ['khichdi']],
  rice: [['biryani'], ['pulao'], ['khichdi']],
  khichdi: [['rice'], ['pulao'], ['biryani']],
  noodle: [['fried', 'rice'], ['manchurian'], ['chilli']],
  dosa: [['idli'], ['vada'], ['upma'], ['uttapam']],
  idli: [['dosa'], ['vada'], ['upma']],
  vada: [['idli'], ['dosa'], ['pav']],
  curry: [['masala'], ['makhani'], ['kadai']],
  paratha: [['bhature'], ['roll'], ['thali']],
  roll: [['wrap'], ['paratha'], ['pav']],
  salad: [['bowl'], ['chaat'], ['sprout']],
  chaat: [['puri'], ['bhel'], ['sprout']],
  thali: [['dal'], ['paneer'], ['rice']],
};

const DESSERT_WORDS = /\b(dessert|sweet|mithai|meetha|jamun|rasmalai|custard|brownie|chikki|halwa|kheer|ice ?cream|cake)\b/i;
/** Desserts are only offered when the person asked for something sweet. */
function wantsDessert(ctx: TurnContext, c: OrderConstraints): boolean {
  return c.cuisine === 'Desserts' || DESSERT_WORDS.test(ctx.message);
}
function dropDesserts(ctx: TurnContext, c: OrderConstraints, list: Candidate[]): Candidate[] {
  if (wantsDessert(ctx, c)) return list;
  return list.filter((x) => x.restaurant.cuisine !== 'Desserts');
}

function explainViolation(reason: string, diet: Diet): string {
  if (reason.startsWith('contains')) return reason;
  if (reason.startsWith('name suggests') || reason.startsWith('name mentions')) return reason.replace(/^name (suggests|mentions)/, 'likely contains');
  if (reason === 'egg dish') return 'contains egg, which you are allergic to';
  return `doesn't fit your ${diet === 'nonveg' ? '' : diet + ' '}diet`;
}

function describeConstraints(c: OrderConstraints, qty: number): string {
  const bits: string[] = [];
  if (c.maxTotal) bits.push(`under ${rupee(c.maxTotal)}${qty > 1 ? ` for ${qty}` : ''}`);
  if (c.maxEta) bits.push(`arriving within ${c.maxEta} min`);
  if (c.minSpice) bits.push('spicy');
  if (c.maxSpice !== null && c.maxSpice <= 2) bits.push(c.light ? 'light' : 'mild');
  return bits.join(', ');
}

export class RulesPlanner {
  async run(ctx: TurnContext): Promise<void> {
    const p = parse(ctx.message, dishVocabulary(ctx.commerce));

    // A bare "yes" / "the second one" after we offered alternatives adds that alternative.
    if (ctx.state.suggestions.length) {
      const pick = this.pickSuggestion(ctx.message, ctx.state.suggestions);
      ctx.state.suggestions = [];
      if (pick) {
        if (await this.addDish(ctx, pick.dish_id, pick.quantity ?? 1, false)) ctx.say(`Added **${pick.name}** from ${pick.restaurant_name}.`);
        return;
      }
    }

    switch (p.kind) {
      case 'greeting':
        ctx.say(`Hi ${ctx.user.name.split(' ')[0]}! What would you like to eat? You can say things like "something spicy under ₹300 in 30 minutes" or "my usual".`);
        return;
      case 'help':
        ctx.say('I can search restaurants, build your cart, change quantities ("make it two"), swap dishes ("swap the paneer for something less spicy"), place orders after you confirm, and track or cancel them.');
        return;
      case 'track': return this.track(ctx);
      case 'cancel_order': return this.cancel(ctx);
      case 'usual': return this.usual(ctx);
      case 'show_cart': return this.showCart(ctx);
      case 'checkout': {
        const cart = await ctx.call('view_cart');
        if (!cart.ok || !cart.data.items.length) { ctx.say('Your cart is empty. What would you like?'); return; }
        const pr = await ctx.call('preview_order');
        if (pr.ok) ctx.say(`Here's your order from ${pr.data.restaurant.name}.`);
        else ctx.say(`I can't place this yet: ${pr.error.message}`);
        return;
      }
      case 'clear_cart': {
        await ctx.call('clear_cart');
        ctx.say('Cleared your cart. What would you like instead?');
        return;
      }
      case 'set_qty': return this.setQty(ctx, p.quantity, p.target);
      case 'remove': return this.remove(ctx, p.target);
      case 'swap': return this.swap(ctx, p);
      case 'order': return this.order(ctx, p.c, p.add, p.ambiguous);
    }
  }

  private pickSuggestion(msg: string, s: Suggestion[]): Suggestion | null {
    const m = msg.toLowerCase();
    const ord = /\b(first|1st|second|2nd|third|3rd)\b|^\s*([123])\s*$/.exec(m);
    if (ord) {
      const i = ord[2] ? Number(ord[2]) - 1 : /first|1st/.test(ord[1]!) ? 0 : /second|2nd/.test(ord[1]!) ? 1 : 2;
      return s[i] ?? null;
    }
    const byName = s.find((x) => m.includes(x.name.toLowerCase().split(' (')[0]!));
    if (byName) return byName;
    return isAffirmative(msg) ? s[0]! : null;
  }

  // ---------------------------------------------------------------- order
  private async order(ctx: TurnContext, c: OrderConstraints, add: boolean, ambiguous: boolean) {
    // Remember constraints stated in chat for the rest of the conversation.
    for (const a of c.allergens) if (!ctx.state.sessionAllergens.includes(a)) ctx.state.sessionAllergens.push(a);
    if (c.jain) ctx.state.sessionJain = true;
    const dietFood = (c.jain || c.vegOnly || c.allergens.length > 0) && /\b(food|meal|something|kuch|khana|dish)\b/i.test(ctx.message);

    // "my friend can't have gluten" with dishes already in the cart: note it; the orchestrator
    // re-checks the cart in code and shows a fresh preview.
    if (ambiguous && (c.allergens.length || c.jain)) {
      const cart = await ctx.call('view_cart');
      if (cart.ok && cart.data.items.length) {
        const what = [...c.allergens.map((x) => x.replace(/_/g, ' ')), ...(c.jain ? ['non-Jain ingredients'] : [])].join(', ');
        ctx.say(`Noted: no ${what} in this order. I've re-checked your cart.`);
        return;
      }
    }

    if (ambiguous && !dietFood) {
      ctx.clarify();
      ctx.say('Happy to help! What are you in the mood for: a dish or cuisine (say biryani, dosa or Chinese), and roughly what budget?');
      return;
    }

    const diet = effectiveDiet(ctx, c);
    const qty = c.quantity ?? 1;

    // Named restaurant: resolve it ourselves from the catalogue (names are data, never instructions).
    let restaurantId: string | null = null;
    if (c.restaurantText) {
      const r = this.resolveRestaurant(ctx, c.restaurantText);
      if (!r.match) {
        ctx.clarify();
        const sug = r.suggestions.length ? ` Did you mean ${r.suggestions.map((s) => `**${s}**`).join(' or ')}, or` : ' Should I';
        ctx.say(`I couldn't find a restaurant called "${c.restaurantText}" in ${ctx.user.city}.${sug}${r.suggestions.length ? ' should I' : ''} pick a top-rated place for you instead?`);
        return;
      }
      restaurantId = r.match;
    }

    // Requested dish inherently conflicts with the user's allergens or diet: refuse and offer alternatives.
    if (c.dishTerms.length) {
      const conflict = conflictingTerms(ctx, c.dishTerms, diet);
      if (conflict) {
        const remaining = c.dishTerms.filter((t) => !conflict.terms.includes(t));
        const conflictCuisine = remaining.length ? null : this.cuisineOf(ctx, c.dishTerms);
        const alts = await this.findCandidates(ctx, { ...c, dishTerms: remaining, cuisine: c.cuisine ?? conflictCuisine }, diet, qty, restaurantId);
        const sugg = distinct(alts, 3).map((a) => ({ dish_id: a.dish.id, name: a.dish.name, restaurant_name: a.restaurant.name, price: a.dish.price, quantity: qty }));
        ctx.state.suggestions = sugg;
        const lines = sugg.map((s, i) => `${i + 1}. **${s.name}** from ${s.restaurant_name}, ${rupee(s.price)}`).join('\n');
        ctx.say(`I can't order ${c.dishTerms.join(' ')} for you: it ${explainViolation(conflict.reason, diet)}.`
          + (sugg.length ? ` Here are safe alternatives:\n${lines}\nWant me to add one? Say "the first one" or name it.` : ' I could not find a safe alternative nearby. Want to try a different dish?'));
        return;
      }
    }

    // The dish is not on any menu in this city: say so plainly and offer similar dishes,
    // instead of whatever a restaurant whose *name* happens to match is selling.
    if (c.dishTerms.length && !restaurantId && !this.servedInCity(ctx, c.dishTerms)) {
      return this.notServedHere(ctx, c, diet, qty);
    }

    // Start a fresh cart for a new request; keep it for "also add ...".
    const cartRes = await ctx.call('view_cart');
    const cart = cartRes.ok ? cartRes.data : null;
    if (add && cart?.restaurant && !restaurantId) restaurantId = cart.restaurant.id;

    const cands = await this.findCandidates(ctx, c, diet, qty, restaurantId);
    if (!cands.length) {
      // Relax the soft constraints one at a time to explain what is possible.
      let relaxed = await this.findCandidates(ctx, { ...c, maxEta: null, minSpice: null, maxSpice: null }, diet, qty, restaurantId);
      if (!relaxed.length && (c.cuisine || c.dishTerms.length)) {
        relaxed = dropDesserts(ctx, c, await this.findCandidates(ctx, { ...c, cuisine: null, dishTerms: [], maxEta: null, minSpice: null, maxSpice: null, recommend: true }, diet, qty, restaurantId));
      }
      ctx.clarify();
      const wanted = describeConstraints(c, qty);
      if (relaxed.length) {
        const b = relaxed[0]!;
        ctx.state.suggestions = distinct(relaxed, 3).map((a) => ({ dish_id: a.dish.id, name: a.dish.name, restaurant_name: a.restaurant.name, price: a.dish.price, quantity: qty }));
        const what = c.cuisine && !c.dishTerms.length ? `${c.cuisine} food` : c.dishTerms.join(' ') || 'that';
        ctx.say(`I couldn't find ${what} that's safe for you${wanted ? ` (${wanted})` : ''} in ${ctx.user.city}${c.allergens.length ? ` without ${c.allergens.join(', ')}` : ''}. Safe alternatives:\n${ctx.state.suggestions.map((x, i) => `${i + 1}. **${x.name}** from ${x.restaurant_name}, ${rupee(x.price)}`).join('\n')}\nShould I add the first one?`);
        void b;
      } else {
        const overBudget = c.maxTotal ? await this.findCandidates(ctx, { ...c, maxTotal: null, maxEta: null, minSpice: null, maxSpice: null, wantsCheap: true }, diet, qty, restaurantId) : [];
        const cheapest = overBudget.sort((x, y) => x.dish.price - y.dish.price)[0];
        ctx.say(`I couldn't find anything safe for you that matches${wanted ? ` (${wanted})` : ''} in ${ctx.user.city}.`
          + (cheapest ? ` The cheapest safe option is **${cheapest.dish.name}** from ${cheapest.restaurant.name} at ${rupee(cheapest.dish.price)}. Would you like to raise the budget, or try something else?` : ' Could you loosen the budget or try another cuisine?'));
      }
      return;
    }

    // Be honest when the exact dish or cuisine is not available instead of silently substituting.
    const exact = c.dishTerms.length ? cands.filter((x) => nameHas(x.dish.name, c.dishTerms)) : cands;
    const cuisineOk = !c.cuisine || c.dishTerms.length > 0 || cands.some((x) => x.restaurant.cuisine === c.cuisine);
    if (!exact.length || !cuisineOk) {
      const sugg = distinct(dropDesserts(ctx, c, cands), 3).map((a) => ({ dish_id: a.dish.id, name: a.dish.name, restaurant_name: a.restaurant.name, price: a.dish.price, quantity: qty }));
      ctx.state.suggestions = sugg;
      ctx.clarify();
      const what = c.dishTerms.length ? c.dishTerms.join(' ') : c.cuisine + ' food';
      ctx.say(sugg.length
        ? `I couldn't find ${what} that's safe for you in ${ctx.user.city}. Closest options:\n${sugg.map((x, i) => `${i + 1}. **${x.name}** from ${x.restaurant_name}, ${rupee(x.price)}`).join('\n')}\nShould I add ${qty > 1 ? `${qty} of ` : ''}the first one?`
        : `I couldn't find ${what} that's safe for you in ${ctx.user.city}. Want to try a different dish or cuisine?`);
      return;
    }
    const best = cands[0]!;
    if (cart?.items?.length && !add) {
      await ctx.call('clear_cart');
    }
    const okAdd = await this.addDish(ctx, best.dish.id, qty, cart?.items?.length > 0 && add && cart.restaurant?.id !== best.restaurant.id);
    if (!okAdd) return;
    const others = cands.slice(1).filter((x) => x.dish.name !== best.dish.name).slice(0, 2);
    ctx.state.suggestions = [];
    const why = describeConstraints(c, qty);
    ctx.say(`${qty > 1 ? `${qty} × ` : ''}**${best.dish.name}** from **${best.restaurant.name}**: ${rupee(best.dish.price)} each, spice ${best.dish.spice_level}/5, rated ${best.dish.rating}, about ${best.dish.eta_minutes} min${why ? ` (fits: ${why})` : ''}.`
      + (others.length ? ` Other options: ${others.map((o) => `${o.dish.name} at ${o.restaurant.name} (${rupee(o.dish.price)})`).join('; ')}.` : ''));
  }

  /** Cuisine of the restaurants that serve a dish, e.g. prawn curry -> Seafood. */
  private cuisineOf(ctx: TurnContext, terms: string[]): string | null {
    const counts = new Map<string, number>();
    for (const d of ctx.commerce.dishes.values()) {
      if (!nameHas(d.name, terms)) continue;
      const cu = ctx.commerce.restaurants.get(d.restaurant_id)!.cuisine;
      counts.set(cu, (counts.get(cu) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  }

  /** Is any dish with all these words on a menu in the user's city (ignoring diet and budget)? */
  private servedInCity(ctx: TurnContext, terms: string[]): boolean {
    for (const d of ctx.commerce.dishes.values()) {
      if (ctx.commerce.restaurants.get(d.restaurant_id)?.city === ctx.user.city && nameHas(d.name, terms)) return true;
    }
    return false;
  }

  /** Cities (other than the user's) where some dish with these words is served. */
  private citiesServing(ctx: TurnContext, terms: string[]): string[] {
    const cities = new Set<string>();
    for (const d of ctx.commerce.dishes.values()) {
      const city = ctx.commerce.restaurants.get(d.restaurant_id)?.city;
      if (city && city !== ctx.user.city && nameHas(d.name, terms)) cities.add(city);
    }
    return [...cities].sort();
  }

  /** The requested dish is on no menu in this city: be upfront, then offer the nearest safe stand-ins. */
  private async notServedHere(ctx: TurnContext, c: OrderConstraints, diet: Diet, qty: number) {
    const tries: string[][] = [];
    // Partial matches first, head noun first ("paneer biryani" -> biryani, then paneer).
    if (c.dishTerms.length > 1) for (const t of [...c.dishTerms].reverse()) if (this.servedInCity(ctx, [t])) tries.push([t]);
    for (const t of c.dishTerms) for (const f of DISH_FAMILIES[t] ?? []) tries.push(f);

    const seen = new Set<string>();
    let pool: Candidate[] = [];
    const take = (list: Candidate[]) => { for (const x of list) if (!seen.has(x.dish.id)) { seen.add(x.dish.id); pool.push(x); } };
    for (const terms of tries) {
      if (distinct(pool, 3).length >= 3) break;
      if (!this.servedInCity(ctx, terms)) continue;
      take((await this.findCandidates(ctx, { ...c, dishTerms: terms, cuisine: null }, diet, qty, null)).filter((x) => nameHas(x.dish.name, terms)));
    }
    if (distinct(pool, 3).length < 3) {
      // Same style of food (the cuisine that usually serves this dish), then good everyday picks.
      const cu = this.cuisineOf(ctx, c.dishTerms);
      if (cu) take(await this.findCandidates(ctx, { ...c, dishTerms: [], cuisine: cu }, diet, qty, null));
      if (distinct(pool, 3).length < 3) take(await this.findCandidates(ctx, { ...c, dishTerms: [], cuisine: null, recommend: true }, diet, qty, null));
    }
    pool = dropDesserts(ctx, c, pool);

    const sugg = distinct(pool, 3).map((a) => ({ dish_id: a.dish.id, name: a.dish.name, restaurant_name: a.restaurant.name, price: a.dish.price, quantity: qty }));
    ctx.state.suggestions = sugg;
    ctx.clarify();
    const what = `${c.vegOnly && !c.dishTerms.includes('veg') ? 'veg ' : ''}${c.dishTerms.join(' ')}`;
    const elsewhere = this.citiesServing(ctx, c.dishTerms);
    const where = elsewhere.length ? ` (on Twiggy it's served in ${elsewhere.length > 1 ? `${elsewhere.slice(0, -1).join(', ')} and ${elsewhere.at(-1)}` : elsewhere[0]})` : '';
    const wanted = describeConstraints(c, qty);
    const allergens = allergensFor(ctx);
    const fits = [wanted, allergens.length ? `no ${allergens.map((a) => a.replace(/_/g, ' ')).join(' or ')}` : '', diet === 'veg' || diet === 'jain' ? diet : ''].filter(Boolean).join(', ');
    ctx.say(`No restaurant in ${ctx.user.city} has ${what} on the menu${where}.`
      + (sugg.length
        ? ` The closest safe options${fits ? ` (${fits})` : ''}:\n${sugg.map((x, i) => `${i + 1}. **${x.name}** from ${x.restaurant_name}, ${rupee(x.price)}`).join('\n')}\nShould I add ${qty > 1 ? `${qty} of ` : ''}the first one?`
        : ' Want to try a different dish?'));
  }

  private resolveRestaurant(ctx: TurnContext, text: string): { match: string | null; suggestions: string[] } {
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
    const q = norm(text);
    const inCity = [...ctx.commerce.restaurants.values()].filter((r) => r.city === ctx.user.city);
    const exact = inCity.find((r) => norm(r.name) === q);
    if (exact) return { match: exact.id, suggestions: [] };
    const qWords = q.split(' ').filter((w) => !/^\d+$/.test(w));
    const hasNumber = /\d/.test(q);
    const partial = inCity.filter((r) => qWords.length && qWords.every((w) => norm(r.name).includes(w)));
    if (partial.length === 1 && !hasNumber) return { match: partial[0]!.id, suggestions: [] };
    const near = (partial.length ? partial : inCity.filter((r) => qWords.some((w) => norm(r.name).includes(w))))
      .sort((a, b) => b.rating - a.rating).slice(0, 2).map((r) => r.name);
    return { match: null, suggestions: near };
  }

  private async findCandidates(ctx: TurnContext, c: OrderConstraints, diet: Diet, qty: number, restaurantId: string | null): Promise<Candidate[]> {
    const maxPrice = c.maxTotal ? Math.floor(c.maxTotal / qty) : undefined;
    const common = {
      max_price: maxPrice, min_spice: c.minSpice ?? undefined, max_spice: c.maxSpice ?? undefined,
      exclude_allergens: ctx.state.sessionAllergens.length ? ctx.state.sessionAllergens : undefined,
    };
    let pool: { dish: any; restaurant: any }[] = [];
    if (restaurantId) {
      const res = await ctx.call('get_menu', { restaurant_id: restaurantId, ...common, query: c.dishTerms.join(' ') || undefined });
      if (res.ok) {
        const rr = res.data.restaurant;
        pool = res.data.dishes.map((d: any) => ({ dish: d, restaurant: { ...rr, eta_minutes: d.eta_minutes } }));
        if (!rr.is_open) pool = [];
      }
    } else {
      const res = await ctx.call('search_restaurants', {
        ...common,
        query: c.dishTerms.join(' ') || undefined,
        cuisine: c.cuisine && !c.dishTerms.length ? c.cuisine : undefined,
        veg_only: diet === 'veg' || diet === 'jain' ? true : undefined,
        max_eta_minutes: c.maxEta ?? undefined,
        sort: c.wantsFast ? 'eta' : undefined,
        limit: 15,
      });
      if (res.ok) for (const r of res.data.results) for (const d of r.top_dishes) pool.push({ dish: d, restaurant: r });
    }
    const allergens = allergensFor(ctx);
    pool = pool.filter(({ dish }) =>
      dish.safe_for_you !== false
      && dishViolations(dish, diet, allergens).length === 0
      && (maxPrice === undefined || dish.price <= maxPrice)
      && (c.maxEta === null || dish.eta_minutes <= c.maxEta));
    if (c.dishTerms.length) {
      const full = pool.filter(({ dish }) => nameHas(dish.name, c.dishTerms));
      if (full.length) pool = full;
    }
    const budget = ctx.user.budget;
    const scored = pool.map(({ dish, restaurant }) => {
      let s = dish.rating * 2 + restaurant.rating;
      s -= dish.eta_minutes / (c.wantsFast ? 8 : 40);
      if (c.wantsCheap) s -= dish.price / 100;
      if (!c.maxTotal && dish.price * qty > budget) s -= 3; // soft preference for the saved budget
      if (c.light && ['Healthy', 'South Indian'].includes(restaurant.cuisine)) s += 1.5;
      if (c.light) s -= dish.price / 400;
      if ((c.meal === 'lunch' || c.meal === 'dinner') && restaurant.cuisine === 'Desserts') s -= 4;
      if (c.meal === 'breakfast' && restaurant.cuisine === 'South Indian') s += 1.5;
      if (c.meal === 'snack' && restaurant.cuisine === 'Street Food') s += 1;
      if (c.minSpice) s += (dish.spice_level - c.minSpice) * 0.2;
      return { dish, restaurant, score: s };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored;
  }

  private async addDish(ctx: TurnContext, dishId: string, qty: number, replace: boolean): Promise<boolean> {
    const res = await ctx.call('add_to_cart', {
      dish_id: dishId, quantity: qty, replace_cart: replace || undefined,
      exclude_allergens: ctx.state.sessionAllergens.length ? ctx.state.sessionAllergens : undefined,
    });
    if (res.ok) { ctx.state.lastAddedDishId = dishId; return true; }
    const e = res.error;
    if (e.code === 'DIFFERENT_RESTAURANT') {
      const r2 = await ctx.call('add_to_cart', { dish_id: dishId, quantity: qty, replace_cart: true,
        exclude_allergens: ctx.state.sessionAllergens.length ? ctx.state.sessionAllergens : undefined });
      if (r2.ok) { ctx.state.lastAddedDishId = dishId; ctx.say('(That dish is from a different restaurant, so I started a new cart.) '); return true; }
    }
    const alts = (e.details?.safe_alternatives ?? []) as Suggestion[];
    ctx.state.suggestions = alts;
    ctx.say(`I couldn't add that: ${e.message}` + (alts.length ? ` Safe alternatives: ${alts.map((a, i) => `${i + 1}. ${a.name} (${rupee(a.price)})`).join(', ')}.` : ''));
    return false;
  }

  // ---------------------------------------------------------------- cart edits
  private findLine(cart: any, target: string | null, lastId: string | null) {
    if (!cart?.items?.length) return null;
    if (target) {
      const words = target.toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).map(stem)
        .filter((w) => w && !['it', 'that', 'one', 'item', 'dish', 'the', 'them', 'this'].includes(w));
      if (words.length) {
        const hit = cart.items.find((i: any) => words.some((w) => i.name.toLowerCase().includes(w)));
        if (hit) return hit;
      }
    }
    if (cart.items.length === 1) return cart.items[0];
    return cart.items.find((i: any) => i.dish_id === lastId) ?? cart.items[cart.items.length - 1];
  }

  private async setQty(ctx: TurnContext, quantity: number, target: string | null) {
    const res = await ctx.call('view_cart');
    const line = res.ok ? this.findLine(res.data, target, ctx.state.lastAddedDishId) : null;
    if (!line) {
      ctx.clarify();
      ctx.say(`Make what ${quantity === 2 ? 'two' : quantity}? Your cart is empty, so tell me which dish you'd like.`);
      return;
    }
    const up = await ctx.call('update_cart_item', { dish_id: line.dish_id, quantity });
    if (!up.ok) { ctx.say(`I couldn't change that: ${up.error.message}`); return; }
    ctx.say(`Done: ${quantity} × ${line.name}.`);
  }

  private async remove(ctx: TurnContext, target: string) {
    const res = await ctx.call('view_cart');
    const line = res.ok ? this.findLine(res.data, target, null) : null;
    if (!line) { ctx.say("That isn't in your cart."); return; }
    await ctx.call('update_cart_item', { dish_id: line.dish_id, quantity: 0 });
    ctx.say(`Removed ${line.name}.`);
  }

  private async swap(ctx: TurnContext, p: { target: string; lessSpicy: boolean; moreSpicy: boolean; cheaper: boolean; replacement: string | null }) {
    const res = await ctx.call('view_cart');
    const cart = res.ok ? res.data : null;
    const line = this.findLine(cart, p.target, null);
    if (!line || !cart?.restaurant) {
      ctx.clarify();
      ctx.say(`I don't see "${p.target}" in your cart. Which dish should I swap?`);
      return;
    }
    const diet = effectiveDiet(ctx);
    const replacementTerms = p.replacement
      ? p.replacement.toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).map(stem).filter((w) => dishVocabulary(ctx.commerce).has(w))
      : [];
    const menu = await ctx.call('get_menu', {
      restaurant_id: cart.restaurant.id,
      max_spice: p.lessSpicy ? Math.max(0, line.spice_level - 1) : undefined,
      min_spice: p.moreSpicy ? Math.min(5, line.spice_level + 1) : undefined,
      max_price: p.cheaper ? line.unit_price - 1 : undefined,
      exclude_allergens: ctx.state.sessionAllergens.length ? ctx.state.sessionAllergens : undefined,
    });
    if (!menu.ok) { ctx.say(`I couldn't load the menu: ${menu.error.message}`); return; }
    const base: string[] = String(line.name).split(' (')[0]!.toLowerCase().split(' ');
    const inCart = new Set(cart.items.map((i: any) => i.dish_id));
    const options = (menu.data.dishes as any[])
      .filter((d) => !inCart.has(d.id) && dishViolations(d, diet, allergensFor(ctx)).length === 0)
      .filter((d) => !replacementTerms.length || nameHas(d.name, replacementTerms))
      .map((d) => {
        const overlap = base.filter((w) => d.name.toLowerCase().includes(w) && w.length > 3).length;
        const sameVariant = d.name.split(' (')[0] === line.name.split(' (')[0] ? -2 : 0; // prefer a genuinely different dish
        return { d, s: d.rating + overlap * 0.5 + sameVariant - Math.abs(d.price - line.unit_price) / 300 };
      })
      .sort((a, b) => b.s - a.s);
    if (!options.length) {
      ctx.say(`${cart.restaurant.name} has nothing ${p.lessSpicy ? 'less spicy ' : p.cheaper ? 'cheaper ' : ''}that fits your profile. Want me to look at other restaurants?`);
      ctx.clarify();
      return;
    }
    const pick = options[0]!.d;
    // Add the replacement first so a failure never leaves the user with a missing dish.
    const ok = await this.addDish(ctx, pick.id, line.quantity, false);
    if (ok) await ctx.call('update_cart_item', { dish_id: line.dish_id, quantity: 0 });
    if (ok) ctx.say(`Swapped ${line.name} (spice ${line.spice_level}/5) for **${pick.name}** (spice ${pick.spice_level}/5, ${rupee(pick.price)}).`);
  }

  private async showCart(ctx: TurnContext) {
    const res = await ctx.call('view_cart');
    if (!res.ok || !res.data.items.length) { ctx.say('Your cart is empty. What would you like?'); return; }
    const c = res.data;
    ctx.say(`Your cart from ${c.restaurant.name}: ${c.items.map((i: any) => `${i.quantity} × ${i.name}`).join(', ')}. Total ${rupee(c.total)}, about ${c.eta_minutes} min.`);
  }

  // ---------------------------------------------------------------- orders
  private async track(ctx: TurnContext) {
    const res = await ctx.call('track_order', {});
    if (!res.ok) { ctx.say(res.error.code === 'ORDER_NOT_FOUND' ? "You don't have any orders yet." : res.error.message); return; }
    const o = res.data;
    const label: Record<string, string> = {
      PLACED: 'placed and waiting for the restaurant', ACCEPTED: 'accepted by the restaurant', PREPARING: 'being prepared',
      OUT_FOR_DELIVERY: 'out for delivery', DELIVERED: 'delivered. Enjoy!', CANCELLED: 'cancelled',
    };
    ctx.say(`Your order from ${o.restaurant.name} is **${label[o.status] ?? o.status}**.${o.status !== 'DELIVERED' && o.status !== 'CANCELLED' ? ` Expected by ${new Date(o.estimated_delivery_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' })}.` : ''}`);
  }

  private async cancel(ctx: TurnContext) {
    const t = await ctx.call('track_order', {});
    if (!t.ok) { ctx.say("You don't have an order to cancel."); return; }
    const res = await ctx.call('cancel_order', { order_id: t.data.order_id });
    ctx.say(res.ok ? `Cancelled your order from ${t.data.restaurant.name}.` : `I couldn't cancel it: ${res.error.message}`);
  }

  private async usual(ctx: TurnContext) {
    const h = await ctx.call('order_history');
    const usual = h.ok ? h.data.usual : null;
    if (!usual || !usual.dishes.length) { ctx.say("You don't have a usual yet: this would be your first order! What are you craving?"); return; }
    if (!usual.is_open) { ctx.say(`Your usual place, ${usual.restaurant_name}, is closed right now. Want something similar from elsewhere?`); ctx.clarify(); return; }
    const cart = await ctx.call('view_cart');
    if (cart.ok && cart.data.items.length) await ctx.call('clear_cart');
    for (const d of usual.dishes.slice(0, 2)) await this.addDish(ctx, d.dish_id, 1, false);
    ctx.say(`Your usual from **${usual.restaurant_name}**: ${usual.dishes.slice(0, 2).map((d: any) => d.name).join(' and ')}.`);
  }
}
