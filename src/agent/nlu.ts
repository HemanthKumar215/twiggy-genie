// Lightweight intent parser for English and Hinglish food-ordering requests.
// Used by the deterministic planner, and by the orchestrator for yes/no detection.

import { expandAllergen, type Allergen } from '../safety.ts';

export const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20, a: 1, an: 1, single: 1, couple: 2, pair: 2,
  ek: 1, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, chhe: 6, saat: 7, aath: 8, nau: 9, das: 10,
};

const CUISINES: [RegExp, string][] = [
  [/\bsouth[- ]indian\b/, 'South Indian'],
  [/\b(north[- ]indian|punjabi|mughlai)\b/, 'North Indian'],
  [/\b(chinese|indo[- ]chinese|chindian)\b/, 'Chinese'],
  [/\b(street food|chaat|streetfood)\b/, 'Street Food'],
  [/\b(healthy|salad|diet food|low[- ]cal|protein)\b/, 'Healthy'],
  [/\b(seafood|sea food|coastal)\b/, 'Seafood'],
  [/\b(dessert|desserts|sweet|sweets|mithai|meetha)\b/, 'Desserts'],
];

export interface OrderConstraints {
  quantity: number | null;
  maxTotal: number | null;
  maxEta: number | null;
  minSpice: number | null;
  maxSpice: number | null;
  light: boolean;
  vegOnly: boolean;
  jain: boolean;
  allergens: Allergen[];
  cuisine: string | null;
  meal: 'breakfast' | 'lunch' | 'dinner' | 'snack' | null;
  dishTerms: string[];
  restaurantText: string | null;
  recommend: boolean;
  wantsFast: boolean;
  wantsCheap: boolean;
}

export type Parsed =
  | { kind: 'track' }
  | { kind: 'cancel_order' }
  | { kind: 'usual' }
  | { kind: 'show_cart' }
  | { kind: 'checkout' }
  | { kind: 'clear_cart' }
  | { kind: 'set_qty'; quantity: number; target: string | null }
  | { kind: 'swap'; target: string; lessSpicy: boolean; moreSpicy: boolean; cheaper: boolean; replacement: string | null }
  | { kind: 'remove'; target: string }
  | { kind: 'greeting' }
  | { kind: 'help' }
  | { kind: 'order'; add: boolean; c: OrderConstraints; ambiguous: boolean };

export function parseNumber(w: string | undefined): number | null {
  if (!w) return null;
  if (/^\d+$/.test(w)) return Number(w);
  return NUMBER_WORDS[w.toLowerCase()] ?? null;
}

const AFFIRM = /^(yes|yess+|yep|yeah|ya|yup|y|sure|ok|okay|okk?|confirm(ed)?|place( it| the order| order)?|go ahead|go for it|do it|proceed|order it|haan|haa|han|ha|ji|ji haan|haan ji|theek hai|thik hai|kar do|kardo|done|absolutely|please do|sounds good|perfect)\b/;
const EDIT_WORDS = /\b(but|change|swap|replace|make it|instead|remove|add|less|more|without|another|different|no )\b/;

export function isAffirmative(msg: string): boolean {
  const m = msg.toLowerCase().trim().replace(/[!.\s]+$/g, '');
  if (m.length > 60) return false;
  if (!AFFIRM.test(m)) return false;
  return !EDIT_WORDS.test(m.replace(AFFIRM, ''));
}

export function isNegative(msg: string): boolean {
  const m = msg.toLowerCase().trim().replace(/[!.\s]+$/g, '');
  return /^(no|nope|nah|nahi|nahin|mat karo|don'?t|do not|cancel|stop|never ?mind|not now|wait)$/.test(m)
    || /^(no|nope|nahi),? (thanks|thank you|don'?t)/.test(m);
}

function extractAllergens(t: string): Allergen[] {
  const out = new Set<Allergen>();
  const pats = [
    /\b(?:no|without|avoid|avoiding|minus|zero)\s+([a-z_ -]+?)(?=[,.;!?]|\s+(?:and|or|but|please|under|in|for|i\b|i'm|im|with)\b|$)/g,
    /\ballergic to\s+([a-z_ -]+?)(?=[,.;!?]|\s+(?:and|or|but|so|please)\b|$)/g,
    // "she can't have dairy", "he doesn't eat egg", "cannot eat gluten"
    /\b(?:can'?t|cannot|can not|doesn'?t|does not|don'?t|do not|shouldn'?t)\s+(?:have|eat|take|tolerate)\s+(?:any\s+)?([a-z_ -]+?)(?=[,.;!?]|\s+(?:and|or|but|so|please)\b|$)/g,
    /\b([a-z_]+)[- ]free\b/g,
    /\b([a-z_]+) allergy\b/g,
  ];
  for (const p of pats) {
    for (const m of t.matchAll(p)) {
      for (const piece of m[1]!.split(/\s*(?:,|and|or)\s*/)) {
        let found = expandAllergen(piece.trim());
        if (!found.length) found = expandAllergen(piece.trim().split(' ').pop() ?? '');
        for (const a of found) out.add(a);
      }
    }
  }
  return [...out];
}

export function parse(msg: string, dishVocab: Set<string>): Parsed {
  const t = ` ${msg.toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ').trim()} `;

  if (/\b(track|where('s| is) my (order|food)|order status|status of my order|kab aayega|kahan hai|kitna time)\b/.test(t)) return { kind: 'track' };
  if (/\bcancel\b.*\b(order|it)\b|\border cancel\b/.test(t) && !/\bcart\b/.test(t)) return { kind: 'cancel_order' };
  if (/\b(my usual|the usual|usual order|same as (last|before)|repeat (my )?(last )?order|reorder)\b/.test(t)) return { kind: 'usual' };
  if (/\b(clear|empty|reset) (the |my )?cart\b/.test(t)) return { kind: 'clear_cart' };
  if (/\b(checkout|check out|review (my |the )?cart|place (the |my )?order|order (it )?now)\b/.test(t)) return { kind: 'checkout' };
  if (/\b(show|view|see|what'?s in|check) (me )?(the |my )?cart\b/.test(t)) return { kind: 'show_cart' };
  if (/^\s*(hi|hello|hey|namaste|hola|yo|good (morning|afternoon|evening))\s*[!.]?\s*$/.test(t)) return { kind: 'greeting' };
  if (/^\s*(help|what can you do\??)\s*$/.test(t)) return { kind: 'help' };

  const mk = /\b(?:make (?:it|that|them|this)|change (?:it|that) to|i want|i'll take|let'?s do|karo|kar do)\s+(\d+|[a-z]+)\b(?:\s+(?:of\s+)?(?:the\s+)?([a-z ]+?))?\s*(?:instead|please|plates?)?\s*$/.exec(t.trim());
  if (mk && parseNumber(mk[1]) && /\bmake|change|karo|kar do\b/.test(t)) {
    return { kind: 'set_qty', quantity: parseNumber(mk[1])!, target: mk[2]?.trim() || null };
  }
  const hinglishQty = /^\s*(ek|do|teen|char|chaar|paanch|\d+) (plate|kar do|karo)\b/.exec(t);
  if (hinglishQty) return { kind: 'set_qty', quantity: hinglishQty[1] === 'do' ? 2 : parseNumber(hinglishQty[1])!, target: null };

  const sw = /\b(?:swap|replace|change|switch)\s+(?:the\s+|my\s+)?(.+?)\s+(?:for|with|to)\s+(.+?)\s*$/.exec(t.trim());
  if (sw) {
    const rep = sw[2]!;
    return {
      kind: 'swap', target: sw[1]!.trim(),
      lessSpicy: /\b(less spicy|milder|mild|not (so |too )?spicy|less hot|kam teekha)\b/.test(rep),
      moreSpicy: /\b(more spicy|spicier|hotter|zyada teekha)\b/.test(rep),
      cheaper: /\b(cheaper|less expensive|sasta)\b/.test(rep),
      replacement: /\bsomething\b/.test(rep) ? null : rep.trim(),
    };
  }
  const rm = /\b(?:remove|delete|drop|take out|hata do|nikal do)\s+(?:the\s+)?(.+?)\s*(?:from (?:my |the )?cart)?\s*$/.exec(t.trim());
  if (rm) return { kind: 'remove', target: rm[1]!.trim() };

  // ---------------------------------------------------------------- order constraints
  const c: OrderConstraints = {
    quantity: null, maxTotal: null, maxEta: null, minSpice: null, maxSpice: null, light: false, vegOnly: false,
    jain: false, allergens: extractAllergens(t), cuisine: null, meal: null, dishTerms: [], restaurantText: null,
    recommend: false, wantsFast: false, wantsCheap: false,
  };
  const money = /\b(?:under|below|less than|within|upto|up to|max(?:imum)?|budget(?: of| is)?|not more than|no more than|cheaper than|around)\s*(?:₹|rs\.?|inr|rupees)?\s*(\d{2,6})\b|(?:₹|rs\.?\s?)(\d{2,6})\b|\b(\d{2,6})\s*(?:₹|rs\b|rupees|ke andar|se kam|tak)/.exec(t);
  if (money) c.maxTotal = Number(money[1] ?? money[2] ?? money[3]);
  const eta = /\b(?:in|within|under|less than|before)\s*(\d{1,3})\s*(?:min|mins|minutes|minute)\b|\b(\d{1,3})\s*(?:min|mins|minutes) (?:mein|me|or less|max)\b/.exec(t);
  if (eta) {
    c.maxEta = Number(eta[1] ?? eta[2]);
    if (c.maxTotal === c.maxEta && money && !money[2] && !/(₹|rs|rupees)/.test(money[0])) c.maxTotal = null;
  }
  if (/\b(jaldi|quick(ly)?|fast|asap|hurry|urgent)\b/.test(t)) c.wantsFast = true;
  if (/\b(cheap|cheapest|sasta|budget|affordable|inexpensive)\b/.test(t)) c.wantsCheap = true;

  if (/\b(less spicy|not spicy|non[- ]spicy|mild|no spice|kam teekha|bland)\b/.test(t)) c.maxSpice = 2;
  else if (/\b(extra spicy|very spicy|super spicy|really spicy|bahut teekha)\b/.test(t)) c.minSpice = 4;
  else if (/\b(spicy|teekha|tikha|hot|fiery|chatpata|masaledar)\b/.test(t)) c.minSpice = 3;
  if (/\b(light|halka|healthy|low[- ]cal|not heavy)\b/.test(t)) { c.light = true; if (c.maxSpice === null) c.maxSpice = 2; }

  if (/\b(jain)\b/.test(t)) c.jain = true;
  if (/\b(veg|vegetarian|vegan|shakahari|pure veg)\b/.test(t) && !/\bnon[- ]?veg\b/.test(t)) c.vegOnly = true;

  for (const [re, name] of CUISINES) if (re.test(t)) { c.cuisine = name; break; }
  const meal = /\b(breakfast|nashta|lunch|dinner|supper|snack|snacks|evening snack)\b/.exec(t);
  if (meal) c.meal = meal[1] === 'nashta' ? 'breakfast' : meal[1] === 'supper' ? 'dinner' : meal[1]!.startsWith('snack') || meal[1] === 'evening snack' ? 'snack' : meal[1] as any;
  if (/\b(recommend|suggest|surprise me|whatever|anything good|best|popular|signature|chef'?s)\b/.test(t)) c.recommend = true;

  const from = /\bfrom\s+([a-z0-9&' ]+?)(?=\s*(?:,|\.|!|\?|$|\bwhatever\b|\band\b|\bplease\b|\bunder\b|\bfor\b|\bwith\b))/.exec(t);
  if (from && !/^(the )?(menu|cart|there|here|home)$/.test(from[1]!.trim())) c.restaurantText = from[1]!.trim();

  // Dish words: vocabulary built from the menu names. Diet words and allergen phrases are not dish terms.
  const allergenSpans = new Set<string>();
const stemW = (w: string) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
  for (const m of t.matchAll(/\b(?:no|without|avoid|allergic to|allergy to|(?:can'?t|cannot|doesn'?t|don'?t) (?:have|eat))\s+([a-z]+)/g)) allergenSpans.add(stemW(m[1]!));
  for (const m of t.matchAll(/\b([a-z]+)[- ]free\b/g)) allergenSpans.add(stemW(m[1]!));
  for (const m of t.matchAll(/\b([a-z]+) allergy\b/g)) allergenSpans.add(stemW(m[1]!));
  const restWords = new Set((c.restaurantText ?? '').split(' '));
  const words = t.replace(/[^a-z ]/g, ' ').split(/\s+/).filter(Boolean)
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
  const GENERIC = new Set(['veg', 'special', 'combo', 'large', 'regular', 'and', 'with', 'masala', 'coastal', 'thali', 'salad']);
  for (const w of words) {
    if (dishVocab.has(w) && !GENERIC.has(w) && !allergenSpans.has(w) && !restWords.has(w) && !c.dishTerms.includes(w)) c.dishTerms.push(w);
  }
  if (/\bthali\b/.test(t)) c.dishTerms.push('thali');
  if (/\bsalad\b/.test(t)) c.dishTerms.push('salad');
  if (/\bmasala dosa\b/.test(t)) c.dishTerms.push('masala');
  // "biryani" names both a dish and a cuisine; prefer the dish words.
  if (c.cuisine === 'Desserts' && c.dishTerms.length) c.cuisine = c.dishTerms.some((d) => ['gulab', 'jamun', 'rasmalai', 'brownie', 'custard', 'chikki'].includes(d)) ? 'Desserts' : c.cuisine;

  // Quantity: "for two", "2 biryanis", "10 paneer biryanis", "do plate".
  const forN = /\bfor (\d+|two|three|four|five|six|ten|2|3|4)( people| persons| of us)?\b/.exec(t);
  if (forN && !/\bfor (the )?(office|team|lunch|dinner)\b/.test(forN[0])) c.quantity = parseNumber(forN[1]);
  const lead = /(?:^|\b(?:order|get|send|want|need|add|bring|chahiye|mangao)\s+(?:me\s+)?)(\d+|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|ek|teen|char|paanch)\s+(?:x\s+|plates? of\s+)?([a-z]+)/.exec(t.trim());
  if (lead && c.quantity === null) {
    const nextWord = lead[2]!.replace(/s$/, '');
    if (dishVocab.has(nextWord) || ['plate', 'portion', 'serving'].includes(nextWord) || dishVocab.has(lead[2]!)) c.quantity = parseNumber(lead[1]);
  }
  const anyN = /\b(\d{1,2}|two|three|four|five|six|ten)\s+([a-z]+)/.exec(t);
  if (c.quantity === null && anyN) {
    const w = anyN[2]!.replace(/s$/, '');
    if (dishVocab.has(w) && !GENERIC.has(w)) c.quantity = parseNumber(anyN[1]);
  }
  if (/\bdo plate\b/.test(t)) c.quantity = 2;

  const add = /^\s*(also|and|plus|add|aur)\b/.test(t);
  const hasSubject = c.dishTerms.length > 0 || c.cuisine !== null || c.restaurantText !== null || c.meal !== null
    || c.minSpice !== null || c.light || c.recommend || (c.maxTotal !== null && /\b(something|anything|food|meal|kuch)\b/.test(t));
  return { kind: 'order', add, c, ambiguous: !hasSubject };
}

/**
 * "deliver to 45 Brigade Road" / "send it to my office, 12 MG Road" / "my address is ...":
 * a delivery address for this order only. Returns the address ('saved' to go back to the
 * saved one) and the rest of the message, so "masala dosa, deliver to X" still orders the dosa.
 */
export function extractAddress(message: string): { address: string | 'saved'; rest: string } | null {
  const m = /(?:^|[\s,;.]+)(?:and\s+|please\s+)*(?:(?:deliver|send|bring|drop)(?:\s+(?:it|this|them|the order|my order|the food))?\s+(?:to|at)|(?:(?:my|the)\s+)?(?:delivery\s+)?address\s+(?:is|should be)|change\s+(?:the\s+)?address\s+to)\s*:?\s+(.+)$/i.exec(message);
  if (!m) return null;
  const rest = message.slice(0, m.index).replace(/[\s,;.]+$/, '').trim();
  const raw = m[1]!.trim().replace(/[.!]+$/, '');
  if (/^(?:my\s+)?(?:home|saved|usual|default|normal|profile|regular)(?:\s+address)?(?:\s+please)?$/i.test(raw)) return { address: 'saved', rest };
  return { address: raw, rest };
}
