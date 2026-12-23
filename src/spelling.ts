// Common alternative spellings of the dishes on the menus, so "biriyani", "idly" and "panipuri"
// find what people mean, and the Hinglish names of ingredients ("doodh", "moongfali"). Used by
// search, for every MCP client, and by Genie's parser. Hindi script is turned into Latin letters first.

import { fromHindi } from './hindi.ts';

const SPELLINGS: [RegExp, string][] = [
  [/\b(?:biriyani|biriani|biryni|birayni|biryanni|briyani|bryani|biryaani|byriani|beriyani|biryanis?)\b/g, 'biryani'],
  [/\b(?:idly|idlys|idlies|idlee|idlis)\b/g, 'idli'],
  [/\b(?:dosai|dossa|dhosa|thosai|dosas)\b/g, 'dosa'],
  [/\b(?:vadapav|vada ?pao|wada ?pav|vada ?pau)\b/g, 'vada pav'],
  [/\b(?:wada|vadai|vade|wadas|vadas)\b/g, 'vada'],
  [/\b(?:pavbhaji|pao ?bhaji|pau ?bhaji)\b/g, 'pav bhaji'],
  [/\b(?:panipuri|pani ?poori|gol ?gapp[ae]s?|puchka|phuchka)\b/g, 'pani puri'],
  [/\b(?:bhelpuri|bhel ?poori)\b/g, 'bhel puri'],
  [/\b(?:chhole|choley|cholle|chola)\b/g, 'chole'],
  [/\b(?:bhatur[ae]|bhatoor[ae]|batur[ae])\b/g, 'bhature'],
  [/\b(?:parantha|parotta|porotta|parata|parathas)\b/g, 'paratha'],
  [/\b(?:panner|panneer|panir|paner)\b/g, 'paneer'],
  [/\b(?:sambhar|sambaar)\b/g, 'sambar'],
  [/\b(?:kichdi|kichadi|khichri|khichadi)\b/g, 'khichdi'],
  [/\b(?:makhni|makhanwala)\b/g, 'makhani'],
  [/\b(?:daal|dhal)\b/g, 'dal'],
  [/\b(?:manchuria|manchurain|munchurian)\b/g, 'manchurian'],
  [/\b(?:szechuan|szechwan|sichuan|schezuan|shezwan|sezwan)\b/g, 'schezwan'],
  [/\b(?:chow ?mein|noodels|noodle)\b/g, 'noodles'],
  [/\b(?:gulab ?jamoon|gulabjamuns?|gulab jamuns)\b/g, 'gulab jamun'],
  [/\bras malai\b/g, 'rasmalai'],
  [/\b(?:chiken|chikken|chickn|chikn|chkn|murgh)\b/g, 'chicken'],
  [/\b(?:muton|muttn|mutten|motton|gosht)\b/g, 'mutton'],
  [/\b(?:shrimps?|jhinga|prawns)\b/g, 'prawn'],
  [/\b(?:chawal|chaval)\b/g, 'rice'],
  [/\b(?:uppma|uppuma)\b/g, 'upma'],
  [/\b(?:aaloo|alu)\b/g, 'aloo'],
  [/\b(?:kadhai|karahi)\b/g, 'kadai'],
  [/\btika\b/g, 'tikka'],
  [/\b(?:chilly|chili) (?=paneer\b)/g, 'chilli '],
  [/\b(?:deserts?|desert) (?=under|below|please|from)|\bdeserts?\s*$/g, 'dessert '],
  [/\b(?:s(?:o|u)?m(?:e)?th(?:i?n?g|in|n)|smth)\b/g, 'something'], [/\b(?:undr|unda|undar)\b/g, 'under'], [/\b(?:pl[sz]+|pleez|plse)\b/g, 'please'],
  // Ingredients, mostly heard in "... se allergy hai" and "bina ...".
  [/\b(?:m(?:oo|u)n?g[ -]?(?:ph|f)al(?:i|y|ee)|(?:sing|sheng) ?dana)\b/g, 'peanut'],
  [/\b(?:doodh|dudh)\b/g, 'milk'],
  [/\b(?:andaa?|ande)\b/g, 'egg'],
  [/\bkaju\b/g, 'cashew'], [/\bbadam\b/g, 'almond'], [/\bakhrot\b/g, 'walnut'], [/\b(?:dry ?fruits?|mewa|meva)\b/g, 'nuts'],
  [/\bgeh(?:u|oo)n?\b/g, 'wheat'], [/\bdahi\b/g, 'curd'], [/\b(?:kekda|crabs)\b/g, 'crab'],
  [/\b(?:pyaa?[zj]|kanda)\b/g, 'onion'], [/\bl[ae]h?sun\b/g, 'garlic'],
  [/\b(?:al+er[gj]ik|al+ergic|al+argic)\b/g, 'allergic'], [/\b(?:al+er[gj](?:y|i|ey|ee)|al+[ae]rj[iy]|el+er[gj]y)\b/g, 'allergy'],
  [/\b([a-z]+(?: (?:aur|ya|and|or) [a-z]+)*) ke bina\b/g, 'without $1'], [/\bbina\b/g, 'without'],
];

/** Lower-case text in, the same text with menu spellings out. */
export function fixSpelling(text: string): string {
  let s = fromHindi(text);
  for (const [pattern, name] of SPELLINGS) s = s.replace(pattern, name);
  return s;
}
