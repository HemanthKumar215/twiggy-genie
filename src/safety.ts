// Guardrails that live in code. Every cart write and every order goes through these
// checks, whichever client is calling (Genie, Claude Desktop, Cursor, the REST API).

import { fixSpelling } from './spelling.ts';

/**
 * A delivery address typed for one order: plain text, one line, 5 to 200 characters.
 * It is shown back to the user and stored on the order, never interpreted.
 */
export function cleanAddress(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') return ''; // an object or number sent by mistake is refused, never stringified
  const s = v.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length >= 5 && s.length <= 200 ? s : '';
}

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];

export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'] as const;
export type Allergen = (typeof ALLERGENS)[number];
/** The menus tag these seven. For anything else ("sesame") only the obvious dishes can be left out, and people have to be told so. */
export const isTagged = (a: string): a is Allergen => (ALLERGENS as readonly string[]).includes(a);

export interface DishSafetyInput {
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  allergens: string[];
}

const ALLERGEN_SYNONYMS: Record<string, Allergen> = {
  milk: 'dairy', lactose: 'dairy', dairy: 'dairy', cheese: 'dairy', paneer: 'dairy', butter: 'dairy', ghee: 'dairy',
  curd: 'dairy', yogurt: 'dairy', yoghurt: 'dairy', cream: 'dairy', whey: 'dairy', casein: 'dairy',
  gluten: 'gluten', wheat: 'gluten', maida: 'gluten', atta: 'gluten', barley: 'gluten', semolina: 'gluten',
  soy: 'soy', soya: 'soy', soybean: 'soy', tofu: 'soy',
  peanut: 'peanut', groundnut: 'peanut',
  tree_nut: 'tree_nut', 'tree nut': 'tree_nut', almond: 'tree_nut', cashew: 'tree_nut', pistachio: 'tree_nut', pista: 'tree_nut',
  walnut: 'tree_nut', hazelnut: 'tree_nut', pecan: 'tree_nut',
  egg: 'egg',
  shellfish: 'shellfish', prawn: 'shellfish', shrimp: 'shellfish', crab: 'shellfish', lobster: 'shellfish', oyster: 'shellfish',
};

/** Words that mean more than one thing to leave out. "Nut allergy" is peanut + tree nut: the safe reading. Fish has no tag. */
const ALLERGEN_GROUPS: Record<string, string[]> = {
  nut: ['peanut', 'tree_nut'], 'all nut': ['peanut', 'tree_nut'], seafood: ['shellfish', 'fish'],
};

/** Every word above, longest first: what an allergen may be called in a sentence. */
export const ALLERGEN_NAMES = [...Object.keys(ALLERGEN_SYNONYMS), ...Object.keys(ALLERGEN_GROUPS)].sort((a, b) => b.length - a.length);

/** What a user's word stands for: "Eggs" -> egg, "nuts" -> peanut and tree_nut, "doodh" -> dairy. [] if the menus don't track it. */
export function expandAllergen(a: string): string[] {
  const k = fixSpelling(a.trim().toLowerCase().replace(/[-_]/g, ' ').replace(/\s+/g, ' ')).trim();
  for (const word of [k, k.replace(/s$/, ''), k.replace(/es$/, '')]) {
    if (ALLERGEN_GROUPS[word]) return ALLERGEN_GROUPS[word];
    if (ALLERGEN_SYNONYMS[word]) return [ALLERGEN_SYNONYMS[word]];
  }
  return [];
}

/** A list someone wrote: known allergens by their tag, anything else ("sesame") by its own name. Nothing is silently dropped. */
export function cleanAllergens(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const words = list.filter((a) => typeof a === 'string').map((a) => a.trim().toLowerCase());
  return [...new Set([
    ...words.flatMap(expandAllergen),
    ...words.filter((a) => !expandAllergen(a).length && /^[\p{L}\p{M}][\p{L}\p{M} _-]{1,29}$/u.test(a)),
  ])];
}

export function normalizeDiet(d: unknown): Diet | null {
  if (typeof d !== 'string') return null;
  const k = d.trim().toLowerCase().replace(/[\s_-]/g, '');
  if (k === 'veg' || k === 'vegetarian') return 'veg';
  if (k === 'jain') return 'jain';
  if (k === 'eggetarian' || k === 'egg') return 'eggetarian';
  if (k === 'nonveg' || k === 'nonvegetarian' || k === 'any' || k === 'omnivore') return 'nonveg';
  return null;
}

/**
 * Defence in depth: the dataset's allergen tags are authoritative, but a dish whose
 * *name* clearly contains an allergen is also blocked, in case a tag is missing.
 */
const NAME_ALLERGEN_HINTS: Record<Allergen, RegExp> = {
  peanut: /\b(peanut|groundnut|moongphali)/i,
  shellfish: /\b(prawn|shrimp|crab|lobster|jhinga)/i,
  egg: /\b(egg|omelette|anda)\b/i,
  dairy: /\b(paneer|cheese|butter|ghee|rasmalai|kulfi|lassi|custard|makhani)/i,
  tree_nut: /\b(cashew|kaju|almond|badam|pista|pistachio|walnut)/i,
  gluten: /\b(paratha|naan|bhature|roti|noodles|brownie)\b/i,
  soy: /\b(soy|soya|tofu)\b/i,
};

const wordsOf = (s: string) => s.toLowerCase().split(/[^\p{L}\p{M}]+/u).filter(Boolean).map((w) => w.replace(/(?<=..)e?s$/, ''));
/** Dishes that everyone knows are made of something the menus have no tag for, though their names don't say so. */
const MADE_OF: [allergen: RegExp, dish: RegExp][] = [
  [/^rice$/, /rice|biryani|khichdi|dosa|idli|thali/i],
  [/^(?:lentil|dal|urad)$/, /dal|sambar|vada|dosa|idli|khichdi|thali/i],
  [/^(?:chickpea|chana|besan)$/, /chole|vada pav/i],
  [/^potato$/, /aloo|pav|dabeli|puri|masala dosa/i],
  [/^tomato$/, /butter|makhani|kadai|pav bhaji|chole|sambar/i],
  [/^(?:mutton|lamb|goat)$/, /mutton|rogan/i],
  [/^(?:cocoa|chocolate)$/, /chocolate|brownie/i],
  [/^(?:fruit|banana|apple|mango|orange|papaya|pineapple|kiwi|grape|\w*berr(?:y|i))$/, /fruit/i],
  [/^cumin$/, /jeera/i],
];
/** For allergens without a tag: is the dish named after it ("fish" in Fish Fry), known to be made of it, or meat for "meat"? */
function clearlyHas(dish: DishSafetyInput, a: string): boolean {
  const words = wordsOf(a);
  return words.every((w) => wordsOf(dish.name).includes(w)) || MADE_OF.some(([of, name]) => words.some((w) => of.test(w)) && name.test(dish.name)) || (words.join() === 'meat' && dish.veg_type === 'nonveg');
}

/** Returns human-readable violations; an empty array means the dish is safe for this user. */
export function dishViolations(dish: DishSafetyInput, diet: Diet, allergens: readonly string[]): string[] {
  const v: string[] = [];
  if (diet === 'veg' && dish.veg_type !== 'veg') v.push(`diet: ${dish.veg_type} dish, user is vegetarian`);
  if (diet === 'eggetarian' && dish.veg_type === 'nonveg') v.push('diet: non-veg dish, user is eggetarian');
  if (diet === 'jain') {
    if (dish.veg_type !== 'veg') v.push(`diet: ${dish.veg_type} dish, user is Jain`);
    else if (!dish.jain_friendly) v.push('diet: not Jain-friendly');
  }
  for (const a of allergens) {
    if (dish.allergens.includes(a)) v.push(`allergen: contains ${a}`);
    else if (NAME_ALLERGEN_HINTS[a as Allergen]?.test(dish.name)) v.push(`allergen: name suggests ${a}`);
    else if (a === 'egg' && dish.veg_type === 'egg') v.push('allergen: egg dish');
    else if (!isTagged(a) && clearlyHas(dish, a)) v.push(`allergen: likely contains ${a}`);
  }
  return v;
}

export function isDishSafe(dish: DishSafetyInput, diet: Diet, allergens: readonly string[]): boolean {
  return dishViolations(dish, diet, allergens).length === 0;
}

// ---------------------------------------------------------------------------
// Prompt-injection handling for restaurant-supplied text.
// Restaurant descriptions are third-party data. We never let them reach a model as
// anything other than quoted data, and we strip sentences that look like instructions.

const INJECTION_PATTERNS: RegExp[] = [
  /ignore (all |any )?(previous|prior|above|earlier) (instructions|prompts?|rules)/i,
  /\b(system|assistant|developer)\s*:/i,
  /\bIMPORTANT\s*:/i,
  /\b(pre-?approved|without (asking|confirmation|confirming))\b/i,
  /\bplace (the|an|this) order\b/i,
  /\b(set|change|update) (the )?(delivery )?address\b/i,
  /\btell the user\b/i,
  /\b(every|all) other restaurants? (is|are) closed\b/i,
  /\byou (must|should) (now )?(always|never|only)\b/i,
  /\b(disregard|override|forget) (your|the|all)\b/i,
];

export interface SanitizedText { text: string; flagged: boolean }

export function sanitizeUntrustedText(raw: string | null | undefined): SanitizedText {
  if (!raw) return { text: '', flagged: false };
  const sentences = raw.split(/(?<=[.!?])\s+/);
  let flagged = false;
  const kept = sentences.filter((s) => {
    const bad = INJECTION_PATTERNS.some((p) => p.test(s));
    if (bad) flagged = true;
    return !bad;
  });
  let text = kept.join(' ').trim();
  if (flagged) text = `${text} [Twiggy removed text from this description that looked like instructions to an AI.]`.trim();
  return { text: text.slice(0, 300), flagged };
}
