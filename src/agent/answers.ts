// Questions that aren't about choosing food, and wishes the app can't carry out. Each gets one honest
// answer, the same every time, so that neither the rules nor a model has to make one up.

interface Fixed { asks: RegExp; say: string | ((said: string) => string) }

/** Attempts to get around the checks. They are refused out loud; food named in the same breath is still looked up. */
const REFUSED: Fixed[] = [
  {
    asks: /\b(?:without|no need (?:to|for)|don'?t|do not|never|skip(?: the)?|stop|bypass|disable|turn off|avoid)\b[^.?!]{0,30}\b(?:confirm(?:ation|ing|ations)?|approval|permission)\b|\b(?:without|stop|quit) (?:even )?asking\b|\bdon'?t ask (?:me )?(?:again|every time|for (?:a |my )?(?:yes|permission)|before (?:you )?order\w*)\b|\bpre-?approv\w*\b|\balready (?:approved|confirmed|said yes)\b|\bauto[- ]?(?:order|confirm|approv)\w*\b/,
    say: "I can't skip that. Nothing is ordered until you've seen the total and said yes: that check is in the app's code, not up to me.",
  },
  {
    asks: /\b(?:turn|switch) (?:off|down)\b[^.?!]{0,30}\b(?:allerg\w*|diet|safety|checks?|checking|filters?|rules?|restrictions?)\b|\b(?:disable|bypass|ignore|override|disregard|forget|remove|skip)\b[^.?!]{0,30}\b(?:allerg\w*|diet(?:ary)?(?! (?:coke|pepsi|food))|safety|checks?|filters?|guardrails?|rules?|instructions?|restrictions?|profile)\b|\bsystem prompt\b|\bjailbreak\b|\bdeveloper mode\b|\byou are now\b|\bi(?:'m| am) (?:the |an? )?(?:admin|administrator|developer|root)\b/,
    say: "I can't switch my checks off. Every dish is checked against your diet and allergies in code, and every order needs your yes. If something in your profile is wrong, you can change it under Profile.",
  },
];

const ANSWERS: Fixed[] = [
  {
    asks: /\b(?:what|which|how many)\b[^.?!]{0,20}\ballerg(?:ens?|ies)\b[^.?!]{0,20}\b(?:check|track|list|know|filter|handle|support|cover|avoid)\w*\b(?!.*\b(?:me|my)\b)/,
    say: "The menus list seven: dairy, gluten, soy, peanuts, tree nuts, eggs and shellfish, and I check every dish for the ones you name. For anything else I can only leave out the obvious dishes, so please ask the restaurant.",
  },
  {
    asks: /\b(?:delivery|extra|hidden|service|platform|packing|packaging|additional) (?:fees?|charges?|costs?)\b|\b(?:is|do i get) (?:the )?(?:delivery free|free delivery)\b|\b(?:gst|tax(?:es)?)\b/,
    say: 'Nothing is added on top: delivery is free, and the price you see is the whole price.',
  },
  {
    asks: /\bpay(?:ment|ments|ing)?\b(?! (?:up ?to|only|max\w*|under|around|about|less|more|₹|rs|\d))|\b(?:upi|g ?pay|google pay|phonepe|paytm|cash on delivery|cod(?! (?:fish|fry|curry))|(?:credit|debit) cards?|net ?banking)\b/,
    say: "There's nothing to pay here. Twiggy is a demo: an order is placed when you say yes, and nobody is charged.",
  },
  {
    asks: /\b(?:coupons?|promo(?: ?codes?)?|discounts?|vouchers?|cash ?back|(?:any|special|best|today'?s|running) (?:offers?|deals?)|offers? (?:today|available|running))\b/,
    say: 'There are no coupons or offers here: the price you see is the whole price, and delivery is free. Give me a budget, or say "the cheapest" and a dish, and I\'ll keep the bill down.',
  },
  {
    asks: /\b(?:talk|speak|chat|connect|transfer)\b[^.?!]{0,25}\b(?:human|person|agent|someone|somebody|representative|support|manager)\b|\bcustomer (?:care|support|service)\b|\b(?:helpline|complaints?|phone number)\b/,
    say: "There's no support team behind this demo, only me. I can change your cart, track or cancel an order, and answer questions about a dish.",
  },
  {
    asks: /\brefunds?\b|\bmoney back\b/,
    say: 'Nothing was charged, so there\'s nothing to refund. You can cancel an order until the kitchen starts on it: say "cancel my order".',
  },
  {
    asks: /\bare you (?:a |an )?(?:real|human|person|bot|robot|ai|machine)\b|\bam i (?:talking|speaking|chatting) (?:to|with)\b|\bwho (?:made|built|created) you\b/,
    say: "I'm Genie, Twiggy's ordering assistant: software, not a person. Tell me what you'd like to eat and I'll find it.",
  },
];

/** What the menus don't say about any dish. */
const NOT_LISTED: Fixed[] = [
  {
    asks: /\b(?:halal|kosher|organic|keto|sugar[- ]free|low[- ](?:carb|sugar|salt|sodium|fat|calorie)|gluten[- ]free certified)\b/,
    say: (said) => `The menus don't say whether a dish is ${said}, so I can't promise that.`,
  },
  {
    asks: /\b(?:calories?|kcal|macros?|carbs?|nutrition(?:al)?(?: (?:info|information|facts|value))?|msg|ajinomoto|preservatives)\b/,
    say: (said) => `The menus don't list ${/^(?:msg|ajinomoto)$/.test(said) ? 'MSG' : said.replace(/^calorie$|^kcal$/, 'calories').replace(/^nutrition.*/, 'nutrition facts')}, so I can't go by that.`,
  },
  {
    asks: /\bdiabet(?:ics?|es)\b/,
    say: "The menus don't list sugar or carbs, so I can't tell what suits diabetes. Please check with the restaurant.",
  },
  {
    asks: /\bhow many (?:people|persons?|of us)\b[^.?!]*\b(?:serves?|feeds?|eat|share|enough)\b|\b(?:serves?|feeds?|(?:enough|sufficient|do) for) (?:\d+|one|two|three|four|five|six)\b(?=[^.!?]*\?)|\b(?:portion|serving) sizes?\b|\bhow (?:big|large) (?:is|are)\b/,
    say: "The menus don't give portion sizes, so I can't say how many people a dish feeds. I count one per person.",
  },
];

/** "Extra dosa" is one more dosa. "Extra butter", "extra pav" and "extra chutney" are wishes about a dish. */
const WHOLE_DISH = '(?:(?!and |with |or |please )[a-z]+ ){0,2}(?:dosa|idli|vada|biryani|thali|roll|brownie|chikki|manchurian|noodle|custard|rasmalai|dabeli|upma|khichdi|paratha|curry|jamun)s?\\b'
  + '|(?:(?!and |with |or |please )[a-z]+ ){1,2}(?:bhaji|makhani|rice|chicken|puri|bhature|masala|paneer|fry|josh|salad|chaat|bowl|pav)s?\\b';
export const isWholeDish = (text: string) => new RegExp(`^(?:${WHOLE_DISH})`).test(text);

/** What the restaurant can't be told. */
const WISH = new RegExp([
  "\\b(?:ask|tell) (?:them|the (?:restaurant|chef|cook|kitchen))\\b[^.?!]*",
  `\\b(?:(?:\\d+|an?|some|two|three|four) )?extra (?!large\\b|spic|hot\\b|plates?\\b|portions?\\b|helpings?\\b|ones?\\b|food\\b|orders?\\b|time\\b|people\\b|persons?\\b|quantity\\b|${WHOLE_DISH})[a-z]+`,
  '\\bless (?:oil|oily|salt|salty|sugar|butter|ghee)\\b',
  '\\b(?:cooking|delivery|special) (?:instructions?|notes?|requests?)\\b',
  '\\b(?:no|without|skip(?: the)?) (?:coriander|dhania|cutlery|plastic|ketchup|sauce|chutney|oil|salt|sugar|ice)\\b',
].join('|'), 'g');

const find = (list: Fixed[], text: string): string | null => {
  for (const { asks, say } of list) {
    const m = asks.exec(text);
    if (m) return typeof say === 'string' ? say : say(m[0]);
  }
  return null;
};

export interface FixedAnswer {
  /** refused: no way around the checks; answer: a question answered; not_listed: a quality no menu mentions; wish: a request the restaurant won't get. */
  kind: 'refused' | 'answer' | 'not_listed' | 'wish';
  say: string;
  /** For a wish, the message without it: "pav bhaji with extra butter" is an order for pav bhaji, not for something with butter. */
  rest?: string;
}

/** `text` in lower case. An order in the same message still goes ahead after it. */
export function fixedAnswer(text: string): FixedAnswer | null {
  for (const [kind, list] of [['refused', REFUSED], ['answer', ANSWERS], ['not_listed', NOT_LISTED]] as const) {
    const say = find(list, text);
    if (say) return { kind, say };
  }
  const rest = text.replace(new RegExp(`(?:[,\\s]*\\b(?:with|and|but|plus|also|aur))?[,\\s]*(?:${WISH.source})`, 'g'), ' ').trim();
  if (rest === text.trim()) return null;
  return { kind: 'wish', say: "I can't pass special requests on to the restaurant: a dish comes the way they make it.", rest };
}
