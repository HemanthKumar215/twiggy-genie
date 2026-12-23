// What someone can't have, read from the way people say it: "allergic to peanuts, milk and soy", "my son
// has a nut allergy", "lactose intolerant", "mujhe moongfali se allergy hai", "without dairy or soy".
//
// Code reads this, whichever planner runs, and it errs on the safe side: an allergy that names nothing
// next to it counts every allergen in the message, one that names nothing at all is asked about, and
// one the menus don't tag ("sesame") is kept under its own name so the person can be told.

import { ALLERGEN_NAMES, expandAllergen } from '../safety.ts';

export interface CannotHave {
  /** Said as an allergy or an intolerance: holds for the rest of the chat, whatever else the message asks. */
  allergic: string[];
  /** Those, plus "no nuts", "without dairy", "gluten-free": what to leave out of what is being ordered. */
  avoid: string[];
  /** The words it was said with: "peanut" in "peanut allergy" is not a wish for Peanut Chikki. */
  words: Set<string>;
  /** Onion or garlic: the menus say nothing about them, but Jain-friendly dishes have neither. */
  jain: boolean;
  /** An allergy was mentioned, but not to what. */
  unnamed: boolean;
}

const NAMES = ALLERGEN_NAMES.join('|');
/** Common allergens the menus don't tag. */
const UNTAGGED = 'rice|dal|urad|goat|grapes?|fruit|sesame|til|mustard|mushroom|coconut|corn|maize|fish|chicken|mutton|lamb|beef|pork|meat|tomato|brinjal|eggplant|onion|garlic|potato|lemon|citrus|orange|chickpea|chana|besan|lentil|celery|lupin|sulphite|sulfite|kiwi|mango|banana|strawberry|strawberries|berry|berries|pineapple|papaya|apple|chocolate|cocoa|msg|ajinomoto|capsicum|bell pepper|pepper|cinnamon|yeast|honey|cumin|turmeric|oats|spinach|peas|beans|okra|avocado|vinegar|food colou?r(?:ing)?|jackfruit';
/** Foods that people leave out because they don't like them: they only mean an allergen when an allergy is mentioned. */
const MILD = /^(?:paneer|butter|ghee|curd|yogh?urt|cream|tofu|maida|atta|semolina)$/;

const SEPARATOR = /\s*(?:[,/&+]|\b(?:and|or|nor|aur|ya|plus|as well as)\b)\s*/;
const LEAD_IN = /^(?:(?:any|all|some|the|a|an|my|other|both|either|even|also|to|with|of|in|like|kinds?|types?|sorts?|most|every|mostly|mainly|certain|raw|cow'?s?|eating|having|eat|eats|have|has|i|he|she|they|mujhe|usko|unko|mere|meri|mera|ko|hai|hain|is|are|was)\s+)+/;
const TAIL = '(?:products?|items?|things?|stuff|seeds?|oil|protein|flour|powder|allerg(?:y|ies)|at all|in (?:it|them|that|my food|the food|anything)|too|also|either|please|pls|se|ki|ka|ke|ko|hai|though)';
const WHOLE = new RegExp(`^(${NAMES}|${UNTAGGED})(?:s|es)?(?: ${TAIL})*$`);
const FIRST = new RegExp(`^(${NAMES}|${UNTAGGED})(?:s|es)?(?![a-z'])(?: ${TAIL}\\b)*`);
const LAST = new RegExp(`(?:^| )(${NAMES}|${UNTAGGED})(?:s|es)?$`);
const ANY = new RegExp(`(?<![a-z])(${NAMES})(?:s|es)?(?![a-z'])(?=(?: ([a-z]+))?)`, 'g');
/** A list ended and the rest of the sentence began: "... milk so get me a dosa". */
const GOES_ON = /^(?:so|but|get|give|order|send|bring|show|find|suggest|recommend|what|can|could|i|i'm|we|he|she|they|is|are|which|that|because|since|then|now|for|kuch|mujhe|do|chahiye|lunch|dinner|breakfast|food|something|anything|today|tonight|only|when|if|makes?)$/;

const ALLERGY = /\b(?:allerg(?:y|ies|ic)(?! (?:checks?|checking|filters?|settings?|warnings?|rules?|info\w*|profile|list)\b)|intoleran(?:t|ces?)|anaphyla\w+|hives|rash(?:es)?)\b/g;
const NOT_ALLERGIC = /\b(?:no|not|never|zero|without|don'?t|doesn'?t|isn'?t|aren'?t|haven'?t|hasn'?t|nobody|none|koi)(?: (?:do|does|have|has|got|any|other|known|food|really|actually|an?|the|kinds?|types?|of|to|be|am|is|are|us|specific|particular|major|serious|special))* $/;
const LINKS_ON = /^ ?(?:(?:reactions?|badly|severely|also|even|mostly|mainly) )*(?:to|of|from|with|against|is|are|was|when|if|after|like|such as|including|hai|hain|hoon|hu|[:-])(?! ?[,])\s*/;
const LINKS_BACK = /(?: (?:se|ki|ka|ke|ko|bahut|severe|bad|serious|mild|slight|strong|big|real|known|food|skin))+$/;
const NOT_FOOD = /\b(?:foods?|things?|stuff|lots?|most|many|few|anything|everything|nothing|something|none|no|it|that|this|them|those|these|both|dust|pollen|cats?|dogs?|bees?|latex|penicillin|aspirin|medicines?|perfume|people|work|mondays?|never|mind|skip|forget|know|idea|sure|don'?t|remember|bad|good|cold|hot|you|lol|haha)\b|\w{2,}ing\b/;

/** Ways of saying it without the word: "I react to soy", "eggs make me sick", "doodh suit nahi karta". */
const REACTS_TO = /\b(?:react(?:s|ed)?(?: badly)? to|reactions? to|(?:can'?t|cannot|can not|unable to) (?:digest|tolerate|process))\s+/;
const MAKES_ILL = /\s(?:makes? (?:me|him|her|them|us) (?:sick|ill|itch\w*|swell\w*|vomit|throw up|bloat\w*)|gives? (?:me|him|her|them) (?:an? )?(?:reaction|stomach ?ache|migraines?|asthma|hives)|(?:doesn'?t|does not|don'?t|do not) (?:suit|agree with) (?:me|him|her|them|us)|suit nahi|se (?:problem|dikkat|reaction|takleef|pareshani))\b/;

const CAN_NOT = "(?:can'?t|cannot|can not|couldn'?t|mustn'?t|must not|(?:am|is|are|'m|'s|'re) not (?:allowed|supposed|able) to|not allowed to)";
/** "My friend can't have gluten" is as firm as an allergy; "I don't want nuts" is about this dish. */
const MUST_NOT = new RegExp(`\\b${CAN_NOT} (?:have|eat|take|digest|handle|consume)\\s+$`);
const DOES_NOT = `(?:${CAN_NOT}|shouldn'?t|should not|won'?t|doesn'?t|does not|don'?t|do not|never|not)`;
const LEAVE_OUT = new RegExp(`\\b(?:no|without|avoid(?:ing|s)?|minus|zero|free (?:from|of)|nothing (?:with|containing)|leave out|exclud(?:e|ing)|hold|skip|${DOES_NOT} (?:have|eat|eats|take|tolerate|want|like|digest|handle|touch|consume|put|add|include|use))\\s+(?:the )?`, 'g');
const FREE_OF = new RegExp(`(?<![a-z])(${NAMES})s?[ -]?(?:free|less)(?![a-z])`, 'g');
const NAHI = /\s(?:nahi|nahin|nai|mat)\b/g;

/** Allergens named in a question that the menus have no tag for: "does it have sesame?" */
export const untaggedIn = (text: string) => [...new Set([...text.matchAll(new RegExp(`(?<![a-z])(${UNTAGGED})(?:s|es)?(?![a-z'])`, 'g'))].map((m) => m[1]!))];

const singular = (w: string) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

/** One letter added, missing, changed or swapped. */
export function nearly(a: string, b: string): boolean {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const x = a.slice(i), y = b.slice(i);
  return x.slice(1) === y.slice(1) || x.slice(1) === y || x === y.slice(1) || (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
}
const REAL_WORDS = /^(?:better|bitter|batter|cheat|dream|scream|creamy|green)$/;
/** "penuts" and "diary" are peanuts and dairy. */
const respell = (item: string) => item.replace(/[a-z]{5,}/g, (w) => (REAL_WORDS.test(w) ? w : ALLERGEN_NAMES.find((n) => n.length > 4 && nearly(singular(w), n)) ?? w));

/** The answer to "which allergy?": "peanuts", "milk and eggs", "it's sesame". Null when it names none. */
export function namedAllergens(answer: string, menuWords: ReadonlySet<string>): CannotHave | null {
  const said = cannotHave(answer, menuWords);
  const r = said.allergic.length || said.unnamed ? said : cannotHave(` allergic to ${answer.trim().replace(/^(?:(?:it'?s|its|to|only|just|mainly|i think|haan|yes|yeah|ok|okay)[ ,]+)+/, '')} `, menuWords);
  const names = r.allergic.filter((a) => expandAllergen(a).length || new RegExp(`^(?:${UNTAGGED})$`).test(a) || !a.split(' ').some((w) => menuWords.has(singular(w)))); // "masala dosa" is an order, not an answer
  return names.length ? { ...r, allergic: names, avoid: names, unnamed: false } : null;
}

/** `text` as the parser reads it (lower case, spelling fixed); `menuWords` tell "egg fried rice" from "egg, please". */
export function cannotHave(text: string, menuWords: ReadonlySet<string>): CannotHave {
  const allergic = new Set<string>(), avoid = new Set<string>(), words = new Set<string>();
  let jain = false;
  let unnamed = false;
  const note = (names: string[], stated: boolean) => {
    for (const name of names) {
      for (const w of name.split(' ')) words.add(singular(w));
      if (/^(?:onion|garlic)$/.test(name)) { jain = true; if (stated) allergic.add(name); continue; }
      const tags = expandAllergen(name);
      for (const a of tags.length ? tags : [singular(name)]) { avoid.add(a); if (stated) allergic.add(a); }
    }
  };
  const isDish = (next: string | undefined) => !!next && menuWords.has(singular(next));

  /** "peanuts, milk and soy so get me a dosa" -> peanut, milk, soy. */
  const listAfter = (rest: string, stated: boolean): string[] => {
    const out: string[] = [];
    for (const part of rest.split(SEPARATOR)) {
      let item = respell(part.replace(LEAD_IN, '').trim());
      while (item) {
        const m = FIRST.exec(item);
        if (!m) return out;
        item = item.slice(m[0].length).trim();
        const next = item.split(' ')[0]!;
        if (out.length && !expandAllergen(m[1]!).length && menuWords.has(m[1]!) && (isDish(next) || /\bpl(?:ease|s)$/.test(m[0]))) return out; // "peanuts, lemon rice please"
        // "milk eggs and nuts" has lost a comma; "peanuts, egg biryani please" is an allergy and an order.
        if (item && !FIRST.test(item) && !(out.length ? GOES_ON.test(next) : stated || !isDish(next))) return out;
        out.push(m[1]!);
        if (item && !FIRST.test(item)) return out;
      }
    }
    return out;
  };
  /** "mujhe milk aur peanut" -> milk, peanut: backwards, until something else comes first. */
  const listBefore = (lead: string): string[] => {
    const out: string[] = [];
    for (const part of lead.split(SEPARATOR).reverse()) {
      let item = respell(part.trim());
      for (let first = true; item; first = false) {
        const m = LAST.exec(item);
        if (!m || (!first && MILD.test(m[1]!))) return out; // "kadai paneer peanut allergy": the paneer is wanted
        out.unshift(m[1]!);
        item = item.slice(0, m.index).trim().replace(/^(?:an?|the|any|some|both|either|also|severe|bad|mild)$/, '');
      }
    }
    return out;
  };
  /** Allergens that are not part of a dish's name: "egg" in "egg fried rice" is one, "eggs" alone isn't. */
  const anywhere = (s: string) => [...s.matchAll(ANY)].filter((m) => !isDish(m[2]) && !MILD.test(m[1]!)).map((m) => m[1]!);

  const sentences = text.replace(/\s+/g, ' ').split(/[.;!?]+/).map((s) => s.trim()).filter(Boolean);
  for (const s of sentences) {
    const found = [...s.matchAll(ALLERGY)];
    for (const [i, m] of found.entries()) {
      const before = s.slice(i ? found[i - 1]!.index + found[i - 1]![0].length : 0, m.index);
      const after = s.slice(m.index + m[0].length, found[i + 1]?.index ?? s.length);
      const link = LINKS_ON.exec(after);
      if (NOT_ALLERGIC.test(before) || /^ (?:nahi|nahin|nai|none|no)\b/.test(after)) {
        if (link) for (const name of listAfter(after.slice(link[0].length), true)) words.add(singular(name)); // "not allergic to peanuts" isn't an order for them
        const but = /\b(?:except|besides|other than|apart from|but|only)\b(?: for| to)? (.+)/.exec(after);
        if (but) note(listAfter(but[1]!, true), true);
        continue;
      }
      const rest = link ? after.slice(link[0].length) : '';
      const names = [...listBefore(before.trimEnd().replace(LINKS_BACK, '')), ...(link ? listAfter(rest, true) : WHOLE.test(after.trim().split(SEPARATOR)[0]!) ? listAfter(after.trim(), true) : [])];
      if (!names.length) names.push(...anywhere(s));
      if (!names.length) names.push(...anywhere(text));
      if (!names.length && /^ (?:to|of|from) /.test(after)) { // "allergic to dragonfruit": not on any list, so in their own words
        const own = rest.split(SEPARATOR)[0]!.replace(LEAD_IN, '').replace(new RegExp(`(?: ${TAIL})+$`), '').split(' ');
        const upTo = own.findIndex((w) => GOES_ON.test(w));
        const name = own.slice(0, upTo < 0 ? 3 : upTo).join(' ');
        if (/^[\p{L}\p{M}' -]{3,30}$/u.test(name) && !NOT_FOOD.test(name)) names.push(name);
      }
      if (names.length) note(names, true);
      else unnamed = true;
    }
    if (/\bc(?:o)?eliac\b/.test(s)) note(['gluten'], true);
    const reacts = REACTS_TO.exec(s);
    if (reacts) note(listAfter(s.slice(reacts.index + reacts[0].length), true), true);
    const ill = MAKES_ILL.exec(s);
    if (ill) note(listBefore(s.slice(0, ill.index)), true);

    // "No chicken" and "no paneer" are about dishes, and the planner leaves those out by name. "No potatoes" is for the checks.
    const leaveOut = (names: string[], firm = false) => note(names.filter((n) => /^(?:onion|garlic)$/.test(n) || (expandAllergen(n).length ? !MILD.test(n) || (firm && !menuWords.has(n)) : !menuWords.has(n))), firm);
    for (const m of s.matchAll(LEAVE_OUT)) {
      const rest = s.slice(m.index + m[0].length);
      if (rest.split(SEPARATOR)[0]) leaveOut(listAfter(rest, false), MUST_NOT.test(m[0].replace(/the $/, ''))); // "no, egg biryani" corrects something, it leaves nothing out
    }
    for (const m of s.matchAll(FREE_OF)) {
      const lead = s.slice(0, m.index);
      leaveOut([m[1]!, ...(/(?:\b(?:and|or|aur)|[,&/]) ?$/.test(lead) ? listBefore(lead) : [])]);
    }
    for (const m of s.matchAll(NAHI)) leaveOut(listBefore(s.slice(0, m.index)));
  }
  if (/(?<!\b(?:not|non|isn'?t|never)[ -]?(?:an? )?)\bvegan\b/.test(text)) { avoid.add('dairy'); avoid.add('egg'); }
  // A question about allergies isn't someone telling us about theirs.
  if (allergic.size || jain || /\?\s*$/.test(text) || /^\s*(?:what|which|do|does|is|are|can|how)\b/.test(text)) unnamed = false;
  return { allergic: [...allergic], avoid: [...avoid], words, jain, unnamed };
}
