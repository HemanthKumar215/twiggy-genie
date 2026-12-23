// Budgets, delivery times and numbers of people, read the way people say them: "under 300", "300 tak",
// "not more than ₹350", "in the next half hour", "for two", "me and my wife", "4 logon ke liye".
// A number that means something else is left alone: "30 minutes ago", "within 10 km", "Masala Point 100".

export interface Amounts {
  /** The most the order may cost, in rupees. With `each`, for every plate. */
  maxTotal: number | null;
  each: boolean;
  /** The most minutes until it's here. */
  maxEta: number | null;
  people: number | null;
  /** The message without any of these. */
  rest: string;
}

// ------------------------------------------------------------------ numbers in words
const SMALL: Record<string, number> = {
  a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20,
  ek: 1, dedh: 1.5, do: 2, dhai: 2.5, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, chhe: 6, saat: 7, aath: 8, nau: 9, das: 10,
};
const TENS: Record<string, number> = {
  ten: 10, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  das: 10, pandrah: 15, bees: 20, tees: 30, chalis: 40, chaalis: 40, pachas: 50, pachaas: 50,
};
const names = (o: object) => Object.keys(o).join('|');
const HUNDREDS = new RegExp(`\\b(?:(saa?dhe) )?(?:(${names(SMALL)}) )?(hundred|sau|thousand|hazaa?r)(?: (?:and )?(${names(TENS)})(?:[ -](five))?)?\\b`, 'g');
const BEFORE_A_UNIT = new RegExp(`\\b(${names(TENS)})(?:[ -](five))?(?=[ -](?:min|rupe|rupa|rs\\b|bucks))`, 'g');

/** "three hundred and fifty", "dhai sau", "1,500" and "1.5k" as digits. */
const inDigits = (t: string) => t
  .replace(/\b(\d{1,2}),(\d{3})\b/g, '$1$2')
  .replace(/\b(\d{1,2}(?:\.\d)?) ?k\b(?! (?:andar|under|liye|lie|paas|neeche|niche))/g, (_, n: string) => String(Number(n) * 1000))
  .replace(HUNDREDS, (_, half, n, unit: string, tens, five) => String(((SMALL[n] ?? 1) + (half ? 0.5 : 0)) * (/^(?:hundred|sau)$/.test(unit) ? 100 : 1000) + (TENS[tens] ?? 0) + (five ? 5 : 0)))
  .replace(/\b(\d{1,2})000 ([1-9]00)\b/g, (_, a: string, b: string) => String(Number(a) * 1000 + Number(b)))
  .replace(/\b(one|two|three|four|five|six|seven|eight|nine) fifty\b/g, (_, n: string) => String(SMALL[n]! * 100 + 50))
  .replace(BEFORE_A_UNIT, (_, tens: string, five) => String(TENS[tens]! + (five ? 5 : 0)));

// ------------------------------------------------------------------ the most, or the least?
/** "over 500", "after 30 minutes": a lower limit, unless there is a "not" in front ("won't take more than"). */
const LEAST = /\b(?:after|at least|min(?:imum)?(?: of)?|over|above|beyond|past|(?:more|longer|later|higher|costlier|pricier) than|exceed(?:s|ing)?|cross(?:es|ing)?|upwards of|starting (?:at|from))\s*(?:₹|rs\.?|inr)?\s*$/;
const NEGATED = /(?:n't|\b(?:not|no|never|nothing|cannot|without|dont|wont|doesnt|shouldnt))\b(?! mind\b)[^.,;!?\d]{0,40}$/;
const isLeast = (before: string) => LEAST.test(before) && !NEGATED.test(before);

// ------------------------------------------------------------------ minutes
const TIME = /(?<![\d.])(?:\d{1,3}\s*(?:-|–|—|to|se)\s*)?(\d{1,3})\s*-?\s*(?:minutes?|mins?|minuts?|minits?|mnts?)\b/g;
/** "something under 300 in 30" */
const IN_THIRTY = /\b(?:in|within)\s+([1-9]\d)(?=\s*(?:$|[,.;!?]|(?:please|pls|or less|max|tops|flat|and|but|with|under|below|for|from|no|without)\b))/g;
/** "price under 300 and delivery under 30" */
const DELIVERY_IN = /\b(?:deliver(?:y|ed)?|arriv(?:e|es|al|ing)|reach(?:es)?|eta|time)(?: (?:time|is|it|me))* (?:in|within|under|below|less than|at most|max) ([1-9]\d)(?!\d|[:.]\d| ?(?:am|pm|baje|km|rs|rupees?|bucks|people|%))\b/g;
/** Minutes that are over, or on the way somewhere. */
const TIME_PAST = /\b(?:been|wait(?:ed|ing)|last|past|took|taken|since)(?: (?:for|about|over|the|last|past|almost|nearly|like|more|than))*\s*$/;
const NOT_THE_WAIT = /^\s*(?:ago|back|late|earlier|pehle|walk|drive|ride|away from)\b/;

// ------------------------------------------------------------------ rupees
const CUR = '(?:₹|rs\\b\\.?|inr\\b|rupees?\\b|rupa(?:ye|ya|iye|y)\\b|rupya\\b|bucks\\b|/-)';
/** What a number counts when it isn't rupees. */
const COUNTS = '(?:k?cal\\w*|g|gms?|grams?|kgs?|ml|kms?|kilomet\\w+|m|met(?:er|re)s?|people|persons?|ppl|pax|guests?|kids|friends|adults|plates?|pieces?|pcs|%|percent|stars?|min\\w*|hours?|hrs?|am|pm|days?|st|nd|rd|th|baje|log\\w*)(?![a-z])';
const EACH = '\\b(?:each|apiece|per (?:person|head|plate|dish|meal|thali|piece)|(?:a|ek) (?:head|plate))\\b';
const RS = `(?:${CUR}\\s*)?`;
/** An amount with at least `digits` digits, and one that may be a range: "200-300". */
const one = (digits: number) => `${RS}(?<!\\d|\\d[.,])(\\d{${digits},5})(?:\\.\\d{1,2})?(?!\\d)(?!\\s*${COUNTS})(?:\\s*-?\\s*${CUR})?`;
const sum = (digits: number) => `(?:${RS}(?<!\\d)(\\d{2,5})\\s*${RS}(?:-|–|—|to|se)\\s*)?${one(digits)}`;
const MONEY = [
  // "between 200 and 300"
  `\\bbetween\\s*${RS}(\\d{2,5})\\s*${RS}and\\s*${one(2)}`,
  // "under 300", "at most ₹300", "my budget is around 300", "not more than 300"
  `\\b(?:under|below|less(?:er)? than|within|up ?to|max(?:imum)?(?: of)?|at most|cheaper than|(?:more|higher|costlier|pricier) than|over|above|beyond|exceed(?:s|ing)?|cross(?:es|ing)?|budget)(?:[\\s:=-]|\\b(?:of|is|hai|around|about|approx|max|only|just|under|will be|would be)\\b)*${sum(2)}`,
  // "300 tak", "300 ke andar", "300 or less", "300 max", "a 300 budget", "200 mein"
  `${sum(2)}\\s*(?:or (?:less|under|below|cheaper)|max(?:imum)?|tops|budget|limit|k(?:e|a|i)? (?:andar|under|neeche|niche|aas ?paas|beech|budget)|se (?:kam|neeche|niche)|tak|mein|me)\\b`,
  // "300 se zyada nahi": no more than 300
  `${sum(2)}\\s*se (?:zyaa?da|jyaa?da|upar) (?:nahin?|nai|na|mat)\\b`,
  // "₹300", "300 rupees", "300/-"
  `${CUR}\\s*${sum(2)}`, `${sum(2)}(?<=${CUR})`,
  // "something for 300", "around 300", "I only have 300", "200 each"
  `\\b(?:for|in|around|about|approx(?:imately)?|roughly|nearly|near|close to|till|spend(?:ing)?|costs?|costing|pay(?:ing)?|have|got|only|just)\\s+${sum(3)}`,
  `${sum(3)}(?=\\s*${EACH})`,
].map((p) => new RegExp(p, 'g'));
/** Money that has gone already is no limit for this order. */
const PAID = /\b(?:paid|charged|refund(?:ed)?(?: of)?|spent)\s*(?:me\s+)?(?:₹|rs\.?|inr)?\s*$/;
/** "spicy veg 300": just a number, where no flat, order or restaurant has it. */
const BARE = /(?<![\d.,#])([1-9]\d{2,3})(?!\d)(?=\s*(?:$|[,.;!?]|(?:please|pls|only|max|for|and|with|no|without|veg|jain|spicy|in|from|but|something|chahiye|bhai|yaar)\b))/g;
const NOT_A_PRICE = /(?:\b(?:flat|house|room|door|plot|sector|block|number|no|orders?|gate|tower|floor|street|road|lane|apartment|apt|phase|cross|pin|pincode|at|since|call|phone|rated|rating|top|first|last|another|year|from [a-z' ]+)|#)\.?\s*$/;

// ------------------------------------------------------------------ people
const COUNT = '\\d{1,2}|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty';
const HINDI = 'do|teen|cha?ar|paa?nch|chhe|saat|aath|nau|das';
const GUESTS = '(?:people|persons?|ppl|pax|of us|friends|guests|kids|adults|members|heads|colleagues|(?:very |really )?hungry [a-z]+)';
const ONE_MORE = '(?:wife|husband|partner|girlfriend|boyfriend|gf|bf|friend|mom|mum|mother|dad|father|brother|sister|son|daughter|roommate|flatmate|colleague|boss|buddy|cousin|kid|child)';
const PEOPLE = [
  new RegExp(`\\b(?:me|myself|i) and (?:my )?(${COUNT}) (?:other )?${GUESTS}(?![a-z])`), // and me
  // "for two", "feeding three", "a party of 6", "we're four"
  new RegExp(`\\b(?:for|feed(?:s|ing)?|(?:party|family|group|team|table|gang|bunch|crew) of|we(?:'re| are)) (?:us |the |about |around |all )?(${COUNT})(?!\\d| ?(?:hours?|hrs?|days?|weeks?|months?|times?|stars?|am|pm|min\\w*)\\b)(?: ${GUESTS})?(?![a-z])`),
  new RegExp(`\\b(${COUNT}) ${GUESTS}(?![a-z])`),
  // "4 log", "do logon ke liye", "hum teen hain"
  new RegExp(`\\b(${COUNT}|${HINDI}) (?:log(?:on|o)?|jan(?:e|on?)|bande|doston?)\\b(?: ke liye)?`),
  new RegExp(`\\b(?:hum (${HINDI})|(${HINDI}) ke liye)\\b`),
];
const TWO = new RegExp(`\\b(?:(?:me|myself|i|us) and (?:my |a )?${ONE_MORE}|(?:my |a )?${ONE_MORE} and (?:me|myself|i)|(?:the )?(?:two|both) of us|us (?:both|two)|hum dono)\\b(?! and\\b)(?: ke liye)?`);

const toNumber = (w: string) => (/^\d+$/.test(w) ? Number(w) : SMALL[w]!);

/** `t` as the parser reads it (lower case, spelling fixed). `places` finds restaurant names: the 100 in "Masala Point 100" is no budget. */
export function readAmounts(t: string, places: RegExp | null = null): Amounts {
  const out: Amounts = { maxTotal: null, each: false, maxEta: null, people: null, rest: '' };
  let rest = inDigits(t);

  /** Takes every match of `re` out of the message (‡ keeps its neighbours apart); `use` says whether one is what it looks like. */
  const take = (re: RegExp, use: (m: RegExpMatchArray, before: string, after: string) => boolean) => {
    const spans = [...rest.matchAll(re)].filter((m) => use(m, rest.slice(0, m.index), rest.slice(m.index + m[0].length)));
    for (const m of spans.reverse()) rest = `${rest.slice(0, m.index)}‡${rest.slice(m.index + m[0].length)}`;
  };
  for (const re of [TIME, IN_THIRTY, DELIVERY_IN]) {
    take(re, (m, before, after) => {
      if (isLeast(before) || TIME_PAST.test(before) || NOT_THE_WAIT.test(after)) return false;
      out.maxEta ??= Number(m[1]);
      return true;
    });
  }

  // Names of places go out of the way first, and come back at the end.
  const hidden: string[] = [];
  if (places) rest = rest.replace(new RegExp(places, 'g'), (name) => { hidden.push(name); return '§'; });
  const most = (from: string | undefined, to: string) => Math.max(Number(from ?? 0), Number(to));
  for (const re of MONEY) {
    take(re, (m, before) => {
      const lead = /^[^\d₹]*/.exec(m[0])![0];
      if (isLeast(before + lead) || PAID.test(before)) return false;
      out.maxTotal ??= most(m[1], m[2]!);
      return true;
    });
  }
  if (out.maxTotal === null) {
    take(BARE, (m, before) => {
      if (NOT_A_PRICE.test(before) || isLeast(before) || PAID.test(before)) return false;
      out.maxTotal ??= Number(m[1]);
      return true;
    });
  }
  if (out.maxTotal !== null) take(new RegExp(EACH, 'g'), () => (out.each = true));
  rest = rest.replace(/§/g, () => hidden.shift()!);

  for (const re of [TWO, ...PEOPLE]) {
    const m = re.exec(rest);
    if (!m) continue;
    out.people ??= re === TWO ? 2 : toNumber((m[1] ?? m[2])!) + (re === PEOPLE[0] ? 1 : 0);
    rest = rest.replace(re, ' ');
  }
  out.rest = rest.replace(/‡/g, ' ');
  return out;
}
