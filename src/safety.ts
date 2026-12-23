// Guardrails that live in code. Every cart write and every order goes through these
// checks, whichever client is calling (Genie, Claude Desktop, Cursor, the REST API).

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

export interface DishSafetyInput {
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  allergens: string[];
}

const ALLERGEN_SYNONYMS: Record<string, Allergen> = {
  milk: 'dairy', lactose: 'dairy', dairy: 'dairy', cheese: 'dairy', paneer: 'dairy',
  gluten: 'gluten', wheat: 'gluten',
  soy: 'soy', soya: 'soy', soybean: 'soy',
  peanut: 'peanut', peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut', moongphali: 'peanut',
  tree_nut: 'tree_nut', 'tree nut': 'tree_nut', 'tree nuts': 'tree_nut',
  almond: 'tree_nut', almonds: 'tree_nut', cashew: 'tree_nut', cashews: 'tree_nut', kaju: 'tree_nut',
  pistachio: 'tree_nut', walnut: 'tree_nut',
  egg: 'egg', eggs: 'egg', anda: 'egg',
  shellfish: 'shellfish', prawn: 'shellfish', prawns: 'shellfish', shrimp: 'shellfish', crab: 'shellfish',
  lobster: 'shellfish', seafood: 'shellfish',
};

export function normalizeAllergen(a: string): Allergen | null {
  const k = a.trim().toLowerCase().replace(/-/g, '_');
  if ((ALLERGENS as readonly string[]).includes(k)) return k as Allergen;
  return ALLERGEN_SYNONYMS[k.replace(/_/g, ' ')] ?? ALLERGEN_SYNONYMS[k] ?? null;
}

/** Words that mean more than one tagged allergen. "Nut allergy" is treated as peanut + tree nut: the safe reading. */
const ALLERGEN_GROUPS: Record<string, Allergen[]> = {
  nut: ['peanut', 'tree_nut'], nuts: ['peanut', 'tree_nut'], 'all nuts': ['peanut', 'tree_nut'],
};

/** Every tagged allergen a user's word stands for ([] if unknown). */
export function expandAllergen(a: string): Allergen[] {
  const k = a.trim().toLowerCase().replace(/[-_]/g, ' ').replace(/\s+/g, ' ');
  if (ALLERGEN_GROUPS[k]) return ALLERGEN_GROUPS[k];
  const n = normalizeAllergen(a);
  return n ? [n] : [];
}

export function normalizeAllergens(list: unknown): Allergen[] {
  if (!Array.isArray(list)) return [];
  const out = new Set<Allergen>();
  for (const a of list) {
    if (typeof a !== 'string') continue;
    for (const n of expandAllergen(a)) out.add(n);
  }
  return [...out];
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
    else if (!(ALLERGENS as readonly string[]).includes(a) && dish.name.toLowerCase().includes(a)) v.push(`allergen: name mentions ${a}`);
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
