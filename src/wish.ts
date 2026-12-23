// What the words of a search ask for. They are read by the same parser as a chat message, so
// "something spicy under 300, no peanuts" sets a spice level, a price and an allergen, and
// "hakka noodles from Sweet Junction 91" names a dish and a restaurant.

import type { Commerce } from './commerce.ts';
import { normalizeCity } from './config.ts';
import { cannotHave, nearly } from './agent/allergies.ts';
import { readAmounts } from './agent/amounts.ts';
import { noConstraints, parse, readable, splitRefusals, withoutFood, type MissingFood, type OrderConstraints } from './agent/nlu.ts';
import { baseName, dishNames, dishVocabulary, EVERYDAY, LIGHT, MOODS, placeNames, stem, UNDERSTOOD } from './agent/words.ts';

export interface Wish {
  /** Dishes, each as the words its name must have. */
  dishes: string[][];
  /** "dosa or idli": one of them will do. */
  either: boolean;
  /** "properly filling": the dishes are examples of that, nobody asked for them by name. */
  suits: string | null;
  /** A cuisine, or a word of its name: "Chinese", "indian". */
  cuisine: string | null;
  /** A restaurant, as it was written. */
  place: string | null;
  /** Foods no menu has: "pizza". */
  missing: MissingFood[];
  /** Everything else that was said: price, minutes, spice, diet, allergens. */
  c: OrderConstraints;
  /** Words that mean nothing here: "mushroom". */
  unknown: string[];
}

/** Words in dish names that don't say which dish. */
export const NOT_A_DISH = new Set(['veg', 'special', 'combo', 'large', 'regular', 'coastal', 'and', 'with']);
/** Words around a search that say nothing about the food. */
const AROUND = /^(?:from|by|near|restaurants?|places?|outlets?|shops?|joints?|eatery|eateries|called|named|has|having|serves?|serving|sells?|who|menus?|options?|list|results?|twiggy)$/;
/** Longer searches are cut here: nobody types more, and the parser shouldn't have to read it. */
const LONGEST = 300;

function read(commerce: Commerce, text: string): Wish {
  const vocab = dishVocabulary(commerce), places = placeNames(commerce);
  const p = parse(text, vocab, dishNames(commerce), places);
  const c = p.kind === 'order' || p.kind === 'restaurants' ? { ...p.c } : { ...(p.kind === 'swap' && p.orElse ? p.orElse : noConstraints()) };
  const missing = p.kind === 'order' ? p.missing : [];
  const { wanted } = splitRefusals(text);
  const cannot = cannotHave(text, vocab).words;

  const from = p.kind === 'menu' && p.restaurantText && places.test(p.restaurantText) ? p.restaurantText : c.restaurantText;
  const place = from && !normalizeCity(from) ? from : null; // "dosa from Pune" names a city

  let dishes = p.kind === 'order' ? p.items.map((i) => i.terms) : [];
  let either = p.kind === 'order' && p.either;
  // Dish words the parser put in no dish: no menu has a "paneer dosa", and "masala" alone names several.
  const said = p.kind === 'order' && c.dishTerms.length ? c.dishTerms
    : c.cuisine || place ? [] : wanted.split(/[^a-z]+/).map(stem).filter((w) => vocab.has(w) && !NOT_A_DISH.has(w) && !cannot.has(w));
  const unlisted = missing.flatMap((m) => m.name.split(' ').map(stem));
  const over = [...new Set(said)].filter((w) => !dishes.flat().includes(w) && !unlisted.includes(w));
  if (over.length) dishes.push(over);

  let cuisine = dishes.length || missing.length ? null : c.cuisine;
  const open = !dishes.length && !cuisine && !place && !missing.length;
  const mood = open ? MOODS.find((m) => m.says.test(wanted)) : undefined;
  const suits = mood?.want ?? (open && c.light ? 'light' : null);
  if (suits) {
    either = true;
    dishes = mood ? mood.dishes.map((name) => name.toLowerCase().split(' ').map(stem)) : dishNames(commerce).filter((n) => LIGHT.test(n.join(' ')));
    if (mood?.mild && c.minSpice === null) c.maxSpice = 2;
  }

  let rest = readAmounts(text, places).rest;
  for (const known of [place, c.avoidPlace, mood && mood.says.exec(wanted)![0]]) if (known) rest = rest.replace(known, ' ');
  let unknown = [...new Set(withoutFood(rest).match(/[\p{L}\p{M}']{2,}/gu) ?? [])]
    .filter((w) => !EVERYDAY.has(w) && !UNDERSTOOD.has(w) && !AROUND.test(w) && !vocab.has(stem(w)) && !cannot.has(stem(w)) && !normalizeCity(w));
  if (open && !suits) { // "indian" is a word of two cuisines
    cuisine = unknown.find((w) => [...commerce.restaurants.values()].some((r) => r.cuisine.toLowerCase().split(' ').includes(w))) ?? null;
    unknown = unknown.filter((w) => w !== cuisine);
  }
  return { dishes, either, suits, cuisine, place, missing, c, unknown };
}

export function readWish(commerce: Commerce, query = ''): Wish {
  let text = readable(String(query).slice(0, LONGEST));
  const id = text.trim().toUpperCase(), dish = commerce.dishes.get(id);
  if (commerce.restaurants.has(id)) return { ...read(commerce, ''), place: id };
  if (dish) text = ` ${baseName(dish.name).toLowerCase()} `;
  const wish = read(commerce, text);
  if (!wish.unknown.length) return wish;
  // "choc", "manchuran": a word nobody knows may be the start of one on the menus, or a letter off.
  const onMenus = [...new Set(dishNames(commerce).flat())];
  const starts: string[] = [];
  let fixed = text;
  for (const w of wish.unknown) {
    const begins = onMenus.filter((k) => k.startsWith(w));
    const meant = begins.length === 1 ? begins[0]! : w.length > 4 ? onMenus.find((k) => k.length > 4 && nearly(stem(w), k)) : undefined;
    if (meant) fixed = fixed.replace(new RegExp(`(?<![a-z])${w}(?![a-z])`, 'g'), meant); else starts.push(...begins);
  }
  if (fixed !== text) return read(commerce, fixed);
  if (starts.length && wish.unknown.length === 1 && !wish.dishes.length) return { ...wish, dishes: starts.map((w) => [w]), either: true, unknown: [] };
  return wish;
}
