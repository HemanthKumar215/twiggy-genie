// Intent parser for English and Hinglish food-ordering messages (Hindi script is read as Hinglish).
// Used by the deterministic planner, and by the orchestrator to tell a yes from everything else.
// Allergies are read in allergies.ts, budgets, minutes and head counts in amounts.ts, addresses and
// times of day in delivery.ts.
//
// The rule it encodes for "ask or act": a request ("get me a dosa") is acted on, a question
// ("is it spicy?", "do you have dosa?") is answered and never changes the cart, and a message
// with nothing to go on gets one clarifying question.

import { expandAllergen } from '../safety.ts';
import { fromHindi } from '../hindi.ts';
import { fixSpelling } from '../spelling.ts';
import { readAmounts } from './amounts.ts';
import { isWholeDish } from './answers.ts';
import { cannotHave, untaggedIn } from './allergies.ts';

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
  [/\b(healthy|salad|diet food|low[- ]cal)\b/, 'Healthy'],
  [/\b(seafood|sea food|coastal)\b/, 'Seafood'],
  [/\b(dessert|desserts|sweet|sweets|sweet tooth|gooey|sugary|mithai|meetha)\b/, 'Desserts'],
];

/** Regions people name instead of a cuisine: "something from Kerala". */
const REGIONS: [RegExp, string][] = [
  [/\b(kerala|tamil(?: ?nadu)?|andhra|telangana|karnataka|udupi|kannada|malayali)\b/, 'South Indian'],
  [/\b(punjab|kashmir|kashmiri|lucknow|lucknowi|awadhi|amritsar|amritsari|rajasthan|rajasthani)\b/, 'North Indian'],
  [/\b(china|sichuan|canton(?:ese)?)\b/, 'Chinese'],
  [/\b(goa|goan|mangalore(?:an)?|konkan)\b/, 'Seafood'],
];

/**
 * Popular foods that are on no menu in the dataset, the cuisine that comes closest (null: a drink,
 * nothing does) and the dishes most like them, so "pasta" gets noodles and not just anything Chinese.
 */
const NOT_ON_MENUS: [RegExp, string | null, string[]][] = [
  [/\b(burgers?|sandwich(?:es)?|hot dogs?)\b/, 'Street Food', ['Vada Pav', 'Dabeli', 'Pav Bhaji']],
  [/\b(samosas?|kachori|pakoras?|pakodas?|aloo tikki|dhokla)\b/, 'Street Food', ['Medu Vada', 'Vada Pav', 'Dabeli']],
  [/\b(frankie|shawarma|tacos?|burritos?|wraps?)\b/, 'Street Food', ['Chicken Kathi Roll', 'Vada Pav', 'Dabeli']],
  [/\b(sev puri|dahi puri|nachos)\b/, 'Street Food', ['Pani Puri', 'Bhel Puri', 'Sprouts Chaat']],
  [/\b(pizzas?|french fries|fries)\b/, 'Street Food', ['Pav Bhaji', 'Aloo Paratha', 'Vada Pav']],
  [/\b(pasta|spaghetti|ramen|maggi)\b/, 'Chinese', ['Veg Hakka Noodles', 'Schezwan Fried Rice']],
  [/\b(momos?|spring rolls?|dim sum|dumplings?)\b/, 'Chinese', ['Veg Manchurian', 'Chilli Paneer']],
  [/\b(chicken 65|gobi 65|paneer 65|chill?[iy] chicken|chicken lollipop)\b/, 'Chinese', ['Kung Pao Chicken', 'Chilli Paneer', 'Veg Manchurian']],
  [/\b(sushi|fried chicken|chicken wings)\b/, 'Chinese', ['Kung Pao Chicken', 'Schezwan Fried Rice']],
  [/\b(soup)\b/, 'Chinese', ['Idli Sambar', 'Dal Makhani']],
  [/\b(naan|roti|chapati|kulcha)\b/, 'North Indian', ['Aloo Paratha', 'Chole Bhature']],
  [/\b(palak paneer|matar paneer|shahi paneer|malai kofta|kofta)\b/, 'North Indian', ['Paneer Butter Masala', 'Kadai Paneer']],
  [/\b(tandoori \w+|kebabs?|kababs?|haleem|nihari|korma|chicken tikka|tikka masala)\b/, 'North Indian', ['Butter Chicken', 'Rogan Josh', 'Paneer Butter Masala']],
  [/\b(rajma|kadhi)\b/, 'North Indian', ['Dal Makhani', 'Chole Bhature']],
  [/\b(curd rice|pulao|pulav)\b/, 'North Indian', ['Veg Dum Biryani', 'Jeera Rice', 'Lemon Rice']],
  [/\b(uttapam|appam)\b/, 'South Indian', ['Masala Dosa', 'Idli Sambar']],
  [/\b(poha|pongal|puttu|bisi bele bath)\b/, 'South Indian', ['Rava Upma', 'Millet Khichdi', 'Idli Sambar']],
  [/\b(ice ?cream|kheer|kulfi|payasam)\b/, 'Desserts', ['Fruit Custard', 'Rasmalai']],
  [/\b(cakes?|donuts?|doughnuts?|pastry|pastries|cheesecake)\b/, 'Desserts', ['Chocolate Brownie', 'Rasmalai']],
  [/\b(halwa|jalebi|ladd?oos?|laddus?|barfi)\b/, 'Desserts', ['Gulab Jamun', 'Rasmalai', 'Peanut Chikki']],
  [/\b(lassi|chai|tea|coffee|juice|milkshake|shake|coke|pepsi|soda|cold drinks?|soft drinks?|water bottle|buttermilk|chaas|beer|wine)\b/, null, []],
];

/** "A snack to go with my tea": they have the tea. */
const DRINK_AT_HAND = /\bgo(?:es|ing)? (?:well |nicely |great )?with (?:[a-z]+ ){0,3}?(?:tea|chai|coffee|beer|wine|drinks?|coke|lassi)\b|\b(?:tea|chai|coffee|beer|wine|drinks?) (?:ke|k) saa?th\b|\b(?:tea|chai|coffee)[- ]?(?:time|break)\b/g;

/** A message without the cuisines, regions and foods named in it. */
export const withoutFood = (t: string) => [...CUISINES, ...REGIONS, ...NOT_ON_MENUS].reduce((s, [re]) => s.replace(new RegExp(re, 'g'), ' '), t);

/** Is this one of the popular foods that no menu has? */
export const isUnlistedFood = (text: string) => NOT_ON_MENUS.some(([re]) => re.test(text.toLowerCase()));

export interface OrderConstraints {
  quantity: number | null;
  maxTotal: number | null;
  maxEta: number | null;
  minSpice: number | null;
  maxSpice: number | null;
  light: boolean;
  vegOnly: boolean;
  jain: boolean;
  /** "Veg biryani", "mushroom biryani": the one called Veg comes before any other. */
  vegDish: boolean;
  /** "something non veg": with meat or fish. */
  nonVeg: boolean;
  allergens: string[];
  cuisine: string | null;
  meal: 'breakfast' | 'lunch' | 'dinner' | 'snack' | null;
  dishTerms: string[];
  restaurantText: string | null;
  recommend: boolean;
  wantsFast: boolean;
  wantsCheap: boolean;
  /** "From the closest restaurant", "near me". */
  near: boolean;
  /** "the cheapest dosa": price decides, not the rating. */
  cheapest: boolean;
  /** "the spiciest thing you have", "not spicy at all": as far that way as the menus go. */
  furthest: boolean;
  /** "large", "regular", "combo", "special": preferred when the menu has it. */
  size: string | null;
  /** "I don't want dosa", "nothing fried": what to leave out. */
  avoid: Avoided[];
  avoidCuisines: string[];
  /** "not from Chaat Hub 1" */
  avoidPlace: string | null;
}
/** Constraints for a message that sets none. */
export const noConstraints = (): OrderConstraints => ({
  quantity: null, maxTotal: null, maxEta: null, minSpice: null, maxSpice: null, light: false, vegOnly: false, vegDish: false, jain: false, nonVeg: false, allergens: [],
  cuisine: null, meal: null, dishTerms: [], restaurantText: null, recommend: false, near: false, wantsFast: false, wantsCheap: false, cheapest: false, furthest: false, size: null,
  avoid: [], avoidCuisines: [], avoidPlace: null,
});

/** One thing the person doesn't want: what they called it, and the dish names it rules out. */
export interface Avoided { name: string; words: string[][] }

/** veg: "veg noodles and chicken" wants the noodles to be veg, not the whole order. */
export interface DishRequest { terms: string[]; quantity: number | null; veg?: true }
/** A food on no menu here. near: the closest cuisine, null for a drink, '' for something the parser has never heard of. */
export interface MissingFood { name: string; near: string | null; like: string[] }
export type Topic = 'spice' | 'allergens' | 'veg' | 'price' | 'eta' | 'rating' | 'restaurant' | 'address' | 'dish';

export type Parsed =
  | { kind: 'track' }
  | { kind: 'cancel_order' }
  | { kind: 'usual' }
  | { kind: 'show_cart' }
  | { kind: 'checkout' }
  | { kind: 'clear_cart' }
  | { kind: 'set_qty'; quantity: number; target: string | null; relative?: boolean }
  | { kind: 'swap'; target: string | null; lessSpicy: boolean; moreSpicy: boolean; cheaper: boolean; faster: boolean; different: boolean; size: 'large' | 'regular' | null; replacement: string | null; orElse: OrderConstraints | null; same?: boolean; atMost?: number }
  | { kind: 'remove'; target: string }
  /** "As many as fit my budget". `of`: the dish, if they named it. */
  /** `fewer`: they want to spend less, so never more of it. */
  | { kind: 'fit'; maxTotal: number | null; fewer: boolean; of: Extract<Parsed, { kind: 'order' }> | null }
  | { kind: 'too_much' }
  | { kind: 'joins' }
  | { kind: 'greeting' }
  | { kind: 'help' }
  | { kind: 'thanks' }
  | { kind: 'yes' }
  | { kind: 'no' }
  | { kind: 'profile' }
  | { kind: 'menu'; restaurantText: string | null }
  | { kind: 'restaurants'; c: OrderConstraints }
  /** list: "which dishes contain dairy?", and not "does it?" */
  | { kind: 'about'; topic: Topic; terms: string[]; allergens: string[]; list?: boolean }
  | { kind: 'question' }
  | { kind: 'order'; add: boolean; c: OrderConstraints; ambiguous: boolean; items: DishRequest[]; missing: MissingFood[]; offerOnly: boolean; either: boolean };

export function parseNumber(w: string | undefined): number | null {
  if (!w) return null;
  if (/^\d+$/.test(w)) return Number(w);
  return NUMBER_WORDS[w.toLowerCase()] ?? null;
}

/** A message as everything below reads it: lower case, usual spellings, Hindi script as Hinglish, hours in minutes. */
export const readable = (msg: string) => ` ${fixSpelling(msg.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim())
  .replace(/\bu\b/g, 'you').replace(/\bur\b/g, 'your')
  .replace(/\b(?:half an hour|(?:a )?half[- ]hour|aadh[ae] ghant[ae])\b/g, '30 minutes')
  .replace(/\b(in|within|under|less than|at most|max|not? more than)( the next)? (an|one|1|two|2)? ?h(?:ou)?rs?\b/g, (_, limit: string, next = '', n = '') => `${limit}${next} ${/2|two/.test(n) ? 120 : 60} minutes`)
  .replace(/\bek ghant[ae] (?=me)/g, '60 minutes ')} `;

const tidy = (msg: string) => fromHindi(msg).toLowerCase().replace(/[’‘]/g, "'").replace(/[.!…]+|\p{Extended_Pictographic}|\uFE0F/gu, ' ').replace(/\s+/g, ' ').trim();

// ------------------------------------------------------------------ yes and no
const STRONG_YES = /^(?:yes+|yep|yeah|yea|ya|yup|y|sure|confirm(?:ed)?|haan+|haa+|han|ha|ji|theek hai|thik hai|kar do|kardo|bilkul|pakka|absolutely|definitely|go ahead|go for it|do it|proceed|order it|book it|place (?:it|the order|my order|order)|place|please do|let'?s do it|that'?s (?:right|correct)|correct)(?![a-z'])/;
const WEAK_YES = /^(?:ok(?:ay)?|okk+|k|done|perfect|great|sounds good|looks good|all good|that'?s (?:fine|good)|that works|works for me|fine|cool)(?![a-z'])/;
const FILLER = /^(?:please|pls|plz|genie|bhai|yaar|sir|and|then|now|right away|asap|it|that|this|the order|my order|order|for me|go|i'?m sure|i am sure|i confirm|i want (?:it|that|this)|(?:send|deliver|bring) it)(?![a-z'])/;
const THANKS = /^(?:thanks?(?: you)?(?: so much| a lot)?|thx|shukriya|dhanyavaad)(?![a-z'])/;

/**
 * A clear yes, and nothing but a yes. Every word has to be a way of agreeing or filler, so
 * "ok, how long will it take?" and "yes but make it two" never place an order.
 */
export function isAffirmative(msg: string): boolean {
  if (/^\s*(?:👍|✅|👌)+\s*$/u.test(msg)) return true;
  if (msg.includes('?')) return false;
  let rest = tidy(msg);
  if (/\bha[ ,]+ha\b/.test(rest)) return false; // laughing, not agreeing
  let strong = false; let weak = false; let thanks = false;
  while (rest) {
    let m: RegExpExecArray | null;
    if ((m = STRONG_YES.exec(rest))) strong = true;
    else if ((m = WEAK_YES.exec(rest))) weak = true;
    else if ((m = THANKS.exec(rest))) thanks = true;
    else if (!(m = FILLER.exec(rest))) return false;
    rest = rest.slice(m[0].length).replace(/^[\s,]+/, '');
  }
  return strong || (weak && !thanks); // "ok thanks" is a goodbye, not a yes
}

const NO = /^(?:no+|nope|nah+|nahi|nahin|mat karo|rehne do|never ?mind|not (?:now|yet|today)|wait|hold on|stop|leave it|skip it|forget (?:about )?(?:it|that|this)|(?:i(?:'ve| have)? )?changed my mind|(?:i )?(?:don'?t|do not) (?:want|need) (?:it|this|that|anything)(?: any ?more)?|(?:don'?t|do not)(?: (?:order|place|book|confirm|send)(?: (?:it|that|this|the order|anything))?)?|cancel(?: (?:it|that|this|(?:the |my )?order|everything))?)(?![a-z'])/;
const THINKING = /^(?:let me (?:think|check|see|ask)(?: about (?:it|that|this))?|(?:give me|(?:i )?need|just|wait) (?:a|an?other|one|some|two) (?:sec(?:ond)?s?|min(?:ute)?s?|moment|time|bit|while)|(?:one|a) (?:sec(?:ond)?|min(?:ute)?|moment)|maybe(?: later)?|later|(?:i(?:'?m| am) )?(?:still )?(?:thinking|deciding|not (?:really )?sure)|(?:i )?(?:haven'?t decided|don'?t know)|ek minute|ruko)(?![a-z'])/;
/** Words around a yes or no that don't change it: "hmm", "actually". */
const UMM = /^(?:hmm+|hm+|umm*|uhh*|er+m*|oh|ah+|actually|well|ok(?:ay)?|sorry|so|but|and|just|please|pls|plz|genie|bhai|yaar|arre|for now|right now|then|now|yet|thanks|thank you)(?![a-z'])/;
/** Is it made of such phrases and nothing else? "No onions" is not a no. */
function onlySays(msg: string, what: RegExp): boolean {
  let rest = tidy(msg), said = false;
  while (rest) {
    const m = what.exec(rest);
    const word = m ?? UMM.exec(rest);
    if (!word) return false;
    said ||= !!m;
    rest = rest.slice(word[0].length).replace(/^[\s,]+/, '');
  }
  return said;
}

export const isNegative = (msg: string) => /^(?:no|nope|nahi),? (?:thanks|thank you|don'?t|not (?:now|yet)|leave it|cancel|wait)/.test(tidy(msg)) || onlySays(msg, NO);
/** "Let me think", "not sure yet": neither a yes nor a no. */
export const isUndecided = (msg: string) => onlySays(msg, THINKING);

// ------------------------------------------------------------------ "not that"
/** Words that turn what follows into something to leave out: "I don't want dosa", "anything but rice". */
const REFUSES = [
  "(?:don'?t|do not|didn'?t|doesn'?t|does not) (?:really )?(?:want|like|fancy|need|feel like|enjoy|eat)(?: (?:to (?:eat|have)|eating|having))?",
  "(?:can'?t|cannot|can not) (?:eat|have|take|handle|tolerate|stand)",
  '(?:not|never) (?:really )?(?:in the mood for|feeling(?: like)?|up for|keen on|a fan of|into)',
  '(?:tired|bored|sick|fed up) (?:of|with)', 'hates?', 'dislikes?', '(?:any|every|some)thing (?:but|except|other than|besides)',
  'except(?: for)?', 'apart from', 'other than', 'instead of', 'rather than', 'nothing', 'no more', 'no', 'not', 'without', 'avoid(?:ing)?', 'skip(?: the)?',
].join('|');
/** Where the thing to leave out ends. */
const REFUSAL_ENDS = "(?=\\s*(?:[,.;!?]|$)|\\s+(?:but|today|tonight|now|again|any ?more|this time|please|under|within|in|at|from|for|so|no|not|without|give|get|bring|send|order|show|maybe|something|anything|i|i'm|i'll|can|could|what|(?:and|or) (?:no|not|give|get|bring|send|order|show|something|i|i'm|under|within|without))\\b)";
const REFUSAL = new RegExp(`\\b(?:${REFUSES})\\s+((?:any(?:thing)? |some(?:thing)? |the |a |an |more |with |too |very |so |that |really |super |much )*)([a-z' /-]+?)${REFUSAL_ENDS}`, 'g');
/** Hinglish puts it the other way round: "dosa nahi chahiye". */
const REFUSAL_AFTER = /(?:^|[,.;!?]|\b(?:mujhe|hume|aaj|please)\b)\s*([a-z ]+?)\s+(?:nahi|nahin|nai|mat)\b(?! khaya)(?: (?:chahiye|khana|khani|bhejna|lana|do|karo))?/g;
/** "I had dosa for breakfast": probably not again. */
const JUST_ATE = /\b(?:i |we )?(?:just |already |only )?(?:had|ate|eaten)\s+(?:some |a |the )?([a-z ]+?)\s+(?:yesterday|already|last night|today|this morning|earlier|all week|every ?day|(?:for|at) (?:breakfast|lunch|dinner|\d{1,2}(?::\d{2})? ?(?:am|pm)?))\b/g;
/** A quality or an ingredient, not a dish: in "not too spicy biryani" the biryani is still wanted. */
const QUALITY = /^(?:non[- ]?veg(?:etarian)?|veg(?:etarian)?|vegan|meat|onions?|garlic|(?:tree ?|pea)?nuts?|dairy|milk|lactose|gluten|wheat|soy|eggs?|shellfish|spic(?:e|es|y)|hot|chill?i(?:es)?|heavy|expensive|costly|pricey|oily|greasy)\b/;
/** "Nothing fried" is more than the dishes with "fried" in the name, and biryani is rice too. */
const KINDS: Record<string, string[]> = {
  fried: ['fried', 'fry', 'vada', 'bhature', 'puri', 'manchurian', 'jamun'],
  rice: ['rice', 'biryani', 'khichdi'],
  bread: ['pav', 'paratha', 'bhature', 'roll'],
};

/** Splits a message into what is wanted and what is refused, so "I don't want dosa" never orders one. */
export function splitRefusals(t: string): { wanted: string; refused: string[] } {
  const refused: string[] = [];
  const cut = (from: string, pattern: RegExp, group: number, keepRest: boolean) => from.replace(pattern, (...m: string[]) => {
    const phrase = m[group]!.trim();
    const quality = keepRest ? QUALITY.exec(phrase) : null;
    refused.push(quality ? quality[0] : phrase);
    return ` , ${quality ? phrase.slice(quality[0].length) : ''} `;
  });
  let wanted = cut(t, JUST_ATE, 1, false);
  wanted = cut(wanted, REFUSAL, 2, true);
  wanted = cut(wanted, REFUSAL_AFTER, 1, false);
  return { wanted, refused };
}

// ------------------------------------------------------------------ questions
const LEAD_IN = "(?:(?:and|so|but|ok|okay|hey|hi|genie|sure|yes|wait|also|btw)[, ]+)*";
const QUESTION_START = new RegExp(`^\\s*${LEAD_IN}(?:how|what|what's|whats|which|is|isn't|are|does|do(?= (?:you|they|i|we|these|those|any))|did|will|when|where|where's|who|why|any|tell me (?:more |something )?about|describe|kya|kitna|kitne|kitni|kaisa|kab|kaun|kahan)\\b`);
/** Politely worded requests are requests: "can you get me a dosa?", "could I have two idli?" */
const POLITE_REQUEST = /(?<!\b(?:what|which|where|how|when|why)(?: (?:all|else|dish(?:es)?|foods?|ones?|things?))? )\b(?:can|could|will|would|may) (?:you|i|we)(?: please)? (?:please )?(?:get|have|order|send|bring|add|make|give|arrange|book|place|find|try|do|swap|change|remove|keep|reduce|lower|limit)\b|\bhow about\b|\bwhat about\b/;
const EXISTS = /\b(?:is|are) there\b|\bdo (?:you|they|we) (?:have|serve|sell|do)\b|\bhave you got\b|\bany(?:thing|one)?\b(?! good\b)|\bsomething\b|\bwhat (?:all |else )?(?:should|can|could|would|do) (?:i|we|you) (?:eat|have|get|order|try|suggest|recommend|pick|choose|make|serve|offer|send)\b|\bwhat (?:should|can|could) (?:i|we)\b|\bgot any\b|\bwhat(?:'?s| is| are) (?:good|popular|nice|quick|fast|cheap|light|tasty|fresh|spicy|mild|filling|healthy|available|safe|allowed)\b|\bkya (?:kya )?(?:mil\w*|khau\w*|kha[ay]\w*|khana|order kar\w*|acc?ha hai)\b|\bwhich (?:one|dish(?:es)?|foods?|items?|options?)\b|\bwhat (?:dishes|foods?|options)\b/;

const NAMED_ALLERGENS = /\b(peanuts?|nuts?|tree nuts?|cashews?|almonds?|dairy|milk|lactose|gluten|wheat|soya?|eggs?|shellfish|prawns?|crab|shrimps?)\b/g;

function questionTopic(t: string): Topic | null {
  if (/\b(?:how (?:long|soon|fast|many min\w*)|what time|when (?:will|would|can|does)|eta|kab tak|kitna time|kitni der)\b/.test(t)) return 'eta';
  if (/\b(?:spicy|spice|spiciness|hot|teekha|tikha|mild)\b/.test(t)) return 'spice';
  if (/\b(?:allergens?|allerg(?:y|ies|ic)|contains?|ingredients?|what'?s in (?:it|this|that)|nuts?|peanuts?|dairy|milk|gluten|soy|shellfish|eggs?)\b/.test(t)) return 'allergens';
  if (/\b(?:veg|vegetarian|vegan|non[- ]?veg|jain|meat|onion|garlic)\b/.test(t)) return 'veg';
  if (/\b(?:how much|price|cost|costs|total|bill|kitne ka|kitna|rate|charges?|delivery (?:fee|charge)|expensive)\b/.test(t)) return 'price';
  if (/\b(?:rating|rated|reviews?|any good|good|nice|tasty|popular)\b/.test(t)) return 'rating';
  if (/\b(?:which|what) (?:restaurant|place)\b|\bwhere(?:'s| is) (?:it|this|that) from\b|\bwho(?:'s| is)? (?:makes|making|cooking)\b/.test(t)) return 'restaurant';
  if (/\b(?:address|deliver(?:ed|ing)? (?:it )?(?:to|where)|where will)\b/.test(t)) return 'address';
  return null;
}

// ------------------------------------------------------------------ parse
const stem = (w: string) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
/** One more person at the table: "my friend is joining us", "Rohit is coming over too", "mera bhai bhi aa raha hai". */
const JOINS = new RegExp("\\b(?!(?:it|that|this|order|food|delivery|rain|everything|nothing|something|what|who|which|when|there|time|friends|guests|people|kids|they|we|you)\\b)[a-z]+(?: (?:is|will be|will|might|wants to)|'s|'ll)(?: (?:also|now|just|gonna|going to|be))* "
  + "(?:join(?:ing)?|(?:come|coming)(?= (?:over|too|along|also|by|as well|with|for))|(?:eat|eating)(?= (?:with|too|also|as well)))\\b|\\b(?:one more|another|an extra) (?:person|guest|friend)\\b|\\b[a-z]+ bhi (?:aa? ?rah[aie]|aay?eg[aie]|khay?eg[aie])\\b");
const COUNT = '\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|twelve|a|an|ek|teen|char|chaar|paanch';
const MEALS: [RegExp, NonNullable<OrderConstraints['meal']>][] = [
  [/\b(?:breakfast(?: ?time)?|(?<!shaam ka )nashta|subah (?:ka khaa?na|ke liye))\b/, 'breakfast'],
  [/\b(?:lunch(?: ?time)?|brunch|dopahar (?:ka khaa?na|ke liye|mein))\b/, 'lunch'],
  [/\b(?:dinner(?: ?time)?|supper|raat (?:ka khaa?na|ke liye|mein|ko))\b/, 'dinner'],
  [/\b(?:snacks?|nibbles?|munchies|(?:quick|small|light)(?: [a-z]+)? bites?|bites?(?= to eat)|shaam (?:ka nashta|ke liye))\b/, 'snack'],
];
const GENERIC = new Set(['veg', 'special', 'combo', 'large', 'regular', 'and', 'with', 'masala', 'coastal', 'thali', 'salad']);

// ------------------------------------------------------------------ restaurants by name
/** Well-known chains people ask for. None is on Twiggy, and saying so beats guessing. */
export const CHAINS = "domino'?s|kfc|mc ?donald'?s|burger king|pizza hut|subway|starbucks|taco bell|haldiram'?s?|behrouz|barbeque nation";
/** "from somewhere open", "from any of them", "from another place that's open": no restaurant is named there. */
const NO_NAME = /^(?:(?:the|my|an?|any|some|somewhere|anywhere|elsewhere|wherever|another|other|different|same|open|near|nearby|next|close|closest|nearest|fastest|quickest|soonest|cheapest|best|top|highest|highly|rated|popular|by|me|us|of|them|those|these|ones?|that|that's|which|is|are|can|has|have|it|else|good|nice|new|now|right|around|places?|restaurants?|shops?|outlets?|menu|cart|there|here|home|usual)(?: |$))+$|\b(?:place|restaurant|shop|joint|anywhere|somewhere)s?(?: (?:that|that's|which|who|with|where|is|open|else|near|nearby|close|now|around|here)\b.*)?$/;
/** The nearest restaurant, as opposed to "the closest thing to lemon rice". */
const NEAR = /\b(?:closest|nearest)(?: [a-z]+){0,2} (?:place|restaurant|outlet|shop|kitchen|joint)s?\b|\bnearest\b(?! (?:to (?!me\b|us\b|here\b|my\b)|(?:safe )?(?:thing|match|dish|option|alternative)))|\bnear(?:by\b| me\b| here\b| my (?:place|home|house|office)\b)|\bclose (?:by\b|to (?:me|us|here|my (?:place|home|house|office))\b)/;
/** "Only as many as fit my budget", "however many I can get for 500": the dish stays, the number gives way. */
const AS_MANY = /\bas many\b|\b(?:how|what)ever many\b|\b(?:reduce|lower|cut|bring)(?: down)?(?: on)? the (?:quantity|number|amount)\b/g;
/** "Cut it down to my budget", "make it fit in 500": fewer of them, when a budget is named. */
const FEWER = /\b(?:cut|trim|bring|scale|reduce|get) (?:it|this|that|them|the (?:order|bill|total|cost)) (?:back )?down\b|\b(?:make|get) (?:it|this|that|them|the order|everything) fit\b/g;
/** "How many pani puris can I get for 300?" */
const HOW_MANY = /\bhow many\b(?=[^?]*\b(?:can|could|would|will|do|does)\b[^?]*\b(?:get|buy|afford|order|have|fits?|covers?)\b)/g;
/** Words just before a restaurant's name that turn it down: "not from Chaat Hub 1". */
const TURNS_DOWN = /(?:\b(?:but|and|just|i)\s+)*\b(?:(?<!why )(?:not|don'?t|do not)|never|except|avoid|other than|instead of|any(?:where|thing) but|skip|hate|(?:tired|bored|sick) of)\b[^,.;!?]*$/;

/**
 * Restaurant names are made of food words, so they have to be recognised before dishes and cuisines are:
 * "Sweet Corner 85" is a place, not a wish for sweets. "idli at Sweet Corner 85" becomes "idli from
 * Sweet Corner 85", which the rest of the parser reads; a name and nothing else asks for the menu.
 */
function parsePlace(t: string, places: RegExp, again: (s: string) => Parsed): Parsed | null {
  const at = places.exec(t);
  if (!at) return null;
  const name = at[0], before = t.slice(0, at.index), after = t.slice(at.index + name.length);
  const no = TURNS_DOWN.exec(before);
  if (no) {
    const p = again(before.slice(0, no.index) + after);
    if (p.kind === 'order' && !p.ambiguous) return { ...p, c: { ...p.c, avoidPlace: name } };
    return { kind: 'restaurants', c: { ...noConstraints(), avoidPlace: name } };
  }
  if (/\bfrom (?:the )?$/.test(before)) return null;
  const rest = `${before} ${after}`.replace(/[\s?.!]+$/, '').replace(/\b(?:at|in|by|of|with|the|to)\s*$/, '');
  const p = again(rest);
  if (p.kind === 'order' && !p.ambiguous) return again(`${rest} from ${name}${/\?\s*$/.test(t) ? '?' : ''}`);
  const aboutThePlace = ['order', 'question', 'menu', 'restaurants', 'yes', 'no', 'greeting', 'thanks'].includes(p.kind) || (p.kind === 'about' && !p.terms.length);
  return aboutThePlace ? { kind: 'menu', restaurantText: name } : p;
}

/**
 * dishVocab: every word used in a dish name. dishNames: the words of each dish name, which lets
 * "pav bhaji and pani puri" become two dishes while "idli and sambar" stays one. places: finds a restaurant's name.
 */
export function parse(msg: string, dishVocab: Set<string>, dishNames: string[][] = [], places: RegExp | null = null, placed = false): Parsed {
  const t = readable(msg);
  const cannot = cannotHave(t, dishVocab);
  const asks = (/\?\s*$/.test(t) || QUESTION_START.test(t) || /\bkya (?:kya )?(?:mil(?:eg|t|\b)|khau|kha[ay]|khana)/.test(t)) && !POLITE_REQUEST.test(t);

  if ((/\bcancel\b.*\b(order|it)\b|\border cancel\b/.test(t) && !/\bcart\b/.test(t)) || /^\W*(?:(?:please|ok(?:ay)?|no|hmm+|actually|just|sorry)\W+)*cancel( that| this| please)*\s*[.!]*\s*$/.test(t)) return { kind: 'cancel_order' };
  if (/(?<!\b(?:from|than|not|except|like) )\b(my usual|the usual|usual order|same as (last|before)|same again|order again|repeat (my )?(last )?order|reorder)\b/.test(t)) return { kind: 'usual' };
  if (/\b(track|where('s| is) my (order|food|delivery)|order status|status of (my|the) order|kab aayega|kahan hai|what did i order|my (last|recent|previous) orders?|show (me )?my orders?)\b/.test(t)) return { kind: 'track' };
  if (/\b(clear|empty|reset) (the |my )?cart\b|\b(remove|delete) everything\b|\bstart (over|again|fresh)\b/.test(t)) return { kind: 'clear_cart' };
  if (/\b(checkout|check out|review (my |the )?cart|place (the |my )?order|order (it )?now|that'?s (all|it)|i'?m done)\b|\bbill(?: please| lao| do)?\s*[.!?]*\s*$/.test(t)) return { kind: 'checkout' };
  if (/\b(show|view|see|check|open)\b[^?]*\bcart\b|\b(?:what|how many|how much)\b[^?]*\bcart\b|^\s*(my )?cart\s*\??\s*$/.test(t)) return { kind: 'show_cart' };
  if (/^\s*(hi+|hello|hey|namaste|namaskar|hola|yo|good (morning|afternoon|evening)|(hi |hey |hello )?(genie )?(how are you|how's it going|what's up))( genie| there| doing)?\s*[!.,?]*\s*$/.test(t)) return { kind: 'greeting' };
  if (/^\s*(help|help me|what can you do|what do you do|how does (this|it) work|who are you|what is this)\s*[?.!]*\s*$/.test(t)) return { kind: 'help' };
  if (/^\s*(?:(?:ok(?:ay)?|great|cool|nice|awesome|perfect|good)[, ]*)*(?:thanks?(?: you)?|thx|shukriya|dhanyavaad|bye|goodbye|good ?night|see you|great|awesome|nice|cool)(?: so much| a lot| genie| then| bye)*\s*[!.]*\s*$/.test(t)) return { kind: 'thanks' };
  if (isNegative(msg)) return { kind: 'no' };
  if (isAffirmative(msg)) return { kind: 'yes' };
  if (/\bmy profile\b|\bwhat(?:'s| is| are)? my (?:\w+ )?(?:diet|allerg\w*|budget|address|profile)\b|\b(?:what|which) allerg\w+ (?:are you|do you)\b.*\b(?:me|my)\b|\bdo you (?:know|remember) my (?:allerg\w*|diet)\b/.test(t)) return { kind: 'profile' };

  const place = places && !placed ? parsePlace(t, places, (s) => parse(s, dishVocab, dishNames, places, true)) : null;
  if (place) return place;
  const amounts = readAmounts(t, places);

  // ---------------------------------------------------------------- cart edits
  const limited = amounts.maxTotal !== null || /\b(?:budget|afford)\b/.test(t);
  const some = t.replace(AS_MANY, ' ').replace(limited ? HOW_MANY : /$^/, ' ').replace(limited ? FEWER : /$^/, ' ');
  if (some !== t) {
    const of = parse(some, dishVocab, dishNames, places, true);
    return { kind: 'fit', maxTotal: amounts.maxTotal, fewer: !/\bmany\b/.test(t), of: of.kind === 'order' && of.items.length ? { ...of, offerOnly: of.offerOnly || /\bhow many\b/.test(t) } : null };
  }
  const mk = /\b(?:make (?:it|that|them|this)|change (?:it|that) to|(?:reduce|cut|lower|bring|drop) (?:it|that|them|this)(?: down)? to|i want|i'll take|let'?s do|karo|kar do)\s+(\d+|[a-z]+)\b(?:\s+(?:of\s+)?(?:the\s+)?([a-z ]+?))?\s*(?:instead|please|plates?)?\s*$/.exec(t.trim());
  if (mk && !/^an?$/.test(mk[1]!) && parseNumber(mk[1]) && parseNumber(mk[1]) !== amounts.maxTotal && /\b(?:make|change|karo|kar do|reduce|cut|lower|bring|drop)\b/.test(mk[0])) {
    // "A masala dosa from Sweet Corner, and make it two" is still an order.
    const first = parse(t.trim().slice(0, mk.index), dishVocab, dishNames, places, true), quantity = parseNumber(mk[1])!;
    if (first.kind === 'order' && first.items.length === 1 && !first.offerOnly) return { ...first, c: { ...first.c, quantity }, items: [{ ...first.items[0]!, quantity }] };
    return { kind: 'set_qty', quantity: parseNumber(mk[1])!, target: mk[2]?.trim() || null };
  }
  const makeThe = new RegExp(`\\bmake (?:the|my) ([a-z ]+?) (?:into |to )?(${COUNT})\\s*(?:please|plates?)?\\s*$`).exec(t.trim());
  if (makeThe) return { kind: 'set_qty', quantity: parseNumber(makeThe[2])!, target: makeThe[1]!.trim() };
  const hinglishQty = /^\s*(ek|do|teen|char|chaar|paanch|\d+) (plate|kar do|karo)\s*(?:please|bhai)?\s*$/.exec(t);
  if (hinglishQty) return { kind: 'set_qty', quantity: hinglishQty[1] === 'do' ? 2 : parseNumber(hinglishQty[1])!, target: null };
  const more = new RegExp(`^\\s*(?:please )?(?:add |get |give me |bring |order |(?:i|we) (?:want|need) |can (?:i|we) (?:get|have) )?(${COUNT}|another|(?:an? )?extra)\\s*(more|less|aur|extra)?(?: (?:one|plates?))?(?: of (?:those|that|them|it|the same))?(?: (?:of )?(?:the )?([a-z ]+?))?\\s*(?:please)?\\s*[.!]*\\s*$`).exec(t);
  // "Extra chutney" is a wish, "extra dosa" is one more.
  const isMore = !!more && (/extra/.test(`${more[1]} ${more[2]}`) ? !more[3] || isWholeDish(more[3]) : !!more[2] || more[1] === 'another');
  if (more && isMore && !/\b(option|dish|place|restaurant)\b/.test(more[3] ?? '')) {
    const n = /another|extra/.test(more[1]!) ? 1 : parseNumber(more[1])!;
    return { kind: 'set_qty', quantity: more[2] === 'less' ? -n : n, target: more[3]?.trim() || null, relative: true };
  }

  // "my wife wants one as well", "same for my friend": one more of what is there.
  if (/\b(?:wants?|needs?|(?:will|'ll) (?:have|take)|get|add) (?:one|it|the same|the same thing)(?: (?:as well|too|also))\b|\b(?:same|one|another)(?: one)? for (?:my|him|her|them|the) ?[a-z]*\b(?! (?:under|with|without))|\b(?:wants?|will have) the same\b/.test(t) && !/\b(?:one|same) for (?:the |my )?(?:breakfast|lunch|dinner|office|team|party)\b/.test(t)) {
    return { kind: 'set_qty', quantity: 1, target: null, relative: true };
  }
  if (/\btoo much(?: food| to eat)?\s*[.!]*\s*$|\b(?:can'?t|won'?t) (?:finish|eat) (?:all (?:of )?)?(?:that|this|it)\b/.test(t)) return { kind: 'too_much' };

  const wants = (s: string) => ({
    lessSpicy: /\b(less spicy|milder|mild|not (so |too |that )?spicy|less hot|too (spicy|hot)|kam teekha)\b/.test(s),
    moreSpicy: /\b(more spicy|spicier|hotter|zyada teekha)\b/.test(s),
    cheaper: /\b(cheaper|less expensive|(?:too|bit|little|quite|rather|very|so|kinda) (?:too )?(?:expensive|costly|pricey|steep)|(?:over|above|out of) my budget|sasta)\b/.test(s),
    faster: /\b(faster|quicker|sooner|(?:too|so|very) (?:slow|long)|jaldi wala)\b/.test(s),
    size: /\b(bigger|larger|large (?:one|portion|size)|upsize)\b/.test(s) ? 'large' as const : /\b(smaller|(?:small|regular) (?:one|portion|size))\b/.test(s) ? 'regular' as const : null,
    different: /\b(something (else|different)|different (one|dish|option)|another (option|dish)|other (options?|dishes)|(?:more|other|different) (?:options|choices|ideas|suggestions)|show (?:me )?more|(?:any|what) ?(?:thing)? else|kuch aur|don'?t like (it|this|that))\b|\bnot (?:that|this|these|those)(?: ones?)?\s*(?:[.,!]|$)/.test(s),
  });
  const sw = /\b(?:swap|replace|change|switch)\s+(?:the\s+|my\s+)?(.+?)\s+(?:for|with|to)\s+(.+?)\s*[.!?]*\s*$/.exec(t.trim());
  if (sw) {
    const rep = sw[2]!;
    const w = wants(rep);
    return { kind: 'swap', target: sw[1]!.trim(), ...w, replacement: /\bsomething\b/.test(rep) || w.lessSpicy || w.moreSpicy || w.cheaper || w.faster || w.different || w.size ? null : rep.trim(), orElse: null };
  }
  // "the vada is too spicy", "this biryani is a bit too expensive": swap that one.
  const too = /\b(?:the|my|this|that) ([a-z ]+?) (?:is|are|looks?|seems?|sounds?) (?:(?:a )?(?:bit|little)|way|far|much|just)? ?(too [a-z]+)\s*[.!]*\s*$/.exec(t.trim());
  if (too) {
    const w = wants(too[2]!);
    if (w.lessSpicy || w.cheaper || w.faster) return { kind: 'swap', target: too[1]!.trim(), ...w, replacement: null, orElse: null, same: true };
  }
  const trade = /\b(?:remove|delete|drop|take out|cancel)\s+(?:the\s+|my\s+)?(.+?)\s*(?:,|\band\b)\s*(?:then\s+)?(?:get|add|order|give|put|send|bring)\s+(?:me\s+)?(?:an?\s+|some\s+|the\s+)?(.+?)(?:\s+instead)?\s*[.!]*\s*$/.exec(t.trim());
  if (trade) return { kind: 'swap', target: trade[1]!.trim(), lessSpicy: false, moreSpicy: false, cheaper: false, faster: false, different: false, size: null, replacement: trade[2]!.trim(), orElse: null };
  const rm = /\b(?:remove|delete|drop|take out|hata do|nikal do)\s+(?:the\s+)?(.+?)\s*(?:from (?:my |the )?cart)?\s*(?:please)?\s*[.!?]*\s*$/.exec(t.trim());
  if (rm) return { kind: 'remove', target: rm[1]!.trim() };

  // ---------------------------------------------------------------- order constraints
  const { wanted, refused } = splitRefusals(t);
  const refuses = (re: RegExp) => refused.some((r) => re.test(r));
  const c: OrderConstraints = { ...noConstraints(), allergens: cannot.avoid };
  c.maxTotal = amounts.maxTotal;
  c.maxEta = amounts.maxEta;
  if (/\b(jaldi|quick(ly)?|quickest|fast|fastest|asap|hurry|urgent|rush)\b/.test(t)) c.wantsFast = true;
  if (/\b(cheap|cheapest|sasta|budget|affordable|inexpensive|economical|(?:price|cost) range|pocket[- ]friendly|value for money|broke(?! (?:up|down|my|the|his|her|it))|kam (?:paise|daam))\b/.test(amounts.rest)) c.wantsCheap = true; // "a budget of 500" is a limit, not a wish for the cheapest
  if (/\b(cheapest|lowest price|least expensive|sabse sasta)\b/.test(t)) c.cheapest = true;
  c.near = NEAR.test(t);
  c.size = /\b(large|regular|combo)\b/.exec(t)?.[1] ?? null;

  if (/\b(less spicy|not spicy|non[- ]spicy|mild|milder|(?:no|low|less|zero)(?: (?:in|on))? spice|least spic(?:e|y)|mildest|kam (?:teekha|tikha|mirchi?|spicy)|mirchi? kam|bland|(?:nahi|nahin|mat) (?:chahiye )?(?:spicy|teekha|tikha)|(?:spicy|teekha|tikha) (?:nahi|nahin|mat))\b/.test(t) || refuses(/\b(?:spic(?:e|es|y)|hot|chill?i(?:es)?|mirchi?|teekha|tikha)$/)) c.maxSpice = 2;
  else if (/\b(extra spicy|very spicy|super spicy|really spicy|extremely spicy|spicier|spiciest|hottest|as (?:hot|spicy) as|more spicy|(?:bahut|sabse|zyada) (?:teekha|tikha))\b/.test(wanted)) c.minSpice = 4;
  else if (/\b(spicy|teekha|tikha|hot|fiery|chatpata|masaledar)\b/.test(wanted)) c.minSpice = 3;
  else if (/\b(toddler|baby|little one|kids?|child(?:ren)?|ba(?:c|ch)?ch(?:a|e|i|on?)|grand(?:ma|pa|mother|father)|elderly)\b/.test(t)) c.maxSpice = 2;
  c.furthest = (c.maxSpice ?? c.minSpice) !== null && /\b(?:spiciest|hottest|mildest|least spic(?:e|y)|sabse|zero spice|not at all|(?:spicy|spice|hot|mirchi?) at all|as (?:hot|spicy|mild) as)\b/.test(t);
  if (/\b(light|halka|healthy|low[- ]cal|not heavy)\b/.test(wanted) || refuses(/^heavy\b/) || /\bate (?:a lot|too much)\b/.test(t)) { c.light = true; if (c.maxSpice === null) c.maxSpice = 2; }

  if (/\b(jain)\b/.test(wanted) || refuses(/\b(?:onions?|garlic)\b/) || cannot.jain) c.jain = true;
  if ((/\b(veg|vegetarians?|vegan|shakahari|pure veg)\b/.test(wanted) && !/\bnon[- ]?veg\b/.test(wanted)) || refuses(/^(?:meat|non[- ]?veg)/)) c.vegOnly = true;
  if (/\b(?:non[- ]?veg(?:etarian)?|meat|meaty)\b/.test(wanted) && !/\b(?:is|was|are) (?:it|this|that|the \w+)\b/.test(t)) c.nonVeg = true;

  const from = /(?<!\b(?:back|home|came|come|coming|returned|returning|straight|fresh|away|far) )\bfrom\s+([a-z0-9&' ]+?)(?=\s*(?:,|\.|!|\?|$|\b(?:whatever|and|please|under|for|with|to|in|at)\b))/.exec(wanted);
  // "I get hives from peanuts" names no restaurant.
  if (from && !NO_NAME.test(from[1]!.trim()) && !/^(?:rs\.? ?)?\d+(?: (?:rs|rupees?))?$/.test(from[1]!.trim()) && !cannot.words.has(stem(from[1]!.trim().split(' ').pop()!))) c.restaurantText = from[1]!.trim();
  // Restaurant names are not cuisines: "order from Sweet Corner 85" is not a wish for sweets.
  const region = REGIONS.find(([re]) => re.test(c.restaurantText ?? wanted));
  if (region && (!c.restaurantText || region[0].exec(c.restaurantText)?.[0] === c.restaurantText)) { c.cuisine = region[1]; c.restaurantText = null; }
  const unnamed = c.restaurantText ? wanted.replace(c.restaurantText, ' ') : wanted;
  for (const [re, name] of CUISINES) {
    if (refuses(re)) c.avoidCuisines.push(name);
    else if (c.cuisine === null && re.test(unnamed)) c.cuisine = name;
  }
  const eaten = wanted.replace(/\bate (?:a lot|too much) (?:at|for) \w+/, ' ');
  c.meal = MEALS.map(([re, name]) => ({ at: eaten.search(re), name })).filter((m) => m.at >= 0).sort((a, b) => a.at - b.at)[0]?.name ?? null;
  const listAll = /\b(?:options|choices|ideas|suggestions)\b/.test(t);
  if (listAll || /\b(recommend|suggest|surprise me|whatever|anything good|best|popular|signature|chef'?s|you (pick|choose|decide)|up to you|your (?:choice|call)|no preference|any(?:thing|one)(?: at all| you (?:like|want|pick|suggest)|(?: is| will be| would be)? (?:fine|ok(?:ay)?)| works| goes)|(?:kuch|jo|koi) bhi|(?:doesn'?t|don'?t) (?:really )?(?:matter|mind)|what'?s good|what should (i|we)|top (?:rated|\d+|dish(?:es)?|picks?|food)|top-rated|(?:highly|well|highest)[- ]rated|good (?:ratings?|reviews?)|(?:rated|ratings?) (?:above|over|of|at least|more than)|something (?:really )?(?:new|unique|unusual|interesting|special|exciting))\b/.test(t)) c.recommend = true;

  // Dish words: vocabulary built from the menu names. Diet words and what someone can't have are not dish terms.
  const restWords = new Set((c.restaurantText ?? '').split(' '));
  const dishWords = (text: string): string[] => {
    const out: string[] = [];
    for (const w of text.replace(/[^a-z ]/g, ' ').split(/\s+/).filter(Boolean).map(stem)) {
      if (dishVocab.has(w) && !GENERIC.has(w) && !cannot.words.has(w) && !restWords.has(w) && !out.includes(w)) out.push(w);
    }
    if (/\bthali\b/.test(text)) out.push('thali');
    if (/\bsalad\b/.test(text)) out.push('salad');
    if (/\bmasala dosa\b/.test(text)) out.push('masala');
    const at = (w: string) => text.search(new RegExp(`\\b${w}`));
    return out.sort((a, b) => at(a) - at(b)); // in the order they were said: "masala dosa", not "dosa masala"
  };
  c.dishTerms = dishWords(wanted);
  for (const phrase of refused) {
    for (const part of phrase.split(/\s*(?:\/|\bor\b|\band\b|\bnor\b)\s*/)) {
      const kind = /\b(?:deep )?fried$|^(?:oily|greasy)$/.test(part) ? 'fried' : part.replace(/s$/, '');
      const words = dishWords(part);
      if (KINDS[kind]) c.avoid.push({ name: kind === 'fried' ? 'fried food' : kind, words: KINDS[kind].map((w) => [w]) });
      else if (words.length) c.avoid.push({ name: words.join(' '), words: [words] });
    }
  }
  // "curry" and "chaat" describe a kind of food; on their own they are not one particular dish.
  if (c.dishTerms.join() === 'curry') { c.dishTerms = []; c.cuisine ??= 'North Indian'; }
  if (c.dishTerms.join() === 'chaat') c.dishTerms = [];
  // "biryani" names both a dish and a cuisine; prefer the dish words.
  if (c.cuisine === 'Desserts' && c.dishTerms.length) c.cuisine = c.dishTerms.some((d) => ['gulab', 'jamun', 'rasmalai', 'brownie', 'custard', 'chikki'].includes(d)) ? 'Desserts' : c.cuisine;

  const missing: MissingFood[] = [];
  const asked = wanted.replace(DRINK_AT_HAND, ' ');
  for (const [re, near, like] of NOT_ON_MENUS) {
    const m = re.exec(asked);
    if (m && !cannot.words.has(stem(m[1]!.split(' ')[0]!)) && !(c.restaurantText ?? '').includes(m[1]!)) missing.push({ name: m[1]!, near, like });
  }

  // Quantity: "for two", "2 biryanis", "10 paneer biryanis", "do plate".
  c.quantity = amounts.people;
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
  const plates = c.quantity === null && /\b(\d{1,2}|two|three|four|five|six|teen|char|paanch) (?:plates?|portions?|servings?|pcs|pieces?)\s*(?:[,.!]|$|please|bhej|bhai|chahiye|lao|de|do\b)/.exec(amounts.rest);
  if (plates && c.dishTerms.length) c.quantity = parseNumber(plates[1]);

  const choosing = /\bbetween\b|\bcan'?t decide\b/.test(wanted);
  const options = splitDishes(choosing ? wanted.replace(/\band\b/g, ' or ') : wanted, dishWords, dishNames, null, /\s*(?:\/|\b(?:or|ya|vs|versus)\b)\s*/);
  const either = options.length > 1;
  let items = either ? options : splitDishes(wanted, dishWords, dishNames, amounts.people);
  if (!items.length && options.length === 1 && options[0]!.terms.length < c.dishTerms.length) { items = options; c.dishTerms = options[0]!.terms; } // "veg noodles or chicken noodles?": only one of them exists
  // "One biryani for two", "3 dosas for 4 people": they said how many plates.
  if (amounts.people !== null && items.length === 1 && items[0]!.quantity !== null && (items[0]!.quantity > 1 || /\b(?:one|1|single|ek)\b/.test(amounts.rest))) c.quantity = items[0]!.quantity;
  if (amounts.each && c.maxTotal !== null) c.maxTotal *= c.quantity ?? 1;
  if (items.length > 1 && items.some((i) => i.veg) && !refuses(/^(?:meat|non[- ]?veg)/) && !/\bveg(?:etarians?|an)\b|\bpure veg\b|\b(?:all|only|everything) veg\b|\bveg only\b/.test(wanted)) c.vegOnly = items.every((i) => i.veg);
  c.vegDish = items.length === 1 && (!!items[0]!.veg || /\b(?:mushroom|gobi|cauliflower|palak|methi|corn|soya|jackfruit|kathal|vegetable) (?!and\b|or\b)[a-z]+/.test(wanted));
  const add = /^\s*(also|and|plus|add|aur)\b|\b(too|as well|bhi)\s*[.!]*\s*$/.test(t);
  // "I only have 150 rupees": show what that buys.
  const onBudget = c.maxTotal !== null && /\b(?:i|we)(?:'ve)? (?:only |just )*(?:have|got) (?:(?:only|just|exactly|about|around|like|a budget of) )*(?:₹|rs\.?|inr)? ?\d/.test(t);
  const hasSubject = c.dishTerms.length > 0 || c.cuisine !== null || c.restaurantText !== null || c.meal !== null
    || c.minSpice !== null || c.light || c.recommend || c.cheapest || c.furthest
    || ((c.maxTotal !== null || c.maxEta !== null || c.maxSpice !== null || c.wantsCheap || c.wantsFast || c.nonVeg) && (/\b(something|anything|food|meals?|kuch|khana|dish(?:es)?|eats?|bites?|grub)\b/.test(t) || /^\W*(?:(?:please|genie|hey|hi|can|could|you|i|we|want|need|to|just) )*(?:order|get|send|bring|find)\b(?! (?:it|this|that|them|me it)\b)/.test(t)))
    || onBudget || /\b(?:fastest|quickest)\b/.test(t)
    || (c.nonVeg && /\b(?:want|need|like|craving|give|send|get|chahiye)\b/.test(t))
    || (asks && EXISTS.test(t)); // "is there anything Jain?", "what should I eat?"
  if (!asks && !c.dishTerms.length && !c.cuisine && !c.restaurantText && !c.recommend && c.quantity === null && !missing.length && JOINS.test(t)) return { kind: 'joins' };
  // "I don't want dosa today" rules something out but asks for nothing yet: suggest, don't order.
  const onlyRefuses = !hasSubject && (c.avoid.length > 0 || c.avoidCuisines.length > 0 || refuses(/^(?:spic|hot|chill?i|oily|greasy)/));

  // ---------------------------------------------------------------- menus and restaurant lists
  const menuOf = /\bmenu (?:of|at|for|from|in)\s+([a-z0-9&' ]+?)\s*(?:please)?\s*[?.!]*\s*$/.exec(t)
    ?? /\bwhat (?:else )?(?:does|do)\s+([a-z0-9&' ]+?)\s+(?:have|serve|sell|offer|make)\b/.exec(t)
    ?? /^\s*(?:show|see|open|view|what'?s on)?\s*(?:me\s+)?(?:the\s+)?([a-z0-9&' ]*?)(?:'s)?\s*\bmenu\b/.exec(t);
  if (menuOf && !/\bfrom the menu\b|\b(?:things?|dish(?:es)?|food|something|anything|items?|options?|ones?)\b[^?]*\b(?:on|in|off) (?:the|your|this|their|that) menu\b/.test(t)) {
    const who = menuOf[1]!.replace(/\b(the|full|whole|entire|their|its|your|this|that|place|restaurant|they|it|them|there|here|what|is|on|show|me|see|open|can|i)\b/g, ' ').replace(/\s+/g, ' ').trim();
    const you = /^you( guys| all)?$/.test(who);
    // "What do you have for breakfast?" wants dishes; "what do you have?" wants the restaurants.
    const which = c.dishTerms.length || c.meal || c.maxTotal !== null || c.maxEta !== null || c.minSpice !== null || c.maxSpice !== null || c.light || c.vegOnly || c.jain || c.allergens.length;
    if ((you && !which) || CUISINES.some(([re]) => re.exec(who)?.[0] === who)) return { kind: 'restaurants', c };
    if (!you) return { kind: 'menu', restaurantText: who || null };
  }
  if (/\b(restaurants?|places?|eateries|outlets?|joints?)\b/.test(t) && !c.restaurantText && !c.dishTerms.length
    && !/\b(order|get|send|bring|something|anything|food|dish|meal)\b.*\bfrom (a|any|the|some)\b|\band (?:then )?(?:order|get|send|bring)\b/.test(t)
    && (asks || /\b(show|list|find|see|best|top|good|nearby|open|near me|rated)\b/.test(t))
    && !/\b(which|what) (restaurant|place) (is|does|did) (it|this|that)\b/.test(t)) return { kind: 'restaurants', c };

  // ---------------------------------------------------------------- "something less spicy", "cheaper one"
  const rel = wants(t.replace(/\bmild\b/g, '')); // comparatives only: "something mild" is a new request
  if ((rel.lessSpicy || rel.moreSpicy || rel.cheaper || rel.faster || rel.different || rel.size) && !c.avoid.length && !c.dishTerms.length && !c.cuisine && !c.restaurantText && !c.maxTotal && !c.meal && !missing.length) {
    return { kind: 'swap', target: null, ...rel, replacement: null, orElse: rel.different ? null : c };
  }

  // ---------------------------------------------------------------- questions
  if (asks) {
    // "Will it be here in 30 minutes?", "is it under 300?"
    if ((c.maxTotal !== null || c.maxEta !== null) && !c.dishTerms.length && !EXISTS.test(t) && /\b(?:it|this|that|(?:the|my) (?:order|total|bill|food))\b/.test(t)) return { kind: 'about', topic: c.maxEta !== null ? 'eta' : 'price', terms: [], allergens: [] };
    const contents = [...t.matchAll(NAMED_ALLERGENS)].flatMap((m) => expandAllergen(m[1]!));
    if (contents.length && !cannot.avoid.length && /\b(?:which|what)\b[^?]*\b(?:contains?|containing|ha(?:s|ve|ving)|with|includes?|uses?)\b/.test(t) && !/\b(?:it|this|that)\b/.test(t.replace(/\bin it\b/, ' '))) return { kind: 'about', topic: 'allergens', terms: [], allergens: [...new Set(contents)], list: true };
    // "Does it contain sesame?": an honest "the menus don't say" needs to know what was asked.
    const untagged = /\b(?:has|have|contains?|with|any|uses?|made (?:of|with|from)|in (?:it|this|that))\b/.test(t) ? untaggedIn(t).filter((w) => !dishVocab.has(w)) : [];
    // The "veg" in "what is veg manchurian?" is part of a name.
    const topic = untagged.length && !c.dishTerms.length ? 'allergens' : questionTopic(t.replace(/\bveg (?=([a-z]+))/g, (m, w: string) => (dishWords(w).length ? '' : m)));
    if (topic && (!EXISTS.test(t) || (untagged.length && /\b(?:it|this|that)\b/.test(t))) && !c.cuisine && !c.restaurantText && !c.maxTotal && !c.meal && !c.cheapest && !c.furthest) {
      const allergens = [...new Set([...contents, ...untagged])];
      // "does it have peanuts?" names an allergen, not the dish Peanut Chikki.
      const terms = topic === 'allergens' ? c.dishTerms.filter((w) => !expandAllergen(w).length) : c.dishTerms;
      return { kind: 'about', topic, terms, allergens };
    }
    const plain = !c.cheapest && !c.recommend && c.minSpice === null && c.maxTotal === null;
    if (!topic && plain && c.dishTerms.length && /^\s*(?:what(?:'s| is| are)|tell me (?:more |something )?about|describe|kya hai)\b/.test(t)) return { kind: 'about', topic: 'dish', terms: c.dishTerms, allergens: [] };
    if (!hasSubject && !onlyRefuses && !missing.length && !EXISTS.test(t)) return { kind: 'question' };
  }

  return { kind: 'order', add, c, ambiguous: !hasSubject && !onlyRefuses && !missing.length, items, missing, offerOnly: asks || onlyRefuses || listAll || onBudget, either };
}

/**
 * "two idli and one vada" -> two dishes with their own quantities. Parts that name no dish are
 * dropped, and neighbours that together name one dish ("idli and sambar") are joined again.
 */
function splitDishes(t: string, dishWords: (s: string) => string[], names: string[][], each: number | null, at = /\s*(?:[,;+&]|\b(?:and|plus|aur|with|along with|as well as)\b)\s*/): DishRequest[] {
  const fits = (terms: string[]) => names.some((n) => terms.every((w) => n.includes(w)));
  const body = readAmounts(t).rest;
  const out: DishRequest[] = [];
  let joinable = false;
  for (const part of body.split(at)) {
    const terms = dishWords(part);
    if (!terms.length || terms.join() === 'curry' || !fits(terms) || NOT_ON_MENUS.some(([re]) => re.test(part))) { joinable = false; continue; }
    if (terms.join() === 'sambar' && out.length && !fits([...out.at(-1)!.terms, 'sambar'])) continue; // it comes with the dosa
    const q = new RegExp(`(?:^|\\s)(${COUNT}|do)\\s+(?:x\\s+)?(?:plates?\\s+(?:of\\s+)?|portions?\\s+(?:of\\s+)?)?([a-z]+)`).exec(part);
    const quantity = q ? (q[1] === 'do' ? (dishWords(q[2]!).length ? 2 : null) : parseNumber(q[1])) : null;
    const prev = out.at(-1), veg = /(?<!\bnon[- ]?)\bveg\b/.test(part);
    if (prev && joinable && quantity === null && !!prev.veg === veg && fits([...prev.terms, ...terms])) prev.terms.push(...terms.filter((w) => !prev.terms.includes(w)));
    else out.push({ terms, quantity: quantity ?? each, ...(veg ? { veg } : {}) });
    joinable = true;
  }
  return out;
}
