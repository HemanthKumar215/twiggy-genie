// Deterministic planner: understands the request with nlu.ts and drives the MCP tools.
// It reads every message first. In hybrid mode ctx.read lets it ask an AI model about the few
// messages it can't place; without a key it works alone, so eval runs are repeatable and free.

import type { Dish, Restaurant } from '../commerce.ts';
import { config } from '../config.ts';
import { etaMinutes } from '../geo.ts';
import { dishViolations, isTagged, type Diet } from '../safety.ts';
import { findPlace } from '../search.ts';
import { cannotHave } from './allergies.ts';
import { readAmounts } from './amounts.ts';
import { fixedAnswer } from './answers.ts';
import { isAffirmative, isUndecided, isUnlistedFood, noConstraints, parse, parseNumber, readable, splitRefusals, type DishRequest, type MissingFood, type OrderConstraints, type Parsed, type Topic } from './nlu.ts';
import type { Before, Reading, Suggestion, TurnContext } from './types.ts';
import { allergenName, allergenReason, baseName, cuisineName, DISH_FAMILIES, dishNames, dishVocabulary, EVERYDAY, LIGHT, listed, MOODS, nameHas, placeNames, stem, UNDERSTOOD } from './words.ts';

const rupee = (n: number) => `₹${n.toLocaleString('en-IN')}`;
const NEW_REQUEST: OrderConstraints = { ...noConstraints(), recommend: true };

const unknownWords = (msg: string) => (readAmounts(readable(msg)).rest.match(/[\p{L}\p{M}']{2,}/gu) ?? []).filter((w) => !EVERYDAY.has(w));
/** What is left of a clear request that the rules made nothing of: "something a hobbit would have for lunch". */
const leftOver = (ctx: TurnContext) => {
  const { words } = cannotHave(readable(ctx.message), dishVocabulary(ctx.commerce));
  return unknownWords(ctx.message).filter((w) => !UNDERSTOOD.has(w) && !words.has(stem(w)));
};

/** "do you have pancakes?", "get me a croissant please": one thing, asked for by name. */
const ASKS_FOR = new RegExp("(?:\\b(?:do (?:you|they|we) (?:have|serve|sell|do|make)|have you got|(?:is|are) there)|^\\W*(?:(?:hi|hey|hello|genie|ok|okay|so|and|please|can|could|may|you|i|we|i'?d|i'?m|just|really|would)\\W+)*(?:want|need|like|fancy|craving|have|get|give|bring|send|order)(?: me| us)?(?: to (?:have|eat|order|get|try))?)"
  + "\\s+(?:any |some |a |an |the |one |two |three |\\d+ )*((?:[a-z]+ ){0,2}[a-z]+)(?: (?:please|pls|here|now|today|tonight|for (?:me|us|lunch|dinner|breakfast|two|one)))*\\s*[?.!]*\\s*$");
const NOT_FOOD = /^(?:time|change|info|information|help|number|details?|list|menus?|app|website|minute|moment|second|break|loyalty|membership|account|address|delivery|orders?)$/;
/** Words after "one more" that don't say what of. */
const FILLER = /^(?:of|the|an?|my|our|me|us|same|ones?|thing|item|order|portion|serving|helping|plate|piece|set|round|quantity|too|also|as|well|please|bhai|yaar|na|now|then|and|to|cart|food|again|it|that|this|those|them)s?$/;

/** A version of a dish that changes what arrives. */
const TWIST = /\b(cheese|onion|ghee roast|ghee|plain|set|paper|mushroom|garlic|corn|gobi|palak|methi|mint|pudina|nutella|handi|matka|tawa) ([a-z]+)/;

/** "the second one", "2nd", "option 3", "the last one" or just "2": which of `n` choices, counted from 0. */
function ordinal(msg: string, n: number): number | null {
  const m = /\b(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th)\b|^\s*(?:(?:option|number|no\.?|#)\s*)?([1-5])\s*[.!]*\s*$|\b(?:option|number)\s+([1-5])\b|\b(last) one\b/.exec(msg.toLowerCase());
  if (!m) return null;
  if (m[4]) return n - 1;
  return m[1] ? ['first', '1st', 'second', '2nd', 'third', '3rd', 'fourth', '4th', 'fifth', '5th'].indexOf(m[1]) >> 1 : Number(m[2] ?? m[3]) - 1;
}

/** A choice and nothing else: "the first one", "I'll take the other one please". */
const PICKS_ONE = /^\W*(?:(?:i'?ll (?:take|have)|give me|add|pick|choose|go with|ok|okay|sure|yes)\W+)*(?:the )?(?:first|1st|second|2nd|third|3rd|last|other)(?: one)?(?: please)?\W*$/i;

/** After an offer: "the closest one, then", "whatever is safe", "any of those is fine". The first one is the nearest. */
const TAKES_NEAREST = /\b(?:closest|nearest|(?:most|more) (?:similar|like (?:it|that|this))|next best|safest|best)\b|\b(?:any|either|one) of (?:them|those|these)\b|\b(?:whatever|whichever|anything|something|the one|one)(?: (?:that|which))?(?:'s| is)? (?:safe|okay|ok|fine|good|best)\b|\bthe safe(?:r|st)? (?:one|thing|dish|option)\b|\byou (?:pick|choose|decide)\b/;
/** "The cheapest one", "the milder one please", "which is the best?": which of the dishes on offer. */
const WHICH_OF_THEM: [RegExp, (d: Dish, minutes: number) => number][] = [
  [/\bcheap(?:est|er one)\b|\bleast expensive\b/, (d) => d.price],
  [/\bmild(?:est|er one)\b|\b(?:least spicy|less spicy one)\b/, (d) => d.spice_level],
  [/\b(?:spici|hott)(?:est|er one)\b/, (d) => -d.spice_level],
  [/\b(?:quick|fast)(?:est|er one)\b|\bsoonest\b/, (_, minutes) => minutes],
  [/\b(?:best|top|highest)[- ]rat(?:ed|ing)\b|\bwhich\b.*\b(?:best|better|good|recommend|suggest|should i|would you)\b/, (d) => -d.rating],
];
/** Not one of those on offer, but anything there is. */
const ANY_OTHER = /\b(?:else|others?|another|different|more (?:options|choices)|not|no|none|(?:any|some)thing (?:cheap|mild|spici|hott|quick|fast)[a-z]*|you have|on the menu|restaurants?|places?)\b/;
/** "Two of those", "just two", "make it 2" after an offer. */
const THAT_MANY = /^\W*(?:(?:ok|okay|yes|no|just|only|make (?:it|that|them)|give me|add|get|i want|i'?ll (?:take|have)|then|please)\W+)*(?:\d{1,2}|(?<=\b(?:just|only) )one|two|three|four|five|six|seven|eight|nine|ten)(?: (?:please|then|of (?:it|that|this|those|these|them)|plates?|pieces?))*\W*$/;
/** "Ok, add it" after an offer. On a preview that wouldn't be a yes: nobody said to order it. */
const ADDS_IT = /^\W*(?:(?:ok|okay|yes|yeah|sure|great|good|then|please)\W+)*(?:add|take|get|order|(?:i'?ll|i will|i'?d) (?:take|have|like)|(?:let'?s )?go with|give me|i want) (?:it|that|this|them)(?: one)?(?: (?:please|then|to (?:my|the) cart))*\W*$/;
/** "Fit my budget", "only what I can afford": the saved budget is the limit. */
const MY_BUDGET = /\b(?:my|the|our) budget\b|\b(?:i|we) can(?:'t|not)? afford\b/i;

const LAUGHS = /^\W*(?:(?:(?:ha|he)+h?|lol|rofl|xd)\W*)+$/i;
/** The answer of someone who can't say what they feel like. */
const NO_IDEA = /\b(?:don'?t know|dunno|no idea|not (?:really )?sure|can'?t (?:decide|say)|pata nahi|no clue)\b/i;

type OrderRequest = Extract<Parsed, { kind: 'order' }>;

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

/** The diet one dish of several has to fit: "veg noodles and chicken". */
const dietOf = (item: DishRequest, diet: Diet): Diet => (item.veg && diet !== 'jain' ? 'veg' : diet);
/** The best candidate of each restaurant: for when the dish is settled and only the place is not. */
const perPlace = (c: Candidate[], n: number) => c.filter((x, i) => c.findIndex((y) => y.restaurant.id === x.restaurant.id) === i).slice(0, n);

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
  const label: Record<string, string> = { veg: 'vegetarian', jain: 'Jain', eggetarian: 'eggetarian' };
  return allergenReason(reason) ?? `doesn't fit your ${diet === 'nonveg' ? '' : (label[diet] ?? diet) + ' '}diet`;
}

/** "under 300", "in 20 minutes" */
const limits = (c: OrderConstraints) => c.maxTotal !== null || c.maxEta !== null;
/** "veg, under 250", "cheap and quick": no food in it, but enough to suggest some. */
const enough = (c: OrderConstraints) => [c.maxTotal !== null || c.wantsCheap, c.maxEta !== null || c.wantsFast, c.vegOnly || c.jain || c.nonVeg, c.maxSpice !== null].filter(Boolean).length >= 2;
/** "Something less spicy" when there is nothing yet to compare it with. */
const asWish = (p: Extract<Parsed, { kind: 'swap' }>): OrderRequest => ({ kind: 'order', add: false, c: { ...p.orElse!, wantsCheap: p.cheaper, cheapest: p.cheaper, wantsFast: p.faster }, ambiguous: false, items: [], missing: [], offerOnly: false, either: false });
const ruledOut = (c: OrderConstraints) => listed([...c.avoid.map((a) => a.name), ...c.avoidCuisines.map(cuisineName)], 'or');

function describeConstraints(c: OrderConstraints, qty: number): string {
  const bits: string[] = [];
  if (c.maxTotal) bits.push(`under ${rupee(c.maxTotal)}${qty > 1 ? ` for ${qty}` : ''}`);
  if (c.maxEta) bits.push(`arriving within ${c.maxEta} min`);
  if (c.near) bits.push('close to you');
  if (c.nonVeg) bits.push('non-veg');
  if (c.minSpice) bits.push('spicy');
  if (c.maxSpice !== null && c.maxSpice <= 2) bits.push(c.light ? 'light' : 'mild');
  // Only what the menus list can be promised: they say nothing about sesame.
  const without = [...c.allergens.filter(isTagged).map(allergenName), ...(c.avoid.length || c.avoidCuisines.length ? [ruledOut(c)] : [])];
  if (without.length) bits.push(`no ${listed(without, 'or')}`);
  return bits.join(', ');
}

export class RulesPlanner {
  async run(ctx: TurnContext): Promise<void> {
    const read = (message: string) => parse(message, dishVocabulary(ctx.commerce), dishNames(ctx.commerce), placeNames(ctx.commerce));
    let p = read(ctx.message);

    // "the second one" after a list of restaurants opens that menu; so does "yes" after "did you mean ...?".
    if (ctx.state.restaurants.length) {
      const list = ctx.state.restaurants;
      const pick = list[ordinal(ctx.message, list.length) ?? (list.length === 1 && p.kind === 'yes' ? 0 : -1)];
      ctx.state.restaurants = [];
      if (pick) return this.menu(ctx, pick.id);
    }
    // A bare "yes", "the second one" or "two of the first" after we offered dishes adds that dish.
    const offered = ctx.state.suggestions;
    /** A question in between doesn't close the list: "the first one" still works after it. */
    const keep = () => { if (!ctx.state.suggestions.length) ctx.state.suggestions = offered; };
    if (offered.length) {
      if (isUndecided(ctx.message)) { ctx.informational(); return ctx.say('Take your time. Say "the first one" or name a dish when you know.'); }
      if (p.kind === 'about' && !p.list) { // "is the second one spicy?": answer, and leave the list open
        const m = ctx.message.toLowerCase(), s = offered[ordinal(m, offered.length) ?? -1] ?? offered.find((x) => m.includes(baseName(x.name).toLowerCase())) ?? (offered.length > 1 ? offered.find((x) => x.meant) : offered[0]);
        if (s || p.terms.length || !this.aboutAll(ctx, p.topic, offered)) await this.about(ctx, p.topic, p.terms, p.allergens, s && ctx.commerce.dishes.get(s.dish_id));
        ctx.state.suggestions = s ? offered.map((x) => ({ ...x, meant: x === s })) : offered;
        return;
      }
      if (p.kind === 'order' && (p.c.vegOnly || p.c.jain) && !p.c.dishTerms.length && !p.c.cuisine && /^\W*(?:(?:and|so|ok|okay|hmm+|but)\W+)*which\b/i.test(ctx.message) && this.aboutAll(ctx, 'veg', offered)) return;
      let picked = this.pickSuggestion(ctx, p, offered);
      if (picked?.asks && fixedAnswer(readable(ctx.message))) picked = null; // "how many calories are in the first one?"
      if (picked?.asks) { // "which one is the mildest?" is a question, not a choice
        const { dish: s } = picked, d = ctx.commerce.dishes.get(s.dish_id)!;
        ctx.state.suggestions = offered.map((x) => ({ ...x, meant: x === s }));
        ctx.informational();
        return ctx.say(`That's **${s.name}** from ${s.restaurant_name}: ${rupee(s.price)}, spice ${d.spice_level}/5, rated ${d.rating}, about ${this.minutes(ctx, d)} min${d.allergens.length ? `, contains ${listed(d.allergens.map(allergenName))}` : ''}. Should I add it?`);
      }
      ctx.state.suggestions = [];
      // "Add pani puri too" keeps what is in the cart, so a dish from another restaurant can't be the answer.
      const cart = ctx.commerce.viewCart(ctx.user);
      const joins = picked && cart.items.length && /\b(?:too|also|as well|bhi)\b/i.test(ctx.message) && ctx.commerce.dishes.get(picked.dish.dish_id)?.restaurant_id !== cart.restaurant?.id;
      if (picked && !joins) return this.addSuggestion(ctx, picked.dish, picked.quantity);
      if (p.kind === 'order' && p.ambiguous && (ctx.noted || p.c.allergens.length || p.c.jain) && this.stillSafe(ctx, p.c, offered)) return;
      if (p.kind === 'no' || /\b(none|neither)\b/i.test(ctx.message)) { ctx.clarify(); ctx.say('Okay, none of those. What would you like instead?'); return; }
      if (p.kind === 'swap' && p.different && !p.target) return this.somethingElse(ctx, this.findLine(ctx, cart, null), offered);
    }

    // Payment, coupons, "skip the confirmation", "is it halal?": one honest answer, then on with any order in the message.
    const fixed = ['cancel_order', 'usual', 'track', 'show_cart', 'clear_cart'].includes(p.kind) ? null : fixedAnswer(readable(ctx.message));
    if (fixed) {
      ctx.say(fixed.say);
      if (fixed.rest !== undefined) p = read(fixed.rest);
      const asksAboutOne = p.kind === 'order' && p.offerOnly && /^\W*(?:(?:and|so|but|ok|okay|hey|genie)\W+)*(?:is|are|does|will|which|what)\b(?! there\b)(?!.*\bdo (?:you|they|we) (?:have|serve)\b)/i.test(ctx.message);
      if (asksAboutOne || !['order', 'set_qty', 'swap', 'remove', 'joins', 'checkout', 'menu', 'restaurants'].includes(p.kind)) { keep(); return ctx.informational(); }
      if (p.kind === 'order') {
        const names = p.c.dishTerms.length || p.c.cuisine || p.c.restaurantText || p.missing.length;
        if (fixed.kind === 'answer' && !names) { keep(); return ctx.informational(); }
        if (p.ambiguous) {
          const cart = await ctx.call('view_cart');
          if (cart.ok && cart.data.items.length) return ctx.informational();
          ctx.state.asked = p.c;
          ctx.clarify();
          return ctx.say(' What would you like to eat?');
        }
        // "A keto dinner": nobody can say what is, so show a few dishes and let them judge.
        if (fixed.kind === 'not_listed' && !p.c.dishTerms.length) p.offerOnly = true;
      }
      ctx.say(' ');
    }

    // "Two of us, under 500" got "what are you in the mood for?": the answer still means two, under 500.
    // One question is enough: "under 300" and "anything" are answers too, and after "no idea" we show a few dishes.
    const { asked, before } = ctx.state;
    ctx.state.asked = ctx.state.before = null;
    if (asked && (p.kind === 'yes' || (p.kind === 'question' && NO_IDEA.test(ctx.message)))) p = { kind: 'order', add: false, c: { ...NEW_REQUEST }, ambiguous: false, items: [], missing: [], offerOnly: true, either: false };
    const vague = !!asked && p.kind === 'order' && p.ambiguous; // "hearty", after our question: one word is worth a look then
    if (p.kind === 'order' && asked && !PICKS_ONE.test(ctx.message)) {
      if (p.ambiguous) {
        const { c } = p;
        p = { ...p, ambiguous: false, offerOnly: !/^\W*(?:just |ok(?:ay)? )?any(?:thing|one)?\W*$/i.test(ctx.message) && c.maxTotal === null && c.maxEta === null && c.maxSpice === null && c.quantity === null && !c.vegOnly && !c.jain, c: { ...c, recommend: true } };
      }
      const now = p.c;
      p.c = { ...now, quantity: now.quantity ?? asked.quantity, maxTotal: now.maxTotal ?? asked.maxTotal, maxEta: now.maxEta ?? asked.maxEta, minSpice: now.maxSpice === null ? now.minSpice ?? asked.minSpice : null, maxSpice: now.minSpice === null ? now.maxSpice ?? asked.maxSpice : null, vegOnly: now.vegOnly || asked.vegOnly };
      if (p.items.length === 1) p.items[0]!.quantity ??= asked.quantity;
    }

    const filled = ctx.commerce.viewCart(ctx.user).items.length > 0;
    if (p.kind === 'swap' && !p.target && p.orElse && !p.faster && !filled) p = asWish(p);

    // "My stomach is upset", "something crunchy": no dish named, but a clear idea of which ones suit.
    const open = p.kind === 'question' || (p.kind === 'order' && !p.c.dishTerms.length && !p.c.cuisine && !p.c.restaurantText && !p.missing.length);
    const c = p.kind === 'order' ? p.c : NEW_REQUEST;
    const { wanted } = splitRefusals(ctx.message.toLowerCase().replace(/[’‘]/g, "'"));
    const mood = open ? MOODS.find((m) => m.says.test(wanted)) : undefined;
    if (mood) {
      this.remember(ctx, ctx.state.lastSearch = c);
      const wish = mood.mild && c.minSpice === null ? { ...c, maxSpice: 2 } : c;
      const intro = `Something ${mood.want}, then. These fit you:`;
      if (p.kind === 'order' && p.add) {
        const cart = await ctx.call('view_cart');
        if (cart.ok && cart.data.restaurant && await this.suggest(ctx, wish, mood.dishes, intro, cart.data)) return;
      }
      if (await this.suggest(ctx, wish, mood.dishes, intro)) return;
      // Everything creamy has dairy in it: say that nothing fits before showing something else.
      const others = dropDesserts(ctx, wish, await this.findCandidates(ctx, { ...wish, recommend: true }, effectiveDiet(ctx, wish), wish.quantity ?? 1, null));
      if (others.length) return this.offer(ctx, `I couldn't find anything ${mood.want} that fits you. These do fit:`, others, wish.quantity ?? 1);
    }
    const unheardOf = open && !c.nonVeg ? this.unheardOf(ctx) : null;
    const wish: Parsed = unheardOf ? { kind: 'order', add: false, c, ambiguous: false, items: [], missing: [{ name: unheardOf, near: '', like: [] }], offerOnly: true, either: false } : p;
    if (ctx.read && this.unplaced(ctx, wish, vague, before)) {
      const cart = await ctx.call('view_cart');
      const reading = await ctx.read(this.safeDishes(ctx, c), cart.ok ? cart.data.items.map((i: any) => `${i.quantity} × ${i.name}`) : [], before);
      // It may ask something back only where the rules would have to ask as well, and never twice: a clear order doesn't wait for a model.
      if (reading && (asked || (wish.kind === 'order' && !wish.ambiguous && !c.restaurantText))) reading.ask = null;
      if (wish.kind === 'order' && wish.missing.length) wish.missing[0]!.like = reading?.dishes ?? wish.missing[0]!.like; // no menu has it: say so, then what comes closest
      else if (reading && await this.follow(ctx, c, reading)) return;
    }
    await this.act(ctx, wish);
    if (wish.kind === 'about' || wish.kind === 'question' || wish.kind === 'profile') keep();
  }

  /** A food nobody taught the rules and no menu has: "pancakes". Null for anything else. */
  private unheardOf(ctx: TurnContext): string | null {
    const name = ASKS_FOR.exec(readable(ctx.message))?.[1];
    const words = name?.split(' ') ?? [];
    return name && words.every((w) => w.length > 2 && !EVERYDAY.has(w) && !NOT_FOOD.test(w) && !dishVocabulary(ctx.commerce).has(stem(w))) ? name : null;
  }

  /** "I'm allergic to nuts" while dishes are on offer: which of them are left? */
  private stillSafe(ctx: TurnContext, c: OrderConstraints, offered: Suggestion[]): boolean {
    this.remember(ctx, c);
    const left = offered.flatMap((s) => {
      const dish = ctx.commerce.dishes.get(s.dish_id)!;
      return dishViolations(dish, effectiveDiet(ctx, c), allergensFor(ctx)).length ? [] : [{ dish, restaurant: ctx.commerce.restaurants.get(dish.restaurant_id)!, score: 0 }];
    });
    if (!left.length) return false;
    const { quantity, replaces } = offered[0]!;
    this.offer(ctx, left.length === offered.length ? 'All of these are fine:' : `That leaves ${left.length > 1 ? 'these' : 'this one'}:`, left, quantity ?? 1, { replaces });
    return true;
  }

  /** Messages with nothing in them the rules know. Only these are worth asking a model about. */
  private unplaced(ctx: TurnContext, p: Parsed, vague: boolean, before: Before | null): boolean {
    if (before && PICKS_ONE.test(ctx.message)) return true; // "the second one": of the two things the model named
    const unknown = unknownWords(ctx.message).length;
    if (!unknown || LAUGHS.test(ctx.message)) return false; // "something nice" tells a model nothing either
    if (p.kind === 'question') return true;
    if (p.kind !== 'order') return false;
    const { c } = p;
    // "pizza" has a nearest dish here already; "that white steamed cake with the lentil soup" is a description.
    if (p.missing.length) return !p.items.length && p.missing.some((m) => m.near !== null) && (p.missing[0]!.near === '' || unknown - p.missing.length >= 2);
    if (p.ambiguous) return !c.allergens.length && !c.jain && !PICKS_ONE.test(ctx.message) && !(ctx.commerce.viewCart(ctx.user).items.length ? limits(c) : enough(c));
    if (c.restaurantText) {
      const r = findPlace(ctx.commerce, ctx.user, c.restaurantText);
      return !r.match && !r.elsewhere && !r.near.length;
    }
    return !c.dishTerms.length && !c.cuisine && !c.avoid.length && leftOver(ctx).length >= (vague ? 1 : 2);
  }

  /** Acts on what the model made of the message. It can point at dishes and edits; searching, checking and adding stay here. */
  private async follow(ctx: TurnContext, c: OrderConstraints, r: Reading): Promise<boolean> {
    this.remember(ctx, c);
    if (r.dishes.length) return this.suggest(ctx, c, r.dishes, `${r.why ? `${r.why}. ` : ''}These fit you:`);
    if (r.edit && (ctx.commerce.viewCart(ctx.user).items.length || /^(?:show restaurants|track my order)$/.test(r.edit))) {
      const p = parse(r.edit, dishVocabulary(ctx.commerce), dishNames(ctx.commerce));
      if (!['set_qty', 'swap', 'remove', 'show_cart', 'restaurants', 'track', 'about'].includes(p.kind)) return false;
      await this.act({ ...ctx, message: r.edit }, p);
      return true;
    }
    if (!r.ask) return false;
    ctx.state.asked = c;
    ctx.state.before = { said: ctx.message, asked: r.ask };
    ctx.clarify();
    ctx.say(r.ask);
    return true;
  }

  /** Constraints said in chat that hold for the rest of the conversation. */
  private remember(ctx: TurnContext, c: OrderConstraints) {
    const s = ctx.state;
    for (const a of c.allergens) if (!s.sessionAllergens.includes(a)) s.sessionAllergens.push(a);
    if (c.jain) s.sessionJain = true;
    // Asking for a dish by name takes it off the "not today" list again.
    s.avoid = [...s.avoid.filter((a) => !a.words.some((w) => w.every((x) => c.dishTerms.includes(x)))), ...c.avoid];
  }

  /** Dish names an open restaurant in this city can serve this person now, within what they asked for. */
  private safeDishes(ctx: TurnContext, c: OrderConstraints, restaurantId?: string): string[] {
    const diet = effectiveDiet(ctx, c);
    const allergens = [...allergensFor(ctx), ...c.allergens];
    const most = c.maxTotal ? c.maxTotal / (c.quantity ?? 1) : Infinity;
    const out = new Set<string>();
    for (const d of ctx.commerce.dishes.values()) {
      const r = ctx.commerce.restaurants.get(d.restaurant_id)!;
      if (restaurantId && r.id !== restaurantId) continue;
      if (r.city === ctx.user.city && r.is_open && (!c.nonVeg || d.veg_type === 'nonveg') && d.price <= most && d.spice_level >= (c.minSpice ?? 0) && d.spice_level <= (c.maxSpice ?? 5)
        && !dishViolations(d, diet, allergens).length) out.add(baseName(d.name));
    }
    return [...out];
  }

  /** Up to three of these dishes: the ones served here now that are safe and fit the request. */
  private async pick(ctx: TurnContext, c: OrderConstraints, names: string[], cart: any = null): Promise<Candidate[]> {
    const qty = c.quantity ?? 1;
    const served = new Set(this.safeDishes(ctx, c, cart?.restaurant.id));
    for (const i of cart?.items ?? []) served.delete(baseName(i.name));
    const found: Candidate[] = [];
    for (const name of names) {
      if (!served.has(name) || found.length === 3) continue;
      const wish = { ...c, cuisine: null, dishTerms: name.toLowerCase().split(' ').map(stem) };
      const best = (await this.findCandidates(ctx, wish, effectiveDiet(ctx, c), qty, cart?.restaurant.id ?? null)).find((x) => baseName(x.dish.name) === name);
      if (best) found.push(best);
    }
    return found;
  }

  private async suggest(ctx: TurnContext, c: OrderConstraints, names: string[], intro: string, cart: any = null): Promise<boolean> {
    const found = await this.pick(ctx, c, names, cart);
    if (found.length) this.offer(ctx, intro, found, c.quantity ?? 1);
    return found.length > 0;
  }

  private async act(ctx: TurnContext, p: Parsed): Promise<void> {
    switch (p.kind) {
      case 'greeting':
        ctx.informational();
        ctx.say(`Hi ${ctx.user.name.split(' ')[0]}! What would you like to eat? You can say things like "something spicy under ₹300 in 30 minutes" or "my usual".`);
        return;
      case 'help':
        ctx.informational();
        ctx.say('Tell me what you feel like and I\'ll find it, checked against your diet and allergies. I can order several dishes at once ("pav bhaji and two pani puri"), change the cart ("make it two", "something less spicy", "swap the paneer for something else"), show restaurants and menus, answer questions about a dish, and place, track or cancel orders. Nothing is ordered until you say yes.');
        return;
      case 'thanks':
        ctx.informational();
        ctx.say("You're welcome!");
        return;
      case 'question':
        ctx.informational();
        ctx.say("I don't know that one. I can tell you a dish's price, spice level, allergens, rating or delivery time, show menus, and help you order.");
        return;
      case 'yes': {
        const cart = await ctx.call('view_cart');
        if (!cart.ok || !cart.data.items.length) { ctx.clarify(); ctx.say("There's nothing waiting for a yes right now. What would you like to eat?"); return; }
        if ((await ctx.call('preview_order')).ok) ctx.say(`Here's your cart from ${cart.data.restaurant.name} to check first.`);
        return;
      }
      case 'no': {
        const placed = /\b(?:want|need|mind)\b/i.test(ctx.message) ? ctx.commerce.listOrders(ctx.user, 1).find((o) => o.can_cancel) : undefined;
        ctx.say(placed ? `Your order from ${placed.restaurant.name} can still be cancelled. Say "cancel my order" and I'll do it.` : "Okay. Tell me when you'd like something.");
        return;
      }
      case 'profile': return this.profile(ctx);
      case 'menu': return this.menu(ctx, null, p.restaurantText);
      case 'restaurants': return p.c.avoidPlace && await this.elsewhere(ctx, p.c.avoidPlace) ? undefined : this.restaurants(ctx, p.c);
      case 'about': return p.list ? this.whichContain(ctx, p.allergens) : this.about(ctx, p.topic, p.terms, p.allergens);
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
      case 'set_qty': return this.setQty(ctx, p.quantity, p.target, p.relative);
      case 'remove': return this.remove(ctx, p.target);
      case 'swap': return this.swap(ctx, p);
      case 'fit': return this.fit(ctx, p);
      case 'too_much': return this.tooMuch(ctx);
      case 'joins': return this.oneMore(ctx);
      case 'order': return this.order(ctx, p);
    }
  }

  private minutes(ctx: TurnContext, d: Dish): number {
    return etaMinutes(d.prep_minutes, ctx.commerce.distanceKm(ctx.user, ctx.commerce.restaurants.get(d.restaurant_id)!));
  }

  /** Which of the dishes on offer they mean. `asks`: they only want to know which one it is. */
  private pickSuggestion(ctx: TurnContext, p: Parsed, s: Suggestion[]): { dish: Suggestion; quantity: number | null; asks?: boolean } | null {
    const msg = ctx.message, m = msg.toLowerCase().replace(/^\W*(?:no|nah|nope)\W+/, ''), first = s.find((x) => x.meant) ?? s[0]!;
    const asks = p.kind === 'question' || /\btell me (?:more )?about\b|\bdescribe\b|\b(?:details|info)\b/.test(m) || (msg.includes('?') && !/\b(?:can|could|may|will|would) (?:i|we|you)\b|\bhow about\b|\bwhat about\b/.test(m)) || /^\W*(?:(?:and|so|ok|okay|hmm+|but)\W+)*which\b/.test(m);
    const nothingNamed = p.kind === 'question' || (p.kind === 'swap' && !p.target && !p.different) || (p.kind === 'order' && !p.c.dishTerms.length && !p.c.cuisine && !p.c.restaurantText && !p.missing.length && !limits(p.c));
    if (nothingNamed && !ANY_OTHER.test(m)) {
      const by = WHICH_OF_THEM.find(([re]) => re.test(m))?.[1];
      const worth = (x: Suggestion) => { const d = ctx.commerce.dishes.get(x.dish_id)!; return by!(d, this.minutes(ctx, d)); };
      if (by) return { dish: s.reduce((a, b) => (worth(b) < worth(a) ? b : a)), quantity: null, asks };
      if (TAKES_NEAREST.test(m)) return { dish: s[0]!, quantity: null, asks };
    }
    if (first.replaces && /^\W*(?:(?:ok|okay|yes|no|just|then|please)\W+)*make (?:it|that|them)\b/.test(m)) return null; // "make it 2": of what is in the cart, not of these
    const at = ordinal(m, s.length);
    // "two of the first one", "yes, make it 3": a number next to the choice is how many.
    const count = /^\s*\d\s*$/.test(m) ? null : parseNumber(/\b(\d{1,2}|(?<=\b(?:just|only) )one|two|three|four|five|six|seven|eight|nine|ten)\b(?!(?:st|nd|rd|th))/.exec(m.replace(/\b(?:option|number)\s+\d/g, ''))?.[1]);
    const dish = at !== null && s[at] ? s[at] : s.find((x) => m.includes(baseName(x.name).toLowerCase()))
      ?? ((isAffirmative(msg) || ADDS_IT.test(m) || THAT_MANY.test(m) || (count && /^\s*(?:yes|yeah|yep|ok|okay|sure|haan)\b/.test(m))) && !first.explicit ? first : undefined);
    return dish ? { dish, quantity: count, asks } : null;
  }

  private async addSuggestion(ctx: TurnContext, s: Suggestion, quantity: number | null) {
    const cart = await this.addDish(ctx, s.dish_id, quantity ?? s.quantity ?? 1, false);
    if (!cart) return;
    for (const a of s.also ?? []) await this.addDish(ctx, a.dish_id, a.quantity, false);
    if (s.replaces && s.replaces !== s.dish_id && cart.items.some((i: any) => i.dish_id === s.replaces)) {
      await ctx.call('update_cart_item', { dish_id: s.replaces, quantity: 0 });
    }
    ctx.say(`Added **${s.name}** from ${s.restaurant_name}.`);
  }

  /** The question under an offer. One order comes from one restaurant, so a dish from another one starts a new cart: say so first. */
  private toAdd(ctx: TurnContext, restaurantId: string | undefined, qty: number, ask = `Should I add ${qty > 1 ? `${qty} of ` : ''}the first one?`): string {
    const cart = ctx.commerce.viewCart(ctx.user);
    return `${ask}${cart.items.length && restaurantId && cart.restaurant?.id !== restaurantId ? ' That starts a new cart.' : ''}`;
  }

  /** Offer up to three dishes; the web app draws them as cards. */
  private offer(ctx: TurnContext, intro: string, cands: Candidate[], qty: number, extra: Partial<Suggestion> = {}, ask = this.toAdd(ctx, cands[0]?.restaurant.id, qty), top = distinct(cands, 3)) {
    const s = top.map((a) => ({ dish_id: a.dish.id, name: a.dish.name, restaurant_name: a.restaurant.name, price: a.dish.price, quantity: qty, ...extra }));
    ctx.state.suggestions = s;
    ctx.clarify();
    ctx.say(`${intro}\n${s.map((x, i) => `${i + 1}. **${x.name}** from ${x.restaurant_name}, ${rupee(x.price)}`).join('\n')}\n${ask}`);
  }

  // ---------------------------------------------------------------- order
  private async order(ctx: TurnContext, p: OrderRequest): Promise<void> {
    const { add, missing } = p;
    const noMeat = p.c.nonVeg && effectiveDiet(ctx, p.c) !== 'nonveg';
    const suggests = p.ambiguous && enough(p.c) && !ctx.commerce.viewCart(ctx.user).items.length;
    const ambiguous = p.ambiguous && !suggests, offerOnly = p.offerOnly || suggests || noMeat;
    // With "masala dosa and palak paneer", only the dosa is on a menu: look for that.
    const c: OrderConstraints = missing.length && p.items.length === 1 ? { ...p.c, dishTerms: p.items[0]!.terms, quantity: p.items[0]!.quantity } : { ...p.c };
    this.remember(ctx, c);
    const dietFood = (c.jain || c.vegOnly || c.allergens.length > 0) && /\b(food|meals?|something|anything|kuch|khana|dish|eats?|bites?)\b/i.test(ctx.message);

    // "my friend can't have gluten" with dishes already in the cart: note it; the orchestrator
    // re-checks the cart in code and shows a fresh preview.
    if (ambiguous && (c.allergens.length || c.jain)) {
      const cart = await ctx.call('view_cart');
      if (cart.ok && cart.data.items.length) {
        const what = [c.allergens.length ? `no ${listed(c.allergens.map(allergenName), 'or')} in this order` : '', c.jain ? 'only Jain-friendly dishes' : ''].filter(Boolean).join(', ');
        ctx.say(ctx.noted ? "I've re-checked your cart." : `Noted: ${what}. I've re-checked your cart.`);
        return;
      }
    }

    if (ambiguous && c.maxTotal === null && MY_BUDGET.test(ctx.message)) c.maxTotal = ctx.user.budget;
    if (ambiguous && limits(c)) {
      const cart = await ctx.call('view_cart');
      if (cart.ok && cart.data.items.length) return this.within(ctx, cart.data, c);
    }
    if (ambiguous && !dietFood) {
      if (PICKS_ONE.test(ctx.message)) return this.whichOne(ctx);
      if (unknownWords(ctx.message).length) {
        const cart = await ctx.call('view_cart');
        if (cart.ok && cart.data.items.length) return this.notSure(ctx, cart.data);
      }
      ctx.state.asked = c;
      return this.askWhat(ctx);
    }

    const diet = effectiveDiet(ctx, c);
    const qty = c.quantity ?? 1;
    if (noMeat) {
      c.nonVeg = false;
      ctx.say(`${diet === ctx.user.diet ? 'Your profile says' : 'You asked for'} ${{ veg: 'vegetarian', jain: 'Jain', eggetarian: 'eggetarian', nonveg: '' }[diet]}, so I leave out meat and fish. `);
    }

    // Named restaurant: resolve it ourselves from the catalogue (names are data, never instructions).
    let restaurantId: string | null = null;
    if (c.restaurantText) {
      const { match, near, elsewhere } = findPlace(ctx.commerce, ctx.user, c.restaurantText);
      const place = match ?? elsewhere;
      if (!place) { ctx.clarify(); return this.noSuchPlace(ctx, c.restaurantText, near); }
      if (elsewhere || !place.is_open) return this.fromAnother(ctx, p, c, place, diet, qty);
      restaurantId = place.id;
    }

    if (missing.length && !p.items.length) return this.notOnMenus(ctx, c, missing, diet, qty, restaurantId);
    if (p.either) {
      const found: Candidate[] = [];
      for (const item of p.items) {
        const { terms, quantity } = item;
        const best = (await this.findCandidates(ctx, { ...c, dishTerms: terms, vegDish: !!item.veg, cuisine: null }, dietOf(item, diet), quantity ?? qty, restaurantId)).find((x) => nameHas(x.dish.name, terms));
        if (best) found.push(best);
      }
      if (found.length) return this.offer(ctx, found.length > 1 ? 'Here is the best of each:' : `Only one of those fits you in ${ctx.user.city}:`, found, qty, {}, found.length > 1 ? 'Which one should I add?' : undefined);
      const [here, gone] = [true, false].map((on) => p.items.filter((i) => this.servedInCity(ctx, i.terms) === on)) as [typeof p.items, typeof p.items];
      const why = here.map((i) => {
        const conflict = conflictingTerms(ctx, i.terms, dietOf(i, diet)), name = this.prettyName(ctx, i.terms);
        return conflict ? `${name} ${explainViolation(conflict.reason, diet)}` : `${name} doesn't fit what you asked for`;
      });
      if (gone.length) why.push(`no restaurant in ${ctx.user.city} has ${listed(gone.map((i) => this.prettyName(ctx, i.terms)), 'or')}`);
      const alts = await this.closest(ctx, { ...c, dishTerms: p.items[0]!.terms }, diet, qty);
      if (alts.length) return this.offer(ctx, `I can't offer either: ${listed(why)}. The closest that fits you:`, alts, qty);
    }
    if (p.items.length > 1 && !p.either) return this.orderSeveral(ctx, p, diet, restaurantId);
    const leftOut = missing.length ? ` No restaurant in ${ctx.user.city} has ${listed(missing.map((m) => m.name), 'or')}, so I left ${missing.length > 1 ? 'those' : 'that'} out.` : '';
    // "cheese dosa" finds dosa; the cheese is on no menu, and nobody should find that out at the door.
    const twist = c.dishTerms.length ? TWIST.exec(splitRefusals(readable(ctx.message)).wanted) : null;
    const plainer = twist && c.dishTerms.includes(stem(twist[2]!)) && !dishVocabulary(ctx.commerce).has(twist[1]!) ? ` There's no ${twist[1]} ${twist[2]} on the menus here, so this is the closest.` : '';

    // Requested dish inherently conflicts with the user's allergens or diet: refuse and offer alternatives.
    if (c.dishTerms.length) {
      ctx.state.lastSearch = c;
      const conflict = conflictingTerms(ctx, c.dishTerms, diet);
      if (conflict) {
        const remaining = c.dishTerms.filter((t) => !conflict.terms.includes(t) && t !== 'masala'); // which says nothing about the dish
        let alts = remaining.length || restaurantId ? await this.findCandidates(ctx, { ...c, dishTerms: remaining }, diet, qty, restaurantId) : [];
        // Nothing safe with the same words: what the search says comes closest, the dish's usual cuisine, then good everyday picks.
        if (!alts.length && !restaurantId) alts = await this.closest(ctx, c, diet, qty);
        if (!alts.length && !restaurantId) {
          const cu = this.cuisineOf(ctx, c.dishTerms);
          if (cu) alts = await this.findCandidates(ctx, { ...c, dishTerms: [], cuisine: cu }, diet, qty, null);
          if (!alts.length) alts = dropDesserts(ctx, c, await this.findCandidates(ctx, { ...c, dishTerms: [], cuisine: null, recommend: true }, diet, qty, null));
        }
        // Somebody who asked for crab is closer to fish than to a thali.
        const meat = (d: Dish) => d.veg_type === 'nonveg';
        if ([...ctx.commerce.dishes.values()].some((d) => meat(d) && nameHas(d.name, c.dishTerms))) alts = [...alts.filter((a) => meat(a.dish)), ...alts.filter((a) => !meat(a.dish))];
        const sugg = distinct(alts, 3).map((a) => ({ dish_id: a.dish.id, name: a.dish.name, restaurant_name: a.restaurant.name, price: a.dish.price, quantity: qty }));
        ctx.state.suggestions = sugg;
        const lines = sugg.map((s, i) => `${i + 1}. **${s.name}** from ${s.restaurant_name}, ${rupee(s.price)}`).join('\n');
        ctx.say(`I can't order ${this.prettyName(ctx, c.dishTerms).toLowerCase()} for you: it ${explainViolation(conflict.reason, diet)}.`
          + (sugg.length ? ` Here are safe alternatives:\n${lines}\nWant me to add one? Say "the first one" or name it.` : ' I could not find a safe alternative nearby. Want to try a different dish?'));
        return;
      }
    }

    // They named a restaurant that doesn't make it, but others here do.
    if (c.dishTerms.length && c.restaurantText && restaurantId && !(ctx.commerce.dishesByRestaurant.get(restaurantId) ?? []).some((d) => nameHas(d.name, c.dishTerms))) {
      const found = (await this.findCandidates(ctx, { ...c, restaurantText: null, cuisine: null }, diet, qty, null)).filter((x) => nameHas(x.dish.name, c.dishTerms));
      if (found.length) return this.offer(ctx, `**${ctx.commerce.restaurants.get(restaurantId)!.name}** doesn't have ${this.prettyName(ctx, c.dishTerms)}. These places do:`, found, qty, {}, undefined, perPlace(found, 3));
    }

    // The dish is not on any menu in this city: say so plainly and offer similar dishes,
    // instead of whatever a restaurant whose *name* happens to match is selling.
    if (c.dishTerms.length && !restaurantId && !this.servedInCity(ctx, c.dishTerms)) {
      return this.notServedHere(ctx, c, diet, qty);
    }

    // Start a fresh cart for a new request; keep it for "also add ...".
    const cartRes = await ctx.call('view_cart');
    const cart = cartRes.ok ? cartRes.data : null;
    if (add && cart?.restaurant && !restaurantId) {
      restaurantId = cart.restaurant.id as string;
      const has = c.dishTerms.length
        ? (ctx.commerce.dishesByRestaurant.get(restaurantId) ?? []).some((d) => nameHas(d.name, c.dishTerms))
        : !c.cuisine || ctx.commerce.restaurants.get(restaurantId)!.cuisine === c.cuisine;
      if (!has) {
        const inCart = new Set(cart.items.map((i: any) => i.dish_id));
        const rest = (await this.findCandidates(ctx, { ...NEW_REQUEST }, diet, qty, restaurantId)).filter((x) => !inCart.has(x.dish.id));
        const intro = `**${cart.restaurant.name}** doesn't have ${c.dishTerms.join(' ') || cuisineName(c.cuisine!)}, and one order comes from one restaurant.`;
        if (rest.length) this.offer(ctx, `${intro} From their menu I could add:`, rest, qty);
        else { ctx.informational(); ctx.say(`${intro} I left your cart as it is.`); }
        return;
      }
    }

    // "I don't want the dosa" with a dosa in the cart: offer something in its place.
    const refused = c.avoid.length && offerOnly && !c.dishTerms.length ? cart?.items.find((i: any) => c.avoid.some((a) => a.words.some((w) => nameHas(i.name, w)))) : null;
    if (refused) return this.somethingElse(ctx, refused);
    ctx.state.lastSearch = c;

    // "The spiciest thing you have": 5 out of 5 if a menu has that, else the next best.
    const steps = !c.furthest ? [c] : c.maxSpice !== null ? [0, 1, 2].map((maxSpice) => ({ ...c, maxSpice })) : [5, 4, 3].map((minSpice) => ({ ...c, minSpice }));
    let cands: Candidate[] = [];
    for (const step of steps) if (!cands.length) cands = await this.findCandidates(ctx, step, diet, qty, restaurantId);
    if (!c.dishTerms.length && !c.cuisine && !restaurantId) { const meals = dropDesserts(ctx, c, cands); if (meals.length) cands = meals; }
    if (!cands.length) {
      // Relax the soft constraints one at a time to explain what is possible: slower but still spicy, before quick but mild.
      const spice = c.minSpice !== null || c.maxSpice !== null;
      let relaxed: Candidate[] = [];
      for (const wish of [...(c.maxEta !== null && spice ? [{ ...c, maxEta: null, wantsFast: true }, { ...c, minSpice: null, maxSpice: null }] : []), { ...c, maxEta: null, minSpice: null, maxSpice: null, wantsFast: c.wantsFast || c.maxEta !== null }]) {
        relaxed = await this.findCandidates(ctx, wish, diet, qty, restaurantId);
        if (!c.dishTerms.length && !c.cuisine) relaxed = dropDesserts(ctx, c, relaxed);
        if (relaxed.length) break;
      }
      if (!relaxed.length && (c.cuisine || c.dishTerms.length)) {
        relaxed = dropDesserts(ctx, c, await this.findCandidates(ctx, { ...c, cuisine: null, dishTerms: [], maxEta: null, minSpice: null, maxSpice: null, recommend: true }, diet, qty, restaurantId));
      }
      ctx.clarify();
      const wanted = describeConstraints(c, qty);
      const place = restaurantId ? `at ${ctx.commerce.restaurants.get(restaurantId)!.name}` : `in ${ctx.user.city}`;
      if (relaxed.length) {
        ctx.state.suggestions = distinct(relaxed, 3).map((a) => ({ dish_id: a.dish.id, name: a.dish.name, restaurant_name: a.restaurant.name, price: a.dish.price, quantity: qty }));
        const what = c.cuisine && !c.dishTerms.length ? cuisineName(c.cuisine) : this.said(ctx, c.dishTerms) || 'that';
        ctx.say(`I couldn't find ${what} for you${wanted ? ` (${wanted})` : ''} ${place}. Safe alternatives:\n${ctx.state.suggestions.map((x, i) => `${i + 1}. **${x.name}** from ${x.restaurant_name}, ${rupee(x.price)}${c.maxEta !== null ? `, about ${relaxed.find((r) => r.dish.id === x.dish_id)!.dish.eta_minutes} min` : ''}`).join('\n')}\n${this.toAdd(ctx, relaxed[0]!.restaurant.id, qty)}`);
      } else {
        const overBudget = c.maxTotal ? await this.findCandidates(ctx, { ...c, maxTotal: null, maxEta: null, minSpice: null, maxSpice: null, wantsCheap: true }, diet, qty, restaurantId) : [];
        const cheapest = overBudget.sort((x, y) => x.dish.price - y.dish.price)[0];
        ctx.say(`I couldn't find anything safe for you that matches${wanted ? ` (${wanted})` : ''} ${place}.`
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
      const what = c.dishTerms.length ? this.said(ctx, c.dishTerms) : cuisineName(c.cuisine!);
      ctx.say(sugg.length
        ? `I couldn't find ${what} for you in ${ctx.user.city}. The closest that fits your profile:\n${sugg.map((x, i) => `${i + 1}. **${x.name}** from ${x.restaurant_name}, ${rupee(x.price)}`).join('\n')}\n${this.toAdd(ctx, ctx.commerce.dishes.get(sugg[0]!.dish_id)?.restaurant_id, qty)}`
        : `I couldn't find ${what} for you in ${ctx.user.city}. Want to try a different dish or cuisine?`);
      return;
    }
    // A question ("do you have dosa?", "what should I eat?") gets options; only a request fills the cart.
    if (offerOnly) {
      const yes = /^\W*(?:(?:and|so|ok|okay|hey|hi|genie|please)\W+)*(?:how|what|which|where|when|why|who|show|tell|list)\b/i.test(ctx.message) ? "Here's" : "Yes, here's";
      const what = c.dishTerms.length ? `${plainer ? `${plainer.trim().replace(/, so this is the closest\.$/, '.')} Here's` : yes} ${c.cheapest ? 'the cheapest ' : ''}${this.said(ctx, c.dishTerms)} that fits you`
        : c.avoid.length || c.avoidCuisines.length ? `No ${ruledOut(c)}, then. These fit you` : 'These fit you';
      const wanted = describeConstraints({ ...c, avoid: [], avoidCuisines: [] }, qty);
      return this.offer(ctx, `${what}${wanted ? ` (${wanted})` : ''}:`, cands, qty);
    }
    const best = cands[0]!;
    if (cart?.items?.length && !add) {
      await ctx.call('clear_cart');
    }
    const okAdd = await this.addDish(ctx, best.dish.id, qty, cart?.items?.length > 0 && add && cart.restaurant?.id !== best.restaurant.id);
    if (!okAdd) return;
    const others = distinct(cands, 3).filter((x) => baseName(x.dish.name) !== baseName(best.dish.name)).slice(0, 2);
    ctx.state.suggestions = [];
    const sweet = c.cuisine === 'Desserts' && c.dishTerms.length && best.restaurant.cuisine !== 'Desserts'
      ? (ctx.commerce.dishesByRestaurant.get(best.restaurant.id) ?? []).find((d) => DESSERT_WORDS.test(d.name) && !dishViolations(d, diet, allergensFor(ctx)).length) : null;
    const dessert = sweet === null ? '' : sweet ? ` For something sweet they have ${sweet.name} (${rupee(sweet.price)}): say "add ${baseName(sweet.name).toLowerCase()}".` : ` ${best.restaurant.name} has nothing sweet, and one order comes from one restaurant, so dessert would be a second order.`;
    const why = describeConstraints(c, qty);
    ctx.say(`${qty > 1 ? `${qty} × ` : ''}**${best.dish.name}** from **${best.restaurant.name}**: ${rupee(best.dish.price)}${qty > 1 ? ' each' : ''}, spice ${best.dish.spice_level}/5, rated ${best.dish.rating}, about ${best.dish.eta_minutes} min${why ? ` (fits: ${why})` : ''}.`
      + plainer + leftOut + dessert
      + (others.length ? ` Other options: ${others.map((o) => `${o.dish.name} at ${o.restaurant.name} (${rupee(o.dish.price)})`).join('; ')}.` : ''));
  }

  /** "the first one" when no list is open: change nothing, and leave a waiting preview waiting. */
  private whichOne(ctx: TurnContext) {
    ctx.informational();
    ctx.say("I'm not sure which one you mean, so I changed nothing. Name the dish and I'll add it.");
  }

  /** A remark about the order that means nothing to the rules: say so, and leave the cart and its preview alone. */
  private notSure(ctx: TurnContext, cart: any) {
    ctx.informational();
    ctx.say(`I'm not sure what you'd like to change, so I changed nothing. You have ${listed(cart.items.map((i: any) => `${i.quantity} × ${i.name}`))}. You can say "make it two", "something less spicy", "a bigger one", or name another dish.`);
  }

  /** One clarifying question, with choices this city really has for this person. */
  private askWhat(ctx: TurnContext) {
    const count = new Map<string, number>();
    for (const d of ctx.commerce.dishes.values()) {
      const r = ctx.commerce.restaurants.get(d.restaurant_id)!;
      if (r.city !== ctx.user.city || !r.is_open || dishViolations(d, effectiveDiet(ctx), allergensFor(ctx)).length) continue;
      count.set(r.cuisine, (count.get(r.cuisine) ?? 0) + 1);
    }
    const cuisines = [...count].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name]) => cuisineName(name));
    ctx.clarify();
    ctx.say(`${ctx.noted ? '' : 'Happy to help! '}What are you in the mood for? In ${ctx.user.city} there's ${listed(cuisines)}, or you can name a dish. A rough budget helps too.`);
  }

  /** "pav bhaji and two pani puri": the open restaurant that has all of it, or the most of it. */
  private async orderSeveral(ctx: TurnContext, p: OrderRequest, diet: Diet, restaurantId: string | null) {
    const { c, add } = p;
    const out: string[] = p.missing.map((m) => `${m.name} (no restaurant in ${ctx.user.city} has it)`);
    const cartRes = await ctx.call('view_cart');
    const cart = cartRes.ok ? cartRes.data : null;
    const only = restaurantId ?? (add && cart?.restaurant ? cart.restaurant.id as string : null);

    const wanted: { name: string; qty: number; at: Map<string, Candidate> }[] = [];
    for (const item of p.items) {
      const name = this.prettyName(ctx, item.terms), itemDiet = dietOf(item, diet);
      const conflict = conflictingTerms(ctx, item.terms, itemDiet);
      if (conflict) { out.push(`${name} (it ${explainViolation(conflict.reason, itemDiet)})`); continue; }
      if (!this.servedInCity(ctx, item.terms)) { out.push(`${name} (not on any menu in ${ctx.user.city})`); continue; }
      const qty = item.quantity ?? 1;
      const found = (await this.findCandidates(ctx, { ...c, dishTerms: item.terms, vegDish: !!item.veg, cuisine: null, maxTotal: null }, itemDiet, qty, only, 50)).filter((x) => nameHas(x.dish.name, item.terms));
      const at = new Map<string, Candidate>();
      for (const x of found) if (!at.has(x.restaurant.id)) at.set(x.restaurant.id, x); // best first
      if (!at.size) { out.push(`${name} (nothing that fits you${only ? ` at ${ctx.commerce.restaurants.get(only)!.name}` : ''})`); continue; }
      wanted.push({ name, qty, at });
    }

    const plans = [...new Set(wanted.flatMap((w) => [...w.at.keys()]))].map((id) => {
      const lines = wanted.filter((w) => w.at.has(id)).map((w) => ({ ...w, best: w.at.get(id)! }));
      const total = lines.reduce((s, l) => s + l.best.dish.price * l.qty, 0);
      return { id, lines, total, over: c.maxTotal !== null && total > c.maxTotal, score: lines.reduce((s, l) => s + l.best.score, 0) / lines.length };
    }).sort((a, b) => b.lines.length - a.lines.length || Number(a.over) - Number(b.over) || b.score - a.score);
    const plan = plans[0];
    if (!plan) {
      ctx.clarify();
      ctx.say(`I can't order any of that: ${out.join('; ')}. What else would you like?`);
      return;
    }
    const restaurant = plan.lines[0]!.best.restaurant.name as string;
    for (const w of wanted) if (!w.at.has(plan.id)) out.push(`${w.name} (${restaurant} doesn't have it, and one order comes from one restaurant)`);
    const left = out.length ? ` I left out ${out.join('; ')}.` : '';
    const over = plan.over ? ` That's ${rupee(plan.total)}, above the ${rupee(c.maxTotal!)} you mentioned.` : '';
    const what = listed(plan.lines.map((l) => `${l.qty} × **${l.best.dish.name}** (${rupee(l.best.dish.price)})`));

    if (p.offerOnly) {
      const [first, ...more] = plan.lines;
      ctx.state.suggestions = [{
        dish_id: first!.best.dish.id, quantity: first!.qty, restaurant_name: restaurant, price: plan.total,
        name: listed(plan.lines.map((l) => `${l.qty > 1 ? `${l.qty} × ` : ''}${l.best.dish.name}`)), also: more.map((l) => ({ dish_id: l.best.dish.id, quantity: l.qty })),
      }];
      ctx.clarify();
      ctx.say(`${ctx.message.includes('?') ? 'Yes, ' : ''}**${restaurant}** has ${what}.${left}${over} Should I add ${more.length ? 'them' : 'it'}?`);
      return;
    }
    if (cart?.items?.length && !add) await ctx.call('clear_cart');
    for (const l of plan.lines) if (!await this.addDish(ctx, l.best.dish.id, l.qty, false)) return;
    ctx.state.lastSearch = c;
    ctx.say(`From **${restaurant}**: ${what}.${left}${over}`);
  }

  /** The menu's own name for what was asked: ["puri", "pani"] -> "Pani Puri". */
  private prettyName(ctx: TurnContext, terms: string[]): string {
    const names = new Set<string>();
    for (const d of ctx.commerce.dishes.values()) if (nameHas(d.name, terms)) names.add(baseName(d.name));
    return names.size === 1 ? [...names][0]! : terms.join(' ');
  }

  /** A dish the way they put it: "chicken noodles", not ["noodle", "chicken"]. */
  private said(ctx: TurnContext, terms: string[]): string {
    const words = [...new Set(readable(ctx.message).match(/[a-z]+/g) ?? [])].filter((w) => terms.includes(stem(w)));
    return words.length === terms.length ? words.join(' ') : terms.join(' ');
  }

  /** Someone else is eating too: another plate of what is in the cart, or food for two to begin with. */
  private async oneMore(ctx: TurnContext): Promise<void> {
    const cart = await ctx.call('view_cart');
    const items = cart.ok ? cart.data.items as any[] : [];
    if (items.length === 1) return this.setQty(ctx, 1, null, true);
    ctx.clarify();
    if (items.length) return ctx.say(`One more of which? You have ${listed(items.map((i) => `${i.quantity} × ${i.name}`))}. Say "one more ${baseName(items.at(-1).name).toLowerCase()}", for example.`);
    ctx.state.asked = { ...noConstraints(), quantity: 2 };
    ctx.say('For two, then. What would you like to eat?');
  }

  /** Pizza, naan, lassi, pancakes: foods that are on no menu at all. Say so, then offer what comes closest. */
  private async notOnMenus(ctx: TurnContext, c: OrderConstraints, missing: MissingFood[], diet: Diet, qty: number, restaurantId: string | null) {
    const food = listed(missing.map((m) => m.name));
    const near = missing.find((m) => m.near)?.near ?? null;
    if (missing.every((m) => m.near === null)) {
      ctx.informational();
      ctx.say(`There are no drinks on the menus here, only food, so I can't order ${food}.`);
      return;
    }
    if (restaurantId) {
      const here = await this.findCandidates(ctx, { ...c, dishTerms: [], recommend: true }, diet, qty, restaurantId);
      if (here.length) { this.offer(ctx, `${here[0]!.restaurant.name} doesn't have ${food}. What fits you there:`, here, qty); return; }
    }
    // "palak paneer" -> other paneer dishes; "pizza" -> the nearest kind of food.
    let cands = c.dishTerms.length ? (await this.findCandidates(ctx, c, diet, qty, null)).filter((x) => nameHas(x.dish.name, c.dishTerms)) : [];
    if (!cands.length) cands = await this.pick(ctx, c, missing.flatMap((m) => m.like));
    if (near && distinct(cands, 3).length < 3) cands = [...cands, ...await this.findCandidates(ctx, { ...c, dishTerms: [], cuisine: near }, diet, qty, null)];
    if (!cands.length) cands = dropDesserts(ctx, c, await this.findCandidates(ctx, { ...c, dishTerms: [], cuisine: null, recommend: true }, diet, qty, null));
    const intro = near ? `No restaurant in ${ctx.user.city} has ${food} on the menu.` : `I can't find "${food}" on any menu in ${ctx.user.city}.`;
    const closest = near || missing.some((m) => m.like.length) ? 'The closest that fits you:' : 'These do fit you:';
    if (!cands.length) { ctx.clarify(); ctx.say(`${intro} What else would you like?`); return; }
    this.offer(ctx, `${intro} ${closest}`, cands, qty);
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
    const what = `${c.vegOnly && !c.dishTerms.includes('veg') ? 'veg ' : ''}${this.said(ctx, c.dishTerms)}`;
    const elsewhere = this.citiesServing(ctx, c.dishTerms);
    const where = elsewhere.length ? ` (on Twiggy it's served in ${elsewhere.length > 1 ? `${elsewhere.slice(0, -1).join(', ')} and ${elsewhere.at(-1)}` : elsewhere[0]})` : '';
    const wanted = describeConstraints({ ...c, allergens: [] }, qty);
    const allergens = allergensFor(ctx);
    const fits = [wanted, allergens.length ? `no ${allergens.map((a) => a.replace(/_/g, ' ')).join(' or ')}` : '', diet === 'veg' || diet === 'jain' ? diet : ''].filter(Boolean).join(', ');
    ctx.say(`No restaurant in ${ctx.user.city} has ${what} on the menu${where}.`
      + (sugg.length
        ? ` The closest safe options${fits ? ` (${fits})` : ''}:\n${sugg.map((x, i) => `${i + 1}. **${x.name}** from ${x.restaurant_name}, ${rupee(x.price)}`).join('\n')}\n${this.toAdd(ctx, pool[0]!.restaurant.id, qty)}`
        : ' Want to try a different dish?'));
  }

  /** The restaurant they named can't bring it (closed, or in another city): say why, then who can. The same dish, or the same kind of food. */
  private async fromAnother(ctx: TurnContext, p: OrderRequest, c: OrderConstraints, place: Restaurant, diet: Diet, qty: number): Promise<void> {
    const away = place.city !== ctx.user.city;
    const why = away ? `**${place.name}** is in ${place.city}, so it can't deliver to you in ${ctx.user.city}.` : `**${place.name}** is closed right now, so it can't take orders.`;
    const wish: OrderConstraints = { ...c, restaurantText: null, cuisine: c.dishTerms.length ? null : c.cuisine ?? place.cuisine };
    if (p.items.length < 2 && !p.missing.length) {
      const found = (await this.findCandidates(ctx, wish, diet, qty, null)).filter((x) => nameHas(x.dish.name, c.dishTerms));
      const what = c.dishTerms.length ? this.prettyName(ctx, c.dishTerms) : cuisineName(wish.cuisine!);
      if (found.length) return this.offer(ctx, `${why} ${away ? `Here in ${ctx.user.city} these places have` : 'These places are open and have'} ${what}:`, found, qty, {}, undefined, c.dishTerms.length ? perPlace(found, 3) : undefined);
    }
    ctx.say(`${why} `);
    return this.order(ctx, { ...p, c: wish, offerOnly: true });
  }

  private noSuchPlace(ctx: TurnContext, name: string, near: { id: string; name: string }[]) {
    ctx.state.restaurants = near;
    const at = ctx.message.toLowerCase().indexOf(name);
    if (at >= 0) name = ctx.message.slice(at, at + name.length); // as they wrote it
    ctx.say(`I couldn't find a restaurant called "${name}" in ${ctx.user.city}.${near.length ? ` Did you mean ${near.map((r) => `**${r.name}**`).join(' or ')}?` : ''} You can name a dish, or say "you pick" and I'll find something good.`);
  }

  /** The search's own stand-ins for a dish nobody here can serve them, so the chat offers what every other assistant would. */
  private async closest(ctx: TurnContext, c: OrderConstraints, diet: Diet, qty: number): Promise<Candidate[]> {
    const res = await ctx.call('search_restaurants', {
      query: c.dishTerms.join(' '), veg_only: diet === 'veg' || diet === 'jain' ? true : undefined, max_price: c.maxTotal ? Math.floor(c.maxTotal / qty) : undefined,
      min_spice: c.minSpice ?? undefined, max_spice: c.maxSpice ?? undefined, max_eta_minutes: c.maxEta ?? undefined,
    });
    const out = (res.ok ? res.data.safe_alternatives ?? [] : []) as { dish_id: string; eta_minutes: number }[];
    return out.flatMap(({ dish_id, eta_minutes }) => {
      const dish = ctx.commerce.dishes.get(dish_id)!, restaurant = ctx.commerce.restaurants.get(dish.restaurant_id)!;
      const avoid = [...c.avoid, ...ctx.state.avoid].some((a) => a.words.some((w) => nameHas(dish.name, w)));
      return avoid || dishViolations(dish, diet, allergensFor(ctx)).length || (c.nonVeg && dish.veg_type !== 'nonveg') ? [] : [{ dish: { ...dish, eta_minutes }, restaurant, score: 0 }];
    });
  }

  private async findCandidates(ctx: TurnContext, c: OrderConstraints, diet: Diet, qty: number, restaurantId: string | null, limit = 15): Promise<Candidate[]> {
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
        sort: c.cheapest ? 'price' : c.wantsFast ? 'eta' : c.near ? 'distance' : undefined,
        limit: c.nonVeg ? 50 : limit, // the search has no filter for meat, so look further
      });
      if (res.ok) for (const r of res.data.results) for (const d of r.top_dishes) pool.push({ dish: d, restaurant: r });
    }
    const allergens = allergensFor(ctx);
    const avoid = [...c.avoid, ...ctx.state.avoid].flatMap((a) => a.words);
    pool = pool.filter(({ dish, restaurant }) =>
      !avoid.some((words) => nameHas(dish.name, words))
      && !c.avoidCuisines.includes(restaurant.cuisine)
      && !(c.avoidPlace && restaurant.name.toLowerCase().startsWith(c.avoidPlace))
      && dish.safe_for_you !== false
      && (!c.nonVeg || dish.veg_type === 'nonveg')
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
      if (c.light) s += (['Healthy', 'South Indian'].includes(restaurant.cuisine) ? 1.5 : 0) + (LIGHT.test(dish.name) ? 2 : 0) - (/\((?:Large|Combo)\)/.test(dish.name) ? 0.5 : 0) - dish.price / 400;
      if ((c.meal === 'lunch' || c.meal === 'dinner') && restaurant.cuisine === 'Desserts') s -= 4;
      if (c.meal === 'breakfast' && restaurant.cuisine === 'South Indian') s += 1.5;
      if (c.meal === 'snack' && restaurant.cuisine === 'Street Food') s += 1;
      if (c.minSpice) s += (dish.spice_level - c.minSpice) * 0.2;
      if (c.size && dish.name.toLowerCase().includes(`(${c.size})`)) s += 4;
      if (c.vegDish && /^veg\b/i.test(dish.name)) s += 4;
      return { dish, restaurant, score: s };
    });
    scored.sort((a, b) => (c.cheapest ? a.dish.price - b.dish.price : 0) || (c.near ? a.restaurant.distance_km - b.restaurant.distance_km : 0) || b.score - a.score);
    return scored;
  }

  /** Adds a dish; returns the cart, or null after telling the user why it couldn't. */
  private async addDish(ctx: TurnContext, dishId: string, qty: number, replace: boolean): Promise<any | null> {
    const args = { dish_id: dishId, quantity: qty, exclude_allergens: ctx.state.sessionAllergens.length ? ctx.state.sessionAllergens : undefined };
    const res = await ctx.call('add_to_cart', { ...args, replace_cart: replace || undefined });
    if (res.ok) { ctx.state.lastAddedDishId = dishId; return res.data; }
    const e = res.error;
    if (e.code === 'DIFFERENT_RESTAURANT') {
      const r2 = await ctx.call('add_to_cart', { ...args, replace_cart: true });
      if (r2.ok) { ctx.state.lastAddedDishId = dishId; ctx.say('(That dish is from a different restaurant, so I started a new cart.) '); return r2.data; }
    }
    const alts = (e.details?.safe_alternatives ?? []) as Suggestion[];
    ctx.state.suggestions = alts;
    ctx.say(`I couldn't add that: ${e.message}` + (alts.length ? ` Safe alternatives: ${alts.map((a, i) => `${i + 1}. ${a.name} (${rupee(a.price)})`).join(', ')}.` : ''));
    return null;
  }

  // ---------------------------------------------------------------- cart edits
  /** The cart line someone means. Null when they named a food that isn't in the cart: never touch another dish instead. */
  private findLine(ctx: TurnContext, cart: any, target: string | null) {
    if (!cart?.items?.length) return null;
    if (target) {
      const words = target.toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).map(stem)
        .filter((w) => w && !['it', 'that', 'one', 'item', 'dish', 'the', 'them', 'this', 'my', 'please'].includes(w));
      if (words.length) {
        const names = cart.items.map((i: any) => i.name.toLowerCase());
        const at = names.findIndex((n: string) => words.every((w) => n.includes(w)));
        const near = at >= 0 ? at : names.findIndex((n: string) => words.some((w) => w.length > 2 && n.includes(w)));
        if (near >= 0) return cart.items[near];
        if (words.some((w) => dishVocabulary(ctx.commerce).has(w)) || isUnlistedFood(target)) return null;
      }
    }
    if (cart.items.length === 1) return cart.items[0];
    return cart.items.find((i: any) => i.dish_id === ctx.state.lastAddedDishId) ?? cart.items.at(-1);
  }

  private notInCart(ctx: TurnContext, cart: any, target: string | null, verb: string) {
    if (cart?.items?.length) {
      ctx.informational();
      ctx.say(`There's no ${target ?? 'such dish'} in your cart, so I changed nothing. You have ${listed(cart.items.map((i: any) => `${i.quantity} × ${i.name}`))}.`);
      return;
    }
    ctx.clarify();
    ctx.say(`Your cart is empty, so there's nothing to ${verb} yet. What would you like to eat?`);
  }

  private async setQty(ctx: TurnContext, quantity: number, target: string | null, relative = false): Promise<void> {
    const res = await ctx.call('view_cart');
    const cart = res.ok ? res.data : null;
    let line = this.findLine(ctx, cart, target);
    // "One more chutney" must not become one more dosa just because the dosa is all there is.
    const named = relative ? (target ?? '').replace(/\bfor\b.*$/, '').split(/\s+/).filter((w) => w && !FILLER.test(w)) : [];
    if (line && named.length && !named.some((w) => line.name.toLowerCase().includes(stem(w)))) line = null;
    if (!line) {
      // "one more pani puri" when there is none yet is simply an order for one.
      if (relative && quantity > 0 && target) {
        const p = parse(`${cart?.items?.length ? 'add ' : ''}${quantity} ${target}`, dishVocabulary(ctx.commerce), dishNames(ctx.commerce));
        if (p.kind === 'order' && !p.ambiguous) return this.order(ctx, p);
      }
      return this.notInCart(ctx, cart, target, 'change');
    }
    const next = relative ? line.quantity + quantity : quantity;
    const up = await ctx.call('update_cart_item', { dish_id: line.dish_id, quantity: Math.max(0, next) });
    if (!up.ok) { ctx.say(`I couldn't change that: ${up.error.message}`); return; }
    ctx.say(next > 0 ? `Done: ${next} × ${line.name}.` : `Removed ${line.name}.`);
  }

  /** "Only as many as fit my budget": the dish stays, the number gives way. */
  private async fit(ctx: TurnContext, p: Extract<Parsed, { kind: 'fit' }>): Promise<void> {
    const limit = p.maxTotal ?? ctx.user.budget;
    const asked = (i: { name: string }) => !p.of || nameHas(i.name, p.of.items[0]!.terms), most = (n: number) => Math.min(config.maxQtyPerLine, Math.floor(n));
    if (p.of && !ctx.commerce.viewCart(ctx.user).items.some(asked)) { // "as many pani puris as I can get for 300": start with one
      const c = { ...p.of.c, dishTerms: p.of.items[0]!.terms, quantity: 1, maxTotal: limit, cheapest: true };
      const best = p.of.offerOnly ? (await this.findCandidates(ctx, c, effectiveDiet(ctx, c), 1, null)).find((x) => nameHas(x.dish.name, c.dishTerms)) : null;
      if (best) { // only a question: the cart stays as it is
        const n = most(limit / best.dish.price);
        return this.offer(ctx, `${rupee(limit)} covers ${n} × ${best.dish.name} at ${rupee(best.dish.price)} each: ${rupee(n * best.dish.price)} in total.`, [best], n, {}, this.toAdd(ctx, best.restaurant.id, n, `Should I add ${n > 1 ? `all ${n}` : 'it'}?`));
      }
      await this.order(ctx, { ...p.of, c });
      if (ctx.state.suggestions.length || !ctx.commerce.viewCart(ctx.user).items.some(asked)) return;
      ctx.say(' ');
    }
    const res = await ctx.call('view_cart');
    const cart = res.ok ? res.data : null;
    if (!cart?.items.length) return this.notInCart(ctx, cart, null, 'change');
    const line = (cart.items as any[]).filter(asked).reduce((a, b) => (b.quantity > a.quantity ? b : a));
    const rest = cart.total - line.line_total, n = most((limit - rest) / line.unit_price);
    if (p.fewer && cart.total <= limit) { ctx.informational(); return ctx.say(`That already fits: ${rupee(cart.total)} in total, and ${p.maxTotal ? 'you said' : 'your budget is'} ${rupee(limit)}.`); }
    if (n < 1 && p.of?.offerOnly) { ctx.informational(); return ctx.say(`Not even one: **${line.name}** costs ${rupee(line.unit_price)}.`); }
    if (n < 1) return this.within(ctx, cart, { ...NEW_REQUEST, maxTotal: limit });
    if (p.of?.offerOnly) ctx.informational();
    else if (n !== line.quantity) {
      const up = await ctx.call('update_cart_item', { dish_id: line.dish_id, quantity: n });
      if (!up.ok) { ctx.say(`I couldn't change that: ${up.error.message}`); return; }
    }
    ctx.say(`${rupee(limit)} covers ${n} × **${line.name}** at ${rupee(line.unit_price)} each${rest ? ' and the rest of your order' : ''}: ${rupee(rest + n * line.unit_price)} in total.${p.of?.offerOnly && n !== line.quantity ? ` Say "make it ${n}" if you'd like that many.` : ''}`);
  }

  private async remove(ctx: TurnContext, target: string) {
    const res = await ctx.call('view_cart');
    const cart = res.ok ? res.data : null;
    const line = this.findLine(ctx, cart, target);
    if (!line) return this.notInCart(ctx, cart, target, 'remove');
    const left = await ctx.call('update_cart_item', { dish_id: line.dish_id, quantity: 0 });
    ctx.say(`Removed ${line.name}.${left.ok && !left.data.items.length ? ' Your cart is empty now. What would you like instead?' : ''}`);
  }

  private async swap(ctx: TurnContext, p: Extract<Parsed, { kind: 'swap' }>): Promise<void> {
    const res = await ctx.call('view_cart');
    const cart = res.ok ? res.data : null;
    let line = this.findLine(ctx, cart, p.target);
    if (line && !p.target && (p.lessSpicy || p.cheaper)) {
      // Nothing named and several dishes: "less spicy" means the spiciest one, "cheaper" the dearest.
      const much = (i: any) => (p.lessSpicy ? i.spice_level : i.unit_price);
      line = cart.items.reduce((a: any, b: any) => (much(b) > much(a) ? b : a), line);
    }
    if (!line && p.faster && ctx.commerce.listOrders(ctx.user, 1).some((o) => !['DELIVERED', 'CANCELLED'].includes(o.status))) return this.track(ctx);
    if (!line) {
      if (p.different && !p.target) return this.somethingElse(ctx, null);
      // Nothing to compare with yet: "something less spicy" is then just a wish for mild food.
      if (!cart?.items?.length && p.orElse) return this.order(ctx, asWish(p));
      return this.notInCart(ctx, cart, p.target, 'swap');
    }
    if (p.different) return this.somethingElse(ctx, line);
    if (p.faster) return this.sooner(ctx, cart, line);
    if (p.size) return this.resize(ctx, cart, line, p.size);
    // "That's over my budget": cheaper by a rupee is no help, it has to fit.
    if (p.cheaper && p.atMost === undefined && cart.total > ctx.user.budget && /\b(?:over|above|beyond|out of|outside|more than) (?:my|the|our) budget\b/i.test(ctx.message)) return this.within(ctx, cart, { ...NEW_REQUEST, maxTotal: ctx.user.budget });
    const diet = effectiveDiet(ctx);
    const replacementTerms = p.replacement
      ? p.replacement.toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).map(stem).filter((w) => dishVocabulary(ctx.commerce).has(w))
      : [];
    const menu = await ctx.call('get_menu', {
      restaurant_id: cart.restaurant.id,
      max_spice: p.lessSpicy ? Math.max(0, line.spice_level - 1) : undefined,
      min_spice: p.moreSpicy ? Math.min(5, line.spice_level + 1) : undefined,
      max_price: p.cheaper ? p.atMost ?? line.unit_price - 1 : undefined,
      exclude_allergens: ctx.state.sessionAllergens.length ? ctx.state.sessionAllergens : undefined,
    });
    if (!menu.ok) { ctx.say(`I couldn't load the menu: ${menu.error.message}`); return; }
    const base: string[] = String(line.name).split(' (')[0]!.toLowerCase().split(' ');
    const inCart = new Set(cart.items.map((i: any) => i.dish_id));
    const options = (menu.data.dishes as any[])
      .filter((d) => !inCart.has(d.id) && dishViolations(d, diet, allergensFor(ctx)).length === 0)
      .filter((d) => !replacementTerms.length || nameHas(d.name, replacementTerms))
      .map((d) => {
        const milder = p.lessSpicy ? (line.spice_level - d.spice_level) * 0.4 : 0; // a clear step down, not 5 to 4
        const overlap = base.filter((w) => d.name.toLowerCase().includes(w) && w.length > 3).length;
        // "swap the paneer for something else" wants a different dish; "less spicy" or "the paneer is too spicy" the same one, milder.
        const sameVariant = baseName(d.name) !== baseName(line.name) ? 0 : p.target && !p.same ? -2 : 2;
        return { d, s: d.rating + overlap * 0.5 + sameVariant + milder - Math.abs(d.price - line.unit_price) / 300 };
      })
      .sort((a, b) => b.s - a.s);
    if (!options.length) {
      // Not on this menu: look at other restaurants, and let the user decide about starting a new cart.
      const wish: OrderConstraints = {
        ...NEW_REQUEST, dishTerms: replacementTerms, maxSpice: p.lessSpicy ? Math.max(0, line.spice_level - 1) : null,
        minSpice: p.moreSpicy ? Math.min(5, line.spice_level + 1) : null, maxTotal: p.cheaper ? (p.atMost ?? line.unit_price - 1) * line.quantity : null,
      };
      const what = p.lessSpicy ? 'anything less spicy' : p.moreSpicy ? 'anything spicier' : p.atMost ? `anything for ${rupee(p.atMost)} or less` : p.cheaper ? 'anything cheaper' : p.replacement ?? 'anything else';
      const elsewhere = dropDesserts(ctx, wish, await this.findCandidates(ctx, wish, diet, line.quantity, null))
        .filter((x) => x.dish.id !== line.dish_id && (!replacementTerms.length || nameHas(x.dish.name, replacementTerms)));
      const intro = `${cart.restaurant.name} doesn't have ${what} that fits you`;
      const fewer = p.atMost ? Math.floor((p.atMost * line.quantity) / line.unit_price) : 0; // the other way to spend less
      const keep = fewer ? ` say "make it ${fewer}" to keep the ${baseName(line.name)}, for ${rupee(fewer * line.unit_price)}.` : '';
      if (!elsewhere.length) { ctx.clarify(); ctx.say(`${intro}, and I couldn't find it elsewhere in ${ctx.user.city}. Your cart is unchanged.${keep ? ` You could${keep}` : ' What else would you like?'}`); return; }
      if (fewer) {
        return this.offer(ctx, `${rupee(p.atMost! * line.quantity)} covers ${fewer} × ${baseName(line.name)}, for ${rupee(fewer * line.unit_price)}: say "make it ${fewer}". For ${line.quantity} of something, other restaurants have:`,
          elsewhere, line.quantity, { replaces: line.dish_id }, 'Should I switch to the first one? That starts a new cart.');
      }
      return this.offer(ctx, `${intro}. Other restaurants do:`, elsewhere, line.quantity, { replaces: line.dish_id }, 'Should I switch to the first one? That starts a new cart.');
    }
    const pick = options[0]!.d;
    // Add the replacement first so a failure never leaves the user with a missing dish.
    const ok = await this.addDish(ctx, pick.id, line.quantity, false);
    if (ok) await ctx.call('update_cart_item', { dish_id: line.dish_id, quantity: 0 });
    if (ok) ctx.say(p.cheaper ? `Swapped ${line.name} (${rupee(line.unit_price)}) for **${pick.name}** (${rupee(pick.price)}, spice ${pick.spice_level}/5).`
      : `Swapped ${line.name} (spice ${line.spice_level}/5) for **${pick.name}** (spice ${pick.spice_level}/5, ${rupee(pick.price)}).`);
  }

  /** "make it under 300", "I need it in 20 minutes": the order that is there, if it fits, or what would. */
  private async within(ctx: TurnContext, cart: any, c: OrderConstraints): Promise<void> {
    if (c.quantity !== null && cart.items.length === 1 && c.quantity !== cart.items[0].quantity) {
      const up = await ctx.call('update_cart_item', { dish_id: cart.items[0].dish_id, quantity: c.quantity });
      if (up.ok) cart = up.data;
    }
    const over = c.maxTotal !== null && cart.total > c.maxTotal;
    const late = c.maxEta !== null && cart.eta_minutes > c.maxEta;
    const dearest = cart.items.reduce((a: any, b: any) => (b.unit_price > a.unit_price ? b : a));
    if (late) return this.sooner(ctx, cart, dearest, c);
    if (over) {
      const atMost = Math.floor((c.maxTotal! - (cart.total - dearest.line_total)) / dearest.quantity);
      if (atMost > 0) return this.swap(ctx, { kind: 'swap', target: null, lessSpicy: false, moreSpicy: false, cheaper: true, faster: false, different: false, size: null, replacement: null, orElse: null, atMost });
      // Over what they just said is the most: this preview must not wait for a yes any longer.
      ctx.clarify();
      const out = cart.items.filter((i: any) => cart.items.length > 1 && cart.total - i.line_total <= c.maxTotal!).sort((a: any, b: any) => a.line_total - b.line_total)[0];
      return ctx.say(`Your order is ${rupee(cart.total)}: ${listed(cart.items.map((i: any) => `${i.quantity} × ${i.name} (${rupee(i.line_total)})`))}. ${out ? `Without the ${baseName(out.name)} it's ${rupee(cart.total - out.line_total)}: say "remove the ${baseName(out.name).toLowerCase()}", or tell me` : `To get it under ${rupee(c.maxTotal!)}, tell me`} what to change.`);
    }
    if (c.quantity === null) ctx.informational();
    ctx.say(`That fits: ${rupee(cart.total)} in total, at your door about ${cart.eta_minutes} minutes after you order.`);
  }

  /** "can it come sooner?": the same dish from somewhere quicker, else other quick dishes. Never moves the cart by itself. */
  private async sooner(ctx: TurnContext, cart: any, line: any, limit: OrderConstraints | null = null): Promise<void> {
    const diet = effectiveDiet(ctx);
    const quicker = { ...NEW_REQUEST, maxEta: limit?.maxEta ?? cart.eta_minutes - 1, maxTotal: limit?.maxTotal ?? null, wantsFast: true };
    const same = baseName(line.name).toLowerCase().split(' ').map(stem);
    let cands = (await this.findCandidates(ctx, { ...quicker, dishTerms: same }, diet, line.quantity, null)).filter((x) => nameHas(x.dish.name, same));
    if (!cands.length) cands = dropDesserts(ctx, quicker, await this.findCandidates(ctx, quicker, diet, line.quantity, null));
    cands = cands.filter((x) => (limit ? x.dish.id !== line.dish_id : x.restaurant.id !== cart.restaurant.id));
    if (!cands.length && limit) {
      ctx.say(`Nothing that fits you gets here within ${limit.maxEta} minutes${limit.maxTotal ? ` for ${rupee(limit.maxTotal)}` : ''}. `);
      return this.sooner(ctx, cart, line);
    }
    if (!cands.length) {
      ctx.informational();
      ctx.say(`About ${cart.eta_minutes} minutes is the quickest I can find for food that fits you.`);
      return;
    }
    this.offer(ctx, `${cart.restaurant.name} needs about ${cart.eta_minutes} minutes. ${limit?.maxTotal ? `Quicker, and within ${rupee(limit.maxTotal)}` : 'Quicker'} (${listed(distinct(cands, 3).map((x) => `${x.dish.eta_minutes} min`))}):`, cands, line.quantity, { replaces: line.dish_id }, this.toAdd(ctx, cands[0]!.restaurant.id, line.quantity, 'Should I switch to the first one?'));
  }

  /** "the same but bigger": the same dish in another size, from the same restaurant. */
  private async resize(ctx: TurnContext, cart: any, line: any, size: 'large' | 'regular') {
    const name = baseName(line.name);
    const menu = await ctx.call('get_menu', { restaurant_id: cart.restaurant.id, query: name, exclude_allergens: ctx.state.sessionAllergens.length ? ctx.state.sessionAllergens : undefined });
    const sizes = menu.ok ? (menu.data.dishes as any[]).filter((d) => baseName(d.name) === name && d.id !== line.dish_id && !dishViolations(d, effectiveDiet(ctx), allergensFor(ctx)).length) : [];
    const pick = line.name.toLowerCase().includes(`(${size})`) ? null : sizes.find((d) => d.name.toLowerCase().includes(`(${size})`));
    if (!pick) {
      ctx.informational();
      ctx.say(`${cart.restaurant.name} has no ${size === 'large' ? 'bigger' : 'smaller'} ${name}, so I changed nothing.${size === 'large' ? ' Say "one more" for a second plate.' : ''}`);
      return;
    }
    if (await this.addDish(ctx, pick.id, line.quantity, false)) {
      await ctx.call('update_cart_item', { dish_id: line.dish_id, quantity: 0 });
      const more = pick.price - line.unit_price;
      ctx.say(`Changed ${line.name} to **${pick.name}**: ${rupee(pick.price)}${more ? `, ${rupee(Math.abs(more))} ${more > 0 ? 'more' : 'less'}${line.quantity > 1 ? ' each' : ''}` : ''}.`);
    }
  }

  /** "that's too much food": what is in the cart, and how to cut it down. */
  private async tooMuch(ctx: TurnContext) {
    const res = await ctx.call('view_cart');
    const items = res.ok ? res.data.items as any[] : [];
    if (!items.length) return this.askWhat(ctx);
    ctx.informational();
    const many = items.find((i) => i.quantity > 1);
    const ways = [many ? `"make it ${many.quantity - 1}"` : '', items.length > 1 ? `"remove the ${baseName(items.at(-1).name)}"` : ''].filter(Boolean);
    ctx.say(`You have ${listed(items.map((i) => `${i.quantity} × ${i.name}`))}. ${ways.length ? `Say ${listed(ways, 'or')}` : 'Say "a smaller one" or "something light"'} and I'll change it.`);
  }

  /** "something else", "I don't like this": three dishes that weren't in the last offer; picking one takes the place of the one in the cart. */
  private async somethingElse(ctx: TurnContext, line: any | null, offered: Suggestion[] = []) {
    const last = ctx.state.lastSearch ?? NEW_REQUEST, diet = effectiveDiet(ctx, last), qty = line?.quantity ?? last.quantity ?? 1;
    const seen = new Set([...(line ? [line] : []), ...offered].map((x) => baseName(x.name)));
    const other = (list: Candidate[]) => dropDesserts(ctx, last, list).filter((x) => !seen.has(baseName(x.dish.name)));
    let cands = other(await this.findCandidates(ctx, last, diet, qty, null));
    if (distinct(cands, 3).length < 3) cands = [...cands, ...other(await this.findCandidates(ctx, { ...last, dishTerms: [], cuisine: null, recommend: true }, diet, qty, null))];
    if (!cands.length) { ctx.clarify(); ctx.say("I couldn't find anything else that fits. What would you like instead?"); return; }
    this.offer(ctx, line ? `Instead of ${line.name}, how about:` : 'How about one of these:', cands, qty, line ? { replaces: line.dish_id } : {}, line ? this.toAdd(ctx, cands[0]!.restaurant.id, qty, 'Should I switch to the first one?') : undefined);
  }

  // ---------------------------------------------------------------- answers: these never change the cart
  /** "Which dishes contain dairy?" */
  private whichContain(ctx: TurnContext, allergens: string[]) {
    ctx.informational();
    const found = new Set<string>();
    for (const d of ctx.commerce.dishes.values()) {
      if (ctx.commerce.restaurants.get(d.restaurant_id)?.city === ctx.user.city && allergens.some((a) => d.allergens.includes(a))) found.add(baseName(d.name));
    }
    const what = listed(allergens.map(allergenName), 'or');
    ctx.say(found.size ? `In ${ctx.user.city} the menus list ${what} for ${listed([...found].sort())}. ${allergens.every((a) => allergensFor(ctx).includes(a)) ? 'I already leave all of these out for you.' : `If you can't have ${/s$/.test(what) ? 'them' : 'it'}, tell me and I'll leave all of these out.`}`
      : `No menu in ${ctx.user.city} lists ${what} for any dish.`);
  }

  /** "Are they spicy?", with three dishes on offer. */
  private aboutAll(ctx: TurnContext, topic: Topic, offered: Suggestion[]): boolean {
    const tell: Partial<Record<Topic, (d: Dish) => string>> = {
      spice: (d) => `${d.spice_level}/5 on spice`, price: (d) => rupee(d.price), eta: (d) => `about ${this.minutes(ctx, d)} min`, rating: (d) => `rated ${d.rating}`,
      allergens: (d) => (d.allergens.length ? `contains ${listed(d.allergens.map(allergenName))}` : 'no listed allergens'), veg: (d) => `${{ veg: 'vegetarian', egg: 'made with egg', nonveg: 'non-veg' }[d.veg_type]}${d.veg_type !== 'veg' ? '' : d.jain_friendly ? ', Jain-friendly' : ', not Jain-friendly'}`,
    };
    const say = tell[topic];
    if (!say || offered.length < 2) return false;
    ctx.informational();
    ctx.say(`${offered.map((s, i) => `${i + 1}. **${s.name}**: ${say(ctx.commerce.dishes.get(s.dish_id)!)}`).join('\n')}\nWhich one would you like?`);
    return true;
  }

  private async about(ctx: TurnContext, topic: Topic, terms: string[], asked: string[], offered?: Dish): Promise<void> {
    ctx.informational();
    const unlisted = asked.filter((a) => !isTagged(a));
    if (unlisted.length) {
      ctx.say(`The menus don't say which dishes contain ${listed(unlisted, 'or')}, so I can't tell. Please ask the restaurant.`);
      if (unlisted.length === asked.length) return;
      asked = asked.filter(isTagged);
      ctx.say(' ');
    }
    const res = await ctx.call('view_cart');
    const cart = res.ok && res.data.items.length && !offered ? res.data : null;
    if (topic === 'eta' && offered) return ctx.say(`About ${this.minutes(ctx, offered)} minutes for **${offered.name}**, from the moment you order.`);
    if (topic === 'eta' && !terms.length) {
      if (!cart) return this.track(ctx);
      ctx.say(`About ${cart.eta_minutes} minutes from ${cart.restaurant.name} to your door, once you order.`);
      return;
    }
    if (topic === 'address') {
      ctx.say(`This order goes to **${ctx.state.deliveryAddress ?? ctx.user.address}**. Say "deliver to …" to send it somewhere else.`);
      return;
    }
    if (topic === 'price' && !terms.length && cart) {
      ctx.say(`**${rupee(cart.total)}** in total: ${listed(cart.items.map((i: any) => `${i.quantity} × ${i.name} (${rupee(i.line_total)})`))}. ${cart.delivery_fee ? `That includes ${rupee(cart.delivery_fee)} for delivery.` : 'There is no delivery fee.'}`);
      return;
    }
    // Which dish? One that was named, else the one we were just talking about.
    const line = cart ? (terms.length ? cart.items.find((i: any) => nameHas(i.name, terms)) : this.findLine(ctx, cart, null)) : null;
    let dish: Dish | undefined = offered ?? (line ? ctx.commerce.dishes.get(line.dish_id) : undefined);
    let range: Dish[] = dish ? [dish] : [];
    if (!dish && terms.length) {
      const found = (await this.findCandidates(ctx, { ...NEW_REQUEST, dishTerms: terms }, 'nonveg', 1, null)).filter((x) => nameHas(x.dish.name, terms));
      range = [...ctx.commerce.dishes.values()].filter((d) => ctx.commerce.restaurants.get(d.restaurant_id)?.city === ctx.user.city && nameHas(d.name, terms));
      dish = ctx.commerce.dishes.get(found[0]?.dish.id) ?? range[0];
    }
    if (!dish) {
      ctx.say(terms.length ? `No restaurant in ${ctx.user.city} has ${this.said(ctx, terms)} on the menu.` : 'Which dish do you mean? Name one and I\'ll look it up.');
      return;
    }
    const r = ctx.commerce.restaurants.get(dish.restaurant_id)!;
    const name = `**${dish.name}** from ${r.name}`;
    const span = (f: (d: Dish) => number) => { const v = range.map(f); return [Math.min(...v), Math.max(...v)] as const; };
    const contains = dish.allergens.map(allergenName);
    switch (topic) {
      case 'spice': {
        const words = ['not spicy at all', 'barely spicy', 'mild', 'medium', 'hot', 'very hot'];
        const [lo, hi] = span((d) => d.spice_level);
        ctx.say(`${name} is ${dish.spice_level}/5 on spice: ${words[dish.spice_level]}.${lo !== hi ? ` Across ${ctx.user.city} it ranges from ${lo} to ${hi}.` : ''}${line && dish.spice_level >= 3 ? ' Say "something less spicy" and I\'ll swap it.' : ''}`);
        return;
      }
      case 'allergens': {
        const hits = asked.filter((a) => dish.allergens.includes(a)).map(allergenName);
        const answer = hits.length ? `Yes, ${name} contains ${listed(hits)}.` : asked.length ? `No, the menu doesn't list ${listed(asked.map(allergenName), 'or')} for ${name}.` : '';
        const others = contains.filter((a) => !hits.includes(a));
        const rest = others.length ? `${answer ? `It ${hits.length ? 'also ' : 'does '}contain${hits.length ? 's' : ''}` : `${name} contains`} ${listed(others)}.` : answer ? '' : `${name} has no listed allergens.`;
        ctx.say(`${[answer, rest].filter(Boolean).join(' ')}${ctx.noted ? '' : " If someone can't have something, tell me and I'll check every dish for it."}`);
        return;
      }
      case 'veg':
        ctx.say(`${name} is ${dish.veg_type === 'veg' ? 'vegetarian' : dish.veg_type === 'egg' ? 'made with egg' : 'non-vegetarian'}${dish.veg_type === 'veg' ? (dish.jain_friendly ? ' and Jain-friendly' : ', but not Jain-friendly') : ''}.`);
        return;
      case 'rating':
        ctx.say(`${name} is rated ${dish.rating} out of 5, and the restaurant ${r.rating}.`);
        return;
      case 'restaurant':
        ctx.say(`It's from **${r.name}**, a ${r.cuisine === 'Desserts' ? 'dessert' : r.cuisine} place ${ctx.commerce.distanceKm(ctx.user, r)} km away, rated ${r.rating}.`);
        return;
      default: { // price, delivery time or "what is it?" for a named dish
        const [lo, hi] = span((d) => d.price);
        const places = new Set(range.map((d) => d.restaurant_id)).size;
        ctx.say(`${name} costs ${rupee(dish.price)}, is ${dish.spice_level}/5 on spice and rated ${dish.rating}. ${contains.length ? `It contains ${listed(contains)}.` : 'It has no listed allergens.'}${places > 1 ? ` ${places} restaurants in ${ctx.user.city} make it, from ${rupee(lo)} to ${rupee(hi)}.` : ''}`);
      }
    }
  }

  private async restaurants(ctx: TurnContext, c: OrderConstraints) {
    ctx.informational();
    const res = await ctx.call('search_restaurants', {
      cuisine: c.cuisine ?? undefined, max_price: c.maxTotal ?? undefined, min_spice: c.minSpice ?? undefined, max_eta_minutes: c.maxEta ?? undefined,
      sort: c.wantsFast ? 'eta' : c.wantsCheap ? 'price' : c.near ? 'distance' : 'rating', limit: c.avoidPlace ? 6 : 5,
      exclude_allergens: ctx.state.sessionAllergens.length ? ctx.state.sessionAllergens : undefined,
    });
    if (!res.ok) { ctx.say(`I couldn't load the restaurants: ${res.error.message}`); return; }
    const list = (res.data.results as any[]).filter((r) => !c.avoidPlace || !r.name.toLowerCase().startsWith(c.avoidPlace)).slice(0, 5);
    if (!list.length) { ctx.say(`I couldn't find an open ${c.cuisine ? `${c.cuisine} ` : ''}restaurant in ${ctx.user.city} with dishes that fit you.`); return; }
    ctx.state.restaurants = list.map((r) => ({ id: r.id, name: r.name }));
    const order = c.wantsFast ? ', fastest first' : c.wantsCheap ? ', cheapest first' : c.near ? ', nearest first' : '';
    ctx.say(`Open now in ${ctx.user.city}${order}, with food that fits you:\n${list.map((r, i) => `${i + 1}. **${r.name}**: ${r.cuisine}, ${c.near ? `${r.distance_km} km away, ` : ''}rated ${r.rating}, about ${r.eta_minutes} min, from ${rupee(r.min_price)}`).join('\n')}\nName one or say "the first one" to see its menu.`);
  }

  /** "I don't like Sweet Corner 85", with food from there in the cart: the same dish from another place. */
  private async elsewhere(ctx: TurnContext, place: string): Promise<boolean> {
    const cart = await ctx.call('view_cart');
    if (!cart.ok || !cart.data.restaurant?.name.toLowerCase().startsWith(place)) return false;
    const line = this.findLine(ctx, cart.data, null);
    const dishTerms = baseName(line.name).toLowerCase().split(' ').map(stem);
    const cands = (await this.findCandidates(ctx, { ...NEW_REQUEST, dishTerms, avoidPlace: place }, effectiveDiet(ctx), line.quantity, null)).filter((x) => baseName(x.dish.name) === baseName(line.name));
    if (cands.length) this.offer(ctx, `Not from ${cart.data.restaurant.name}, then. Another place has it too:`, cands, line.quantity, { replaces: line.dish_id }, 'Should I switch to this one? That starts a new cart.');
    return cands.length > 0;
  }

  /** The best of a menu, as cards. Without a name: the restaurant in the cart. */
  private async menu(ctx: TurnContext, id: string | null, text: string | null = null) {
    if (!id && text) {
      const { match, near, elsewhere } = findPlace(ctx.commerce, ctx.user, text);
      if (!match) {
        if (near.length) ctx.clarify(); else ctx.informational();
        if (!elsewhere) return this.noSuchPlace(ctx, text, near);
        ctx.say(`**${elsewhere.name}** is in ${elsewhere.city}, so it can't deliver to you in ${ctx.user.city}. `);
        return this.restaurants(ctx, { ...NEW_REQUEST, cuisine: elsewhere.cuisine });
      }
      id = match.id;
    }
    if (!id) {
      const cart = await ctx.call('view_cart');
      id = cart.ok ? cart.data.restaurant?.id ?? null : null;
      if (!id) return this.restaurants(ctx, NEW_REQUEST);
    }
    const res = await ctx.call('get_menu', { restaurant_id: id, exclude_allergens: ctx.state.sessionAllergens.length ? ctx.state.sessionAllergens : undefined });
    if (!res.ok) { ctx.say(`I couldn't load that menu: ${res.error.message}`); return; }
    const { restaurant: r, dishes, hidden_unsafe_count: hidden } = res.data;
    const best = distinct([...dishes].sort((a: any, b: any) => b.rating - a.rating).map((dish: any) => ({ dish, restaurant: r, score: dish.rating })), 6);
    const note = hidden ? ` I've hidden ${hidden} that don't fit your diet or allergies.` : '';
    if (!r.is_open) { ctx.say(`**${r.name}** is closed right now, so it can't take orders. `); return this.restaurants(ctx, { ...NEW_REQUEST, cuisine: r.cuisine }); }
    if (!best.length) { ctx.informational(); ctx.say(`Nothing at **${r.name}** fits your diet and allergies.`); return; }
    const rest = best.slice(3).map((x) => `${x.dish.name} (${rupee(x.dish.price)})`);
    const soonest = Math.min(...dishes.map((d: any) => d.eta_minutes));
    this.offer(ctx, `**${r.name}** is open: ${r.cuisine}, rated ${r.rating}, from about ${soonest} min. It has ${dishes.length} dishes for you.${note} Best rated:`, best.slice(0, 3), 1, { explicit: true },
      `${rest.length ? `Also: ${listed(rest)}. ` : ''}Tell me what you'd like.`);
  }

  private profile(ctx: TurnContext) {
    ctx.informational();
    const u = ctx.user;
    const label: Record<string, string> = { veg: 'vegetarian', jain: 'Jain', eggetarian: 'eggetarian', nonveg: 'non-veg' };
    ctx.say(`Your profile says ${label[u.diet] ?? u.diet}, ${u.allergens.length ? `no ${listed(u.allergens.map((a) => a.replace(/_/g, ' ')))}` : 'no allergies'}, a ${rupee(u.budget)} budget, delivering to ${u.address}. You can change it under Profile.`);
    const s = ctx.state;
    const chat = [...s.sessionAllergens.filter((a) => !u.allergens.includes(a)).map(allergenName), ...(s.sessionJain && u.diet !== 'jain' ? ['anything that isn\'t Jain-friendly'] : [])];
    if (chat.length) ctx.say(` In this chat I'm also leaving out ${listed(chat)}.`);
    if (s.deliveryAddress) ctx.say(` This order goes to ${s.deliveryAddress}.`);
  }

  private async showCart(ctx: TurnContext) {
    ctx.informational();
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
