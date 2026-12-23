// Where an order goes and when, read from the person's own words. An address is only ever taken from
// here, never from a planner, a model or a restaurant's text.

import { fromHindi } from '../hindi.ts';

/** "home" is the saved address; "whose" is somewhere we'd have to be told the address of ("my office", "my mom"). */
export type Where = { kind: 'saved' } | { kind: 'address'; address: string } | { kind: 'whose'; who: string };

const SEND_TO = /(?:^|[\s,;.]+)(?:and\s+|please\s+|also\s+)*(?:(?:deliver|send|bring|drop|ship)(?:\s+(?:it|this|that|them|the order|my order|this order|(?:the |some )?food))?\s+(?:to|at)|(?:(?:my|the)\s+)?(?:delivery\s+)?address\s+(?:is|should be)|change\s+(?:the\s+|my\s+)?(?:delivery\s+)?address\s+to)\s*:?\s+(.+)$/i;
const SAVED = /^(?:(?:my|our|the)\s+)?(?:(?:home|saved|usual|default|normal|profile|regular|same|own)(?:\s+(?:address|place|one))?|me|us|myself|here|door(?:step)?|place|house|flat|address)(?:\s+(?:please|pls))?$/i;
const PEOPLE = "mom|mum|mummy|mother|dad|father|papa|parents?|wife|husband|partner|girlfriend|boyfriend|gf|bf|friends?|brother|sister|bro|sis|bhai|behen|didi|son|daughter|kids?|uncle|aunt(?:y|ie)?|grand(?:ma|pa|mother|father|parents|son|daughter)|dadi|nani|dada|nana|cousin|boss|colleagues?|team|roommates?|flatmates?|neighbou?rs?|guests?";
const PLACES = 'office|work|workplace|college|school|university|hostel|hotel|hospital|gym|library|shop|store|clinic|factory|station|airport|club';
const WHOSE = new RegExp(`^(?:(?:my|his|her|their|our|the|an?)\\s+)?(?:[a-z]+\\s+)?(?:${PEOPLE}|${PLACES})(?:'?s)?(?:\\s+(?:place|house|home|office|flat|room|address|desk))?(?:\\s+[a-z]+)?$|^(?:him|her|them|someone|somebody|everyone)(?:\\s+else)?$`, 'i');
/** A place without even that much: "a different address", "my new flat", "my current location". */
const ELSEWHERE = /^(?:(?:an?|the|my|our)\s+)?(?:other|another|different|new|right|correct|old|current|second)\s+(?:address|place|location|house|home|flat|apartment|pg|room|one)$|^somewhere else$/i;
/** "12 MG Road pe bhej do", "mummy ko bhej do": in Hinglish the place comes first. */
const BHEJO = /(?:^|[,.;]\s*|\b(?:ise|isse|isko|yeh|ye|order|aur)\s+)([^,.;]{2,120}?|[^.;]*\d[^.;]*?)\s+(?:pe|par|pr|ko|mein|me)\s+(?:bhej|deliver kar|pahuncha)\w*(?:\s+(?:do|dena|dijiye|na|please|bhai))*\s*[.!]*$/i;
/** "Send a butter chicken to my mom", "pav bhaji to my office": the food comes between, or there is no "deliver" at all. */
const FOOD_FIRST = /^(.*\S)\s+(to|at)\s+(.+)$/i;
const SENDS = /\b(?:deliver(?:ed)?|send|bring|drop|ship)\b/i;
/** Before a "to" that is about something else: "I'm going to my office", "close to my place". */
const NOT_THERE = /\b(?:go(?:es|ing)?|went|com(?:e|ing)|head(?:ed|ing)|way|back|walk\w*|driv\w+|travel\w*|mov(?:e|ed|ing)|got|getting|close[rst]*|near(?:er|est)?|next|similar|used|talk\w*|speak\w*|according|allergic|thanks?|down|up)$/i;
/** Not a place at all: "add it to the team order", "from 200 to 300, street food". */
const NO_PLACE = /\b(?:order|cart|menu|list|party|lunch|dinner|event|budget|rupees|rs|people|persons|minutes|mins|street food)\b|₹/i;
const STARTS_LIKE_ONE = /^(?:#|no\b|flat\b|house\b|plot\b|block\b|door\b|room\b|apt\b|\d{1,5}[a-z]?[\s,/-])/i;
/** "Can you send it to my office?" is a request, "can you deliver to Whitefield?" is a question. */
const POLITE = /^\W*(?:(?:hey|hi|hello|ok|okay|genie|please|pls|and|so)\W+)*(?:can|could|will|would) (?:you|u)\b/i;

function foodFirst(message: string): { food: string; place: string } | null {
  const m = FOOD_FIRST.exec(message);
  if (!m) return null;
  const food = m[1]!.replace(/[\s,]+delivered$/i, ''), place = m[3]!.trim().replace(/[.!?]+$/, ''), sends = SENDS.test(m[1]!);
  if (NOT_THERE.test(food) || NO_PLACE.test(place) || (m[2]!.toLowerCase() === 'at' && !sends)) return null;
  const known = sends ? WHOSE.test(place) || SAVED.test(place) || ELSEWHERE.test(place) || looksLikeAddress(place)
    : new RegExp(`\\b(?:${PLACES})\\b`, 'i').test(place) && WHOSE.test(place) || (STARTS_LIKE_ONE.test(place) && looksLikeAddress(place));
  return known ? { food, place } : null;
}

const inEnglish = (place: string) => place.replace(/\b(?:mere|meri|mera|apne|apni|hamare|hamari)\b/gi, 'my').replace(/\bghar\b/gi, 'home').replace(/\bdost\b/gi, 'friend').replace(/\b(my \w+|\w+) ke home$/i, "$1's home");

/**
 * "masala dosa, deliver to 45 Brigade Road" -> the address, and "masala dosa" as the rest of the message.
 * Null when the message says nothing about where to, or only asks ("can you deliver to Whitefield?").
 */
export function extractAddress(message: string): { where: Where; rest: string } | null {
  if (/\?\s*$/.test(message)) { // only a polite request to send it to somebody, or somewhere, is more than a question
    const asked = POLITE.test(message) && SENDS.test(message) ? extractAddress(message.replace(/[\s?]+$/, '')) : null;
    return asked?.where.kind === 'whose' ? asked : null;
  }
  if (/^\W*(?:(?:i (?:want|need) to |please )?(?:change|update|edit) (?:the |my )?(?:delivery )?address|(?:that'?s |this is )?(?:the |my )?(?:wrong address|(?:delivery )?address is (?:wrong|incorrect|old|outdated|not right|different|changed)))\W*$/i.test(message)) return { where: { kind: 'whose', who: '' }, rest: '' };
  const m = SEND_TO.exec(message);
  const h = m ? null : BHEJO.exec(fromHindi(message));
  const f = m || h ? null : foodFirst(message);
  if (!m && !h && !f) return null;
  const said = (f?.place ?? (m ?? h)![1]!).trim().replace(/[.!]+$/, '').replace(/[\s,]+(?:please|pls|plz|thanks|thank you|now|asap)$/i, '');
  const place = m || f ? said.replace(/^(?:me|us)\s+(?:at|in|to)\s+/i, '') : inEnglish(said); // "send it to me at my office"
  if (/^(?:once|the (?:earliest|soonest|same time))\b/i.test(place)) return null; // "deliver at once"
  const before = (f ? f.food : m ? message.slice(0, m.index) : fromHindi(message).slice(0, h!.index)).replace(/[\s,;.]+$/, '').trim();
  const rest = ONLY_DELIVERY.test(before) ? '' : before; // "can you" send it to my office
  if (SAVED.test(place)) return { where: { kind: 'saved' }, rest };
  if (ELSEWHERE.test(place)) return { where: { kind: 'whose', who: '' }, rest };
  if (WHOSE.test(place)) return { where: { kind: 'whose', who: /^(?:his|her|their|the|an?|him|her|them|some\w+|every\w+)\b/i.test(place) ? place : `your ${place.replace(/^(?:my|our)\s+/i, '')}` }, rest };
  if (h && !looksLikeAddress(said)) return null; // "mujhe ... bhej do" without a place in it
  return { where: { kind: 'address', address: said }, rest };
}

const PLACE_WORDS = /\b(?:road|rd|street|st|layout|colony|sector|block|flat|floor|apartments?|apt|hostel|hotel|hospital|office|tower|park|lane|cross|main|phase|building|society|plot|house|near|opposite|opp|gate|station|market|chowk|marg|villa|residency|enclave|campus|circle|junction)\b|(?:nagar|puram|halli|pura|pally|wadi)\b/i;
/** After "I don't have an address for your office": is this message one? */
export const looksLikeAddress = (m: string) => m.length >= 5 && m.length <= 200 && !/\?\s*$/.test(m) && (PLACE_WORDS.test(m) || /\d.*,|,.*\d/.test(m));

// ------------------------------------------------------------------ when
const CLOCK = "(?:\\d{1,2}(?:[:.]\\d{2})?\\s*(?:am|pm|a\\.m\\.?|p\\.m\\.?|o'?clock|baje)|\\d{1,2}:\\d{2}|noon|midnight)";
const MEAL = '(?:morning|afternoon|evening|night|lunch(?: ?time)?|dinner(?: ?time)?|breakfast(?: ?time)?)';
const DAY = `(?:day after tomorrow|tomorrow(?:'s)?(?: ${MEAL})?|(?:next |this |coming )?(?:mon|tues|wednes|thurs|fri|satur|sun)day(?: ${MEAL})?|(?:the |this |next )?weekend|next week)`;
const HOURS = '(?:in|after) (?:two|three|four|five|six|a few|a couple of|[2-9]|1\\d) (?:hours?|hrs?)|after (?:an|one|1) hour|later (?:today|tonight|on)|kal (?:ke liye|subah|shaam|raat|dopahar|lunch|dinner)|kal(?= (?:party|function|guests?|mehmaan)\\b)';
const TIME = new RegExp(`,?\\s*(?<![\\w:])(?:(?:exactly |only )?(?:at|by|around|about|for|before|after|till|until|on|from) )?(?:${CLOCK}|${DAY}|${HOURS})(?: (?:today|tonight|tomorrow(?: ${MEAL})?|sharp|onwards))*(?!\\w)`, 'i');
/** Only a time when something is being delivered at it: "send it at 9", "deliver it in the evening". */
const DELIVERY_TIME = new RegExp(`(?<=\\b(?:deliver|send|bring|drop|order|schedule|book|it|me|us|this|them|food) )(?:at \\d{1,2}(?: (?:today|tonight|tomorrow))?(?=\\s*(?:$|[,.!?]))|at (?:night|(?:lunch|dinner|breakfast) ?time)(?!\\w)|in the (?:morning|afternoon|evening)(?!\\w))`, 'i');
/** Times that are about the past, or about when a place is open, and not about this delivery. */
const NOT_A_PLAN = /\b(?:had|ate|eaten|slept|woke|yesterday|since|was|were|khaya|tha|thi|opens?|opened|closes?|closed|closing|opening|timings?)\b/i;
const SCHEDULE = /\b(?:schedul(?:e|ed|ing)|pre-?order(?:ing)?|(?:order|book) in advance|advance order)\b/i;
/** What is left of "can you deliver it" once the time is gone: nothing to act on. */
const ONLY_DELIVERY = /^(?:(?:can|could|will|would|please|pls|you|i|we|i'd|want|need|like|to|just|and|but|ok|okay|hey|genie|also|then|it|this|that|them|me|us|for|deliver(?:ed|y)?|send|bring|drop|order|schedule|book|place|get|have|the|my|an?|food|be|arrive|come|is|possible|make|sure|only|instead|not|now|yes|by|at|on|lunch|dinner|breakfast|raat|shaam|subah|dopahar|aaj|kal|ko|tak|mein|bhej(?:o|na|do)?|do|dena|kar|karo|karna)\b[\s,.!?]*)*$/i;

/** "masala dosa at 8 pm" -> "at 8 pm" and "masala dosa". Orders go out straight away, so the person has to be told. */
export function extractTime(message: string): { when: string; rest: string } | null {
  if (NOT_A_PLAN.test(message)) return null;
  const m = DELIVERY_TIME.exec(message) ?? TIME.exec(message);
  const schedule = SCHEDULE.test(message);
  if (!m && !schedule) return null;
  const without = (m ? `${message.slice(0, m.index)} ${message.slice(m.index + m[0].length)}` : message)
    .replace(SCHEDULE, ' ').replace(/\s+/g, ' ').replace(/\s+([,.!?])/g, '$1').trim();
  return { when: (m?.[0] ?? '').replace(/^[\s,]+/, ''), rest: ONLY_DELIVERY.test(without) ? '' : without };
}
