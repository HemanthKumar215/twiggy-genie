// The words of the menus, the words people use around them, and how things are said back.
// Shared by the chat and by search, so that "something filling" means the same to both.

import type { Commerce } from '../commerce.ts';
import { CHAINS } from './nlu.ts';

/** One dosa, two dosas: menus and people differ on the s. */
export const stem = (w: string) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
/** "Veg Hakka Noodles (Large)" without its size. */
export const baseName = (name: string) => name.split(' (')[0]!;
const nameWords = (name: string) => name.toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).filter(Boolean).map(stem);
/** Are all of these words in the dish's name? */
export const nameHas = (name: string, terms: string[]) => { const n = nameWords(name); return terms.every((t) => n.includes(t)); };

let vocabCache: Set<string> | null = null;
/** Every word that occurs in a dish name. */
export function dishVocabulary(commerce: Commerce): Set<string> {
  vocabCache ??= new Set([...commerce.dishes.values()].flatMap((d) => nameWords(d.name)).filter((w) => w.length > 1));
  return vocabCache;
}

let namesCache: string[][] | null = null;
/** The words of each distinct dish name, e.g. ["pav", "bhaji"], so the parser can tell dishes apart. */
export function dishNames(commerce: Commerce): string[][] {
  namesCache ??= [...new Set([...commerce.dishes.values()].map((d) => baseName(d.name)))].map(nameWords);
  return namesCache;
}

let placesCache: RegExp | null = null;
/** A restaurant's name, in full or nearly ("sweet corner"), or one made of the same words that doesn't exist ("spice house 7"). */
export function placeNames(commerce: Commerce): RegExp {
  const words = (at: number) => [...new Set([...commerce.restaurants.values()].map((r) => r.name.toLowerCase().split(' ')[at] ?? ''))].filter((w) => /^[a-z]+$/.test(w)).join('|');
  placesCache ??= new RegExp(`(?<![a-z0-9])(?:(?:${words(0)}) (?:${words(1)})(?: \\d{1,3})?|${CHAINS})(?![a-z0-9])`);
  return placesCache;
}

// ------------------------------------------------------------------ said back
/** "a, b and c" */
export const listed = (words: string[], and = 'and') => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} ${and} ${words.at(-1)}`);
/** A cuisine as people say it: "desserts", "street food", "North Indian food". */
export const cuisineName = (c: string) => ({ Biryani: 'biryani', Desserts: 'desserts', Healthy: 'healthy food', Seafood: 'seafood', 'Street Food': 'street food' }[c] ?? `${c} food`);
/** Allergens as people say them: "peanuts", "tree nuts". */
export const allergenName = (a: string) => ({ peanut: 'peanuts', tree_nut: 'tree nuts', egg: 'eggs' }[a] ?? a.replace(/_/g, ' '));
/** An allergen violation as people say it: "allergen: contains tree_nut" is "contains tree nuts". Null for one about the diet. */
export function allergenReason(violation: string): string | null {
  const m = /^(?:allergen: )?(?:(contains|likely contains|name suggests) (.+)|egg dish)$/.exec(violation);
  if (!m) return null;
  return m[2] ? `${m[1] === 'contains' ? 'contains' : 'likely contains'} ${allergenName(m[2])}` : 'contains eggs';
}

// ------------------------------------------------------------------ how people say it
/** How people ask for food without naming any, and the dishes on these menus that answer it. */
export const MOODS: { says: RegExp; want: string; dishes: string[]; mild?: boolean }[] = [
  { says: /\b(?:(?:upset|bad|sick|weak|sensitive) (?:stomach|tummy)|(?:stomach|tummy)(?:'s| is| feels)? (?:upset|bad|sick|hurting|hurts|aching|weak|not \w+)|stomach ?ache|acidity|fever|unwell|not (?:feeling )?(?:well|good)|(?:feeling|i'm|i am) (?:sick|ill)|hangover|hungover|pet (?:kharab|dard)|bimar|tabiyat)\b/,
    want: 'easy on the stomach', dishes: ['Millet Khichdi', 'Idli Sambar', 'Rava Upma', 'Jeera Rice', 'Lemon Rice'], mild: true },
  { says: /\b(?:no teeth|soft|easy to chew|toddler|baby|grand(?:ma|mother|pa|father)|dadi|nani|elderly)\b/,
    want: 'soft and mild', dishes: ['Millet Khichdi', 'Idli Sambar', 'Rava Upma', 'Fruit Custard', 'Dal Makhani'], mild: true },
  { says: /\b(?:rain|rainy|raining|monsoon|baa?rish)\b/,
    want: 'right for a rainy day', dishes: ['Vada Pav', 'Pav Bhaji', 'Medu Vada', 'Chilli Paneer', 'Veg Manchurian'] },
  { says: /\b(?:(?:have|got|caught) (?:a |the )?(?:cold|cough|flu)|sore throat|soupy|warm|warming|co[sz]y|comfort(?:ing)?|home ?(?:ly|style|made)|ghar jaisa|winter)\b/,
    want: 'warm and comforting', dishes: ['Dal Makhani', 'Idli Sambar', 'Millet Khichdi', 'Pav Bhaji', 'Veg Dum Biryani'] },
  { says: /\b(?:protein|gym|work ?out|working out|muscles?|bulking)\b/,
    want: 'with plenty of protein', dishes: ['Grilled Chicken Bowl', 'Paneer Tikka Salad', 'Sprouts Chaat', 'Kadai Paneer', 'Chilli Paneer', 'Dal Makhani'] },
  { says: /\b(?:party|guests|(?:friends|people) (?:are )?(?:coming|over)|get[- ]together|birthday|(?:to|for) shar(?:e|ing))\b/,
    want: 'good for sharing', dishes: ['Hyderabadi Chicken Biryani', 'Veg Dum Biryani', 'Veg Hakka Noodles', 'Chilli Paneer', 'Pani Puri', 'Pav Bhaji'] },
  { says: /\b(?:date night|impress|romantic|anniversary|special occasion|celebrat\w+|fancy)\b/,
    want: 'a bit special', dishes: ['Hyderabadi Chicken Biryani', 'Paneer Butter Masala', 'Butter Chicken', 'Paneer Biryani', 'Rasmalai'] },
  { says: /\b(?:crunchy|crispy|crisp|kurkura)\b/,
    want: 'crunchy', dishes: ['Medu Vada', 'Masala Dosa', 'Bhel Puri', 'Pani Puri', 'Veg Manchurian', 'Fish Fry'] },
  { says: /\b(?:tangy|sour|khatta)\b/,
    want: 'tangy', dishes: ['Pani Puri', 'Bhel Puri', 'Sprouts Chaat', 'Lemon Rice'] },
  { says: /\b(?:creamy|cheesy|buttery|rich)\b/,
    want: 'rich and creamy', dishes: ['Paneer Butter Masala', 'Butter Chicken', 'Dal Makhani', 'Rasmalai'] },
  { says: /\b(?:finger food|on the go|with my hands|movie|netflix|(?:cricket|football) match|watching)\b/,
    want: 'easy to eat with your hands', dishes: ['Vada Pav', 'Chicken Kathi Roll', 'Dabeli', 'Medu Vada', 'Pani Puri'] },
  { says: /\b(?:starving|famished|(?:very|so|super|really) hungry|hungry \w+|filling|heavy|big meal|feast|cheat (?:day|meal)|treat myself|pet bhar\w*|bahut bhook\w*|kuch nahi khaya)\b/,
    want: 'properly filling', dishes: ['Hyderabadi Chicken Biryani', 'Chole Bhature', 'Veg Dum Biryani', 'Paneer Biryani', 'Pav Bhaji', 'Butter Chicken', 'Veg Thali', 'Paneer Butter Masala', 'Kadai Paneer',
      // and for those who can't have any of these: no dairy, gluten or nuts, or nothing hot
      'Masala Dosa', 'Millet Khichdi', 'Grilled Chicken Bowl', 'Mutton Biryani', 'Schezwan Fried Rice', 'Veg Hakka Noodles', 'Idli Sambar', 'Jeera Rice'] },
];

/** Dishes that make a reasonable stand-in when the requested one is not served nearby. */
export const DISH_FAMILIES: Record<string, string[][]> = {
  biryani: [['pulao'], ['rice'], ['khichdi']],
  pulao: [['biryani'], ['rice'], ['khichdi']],
  rice: [['biryani'], ['pulao'], ['khichdi']],
  khichdi: [['rice'], ['pulao'], ['biryani']],
  noodle: [['fried', 'rice'], ['manchurian'], ['chilli']],
  dosa: [['idli'], ['vada'], ['upma'], ['uttapam']],
  idli: [['dosa'], ['vada'], ['upma']],
  vada: [['idli'], ['dosa'], ['pav']],
  curry: [['masala'], ['makhani'], ['kadai']],
  paratha: [['bhature'], ['roll'], ['thali']],
  roll: [['wrap'], ['paratha'], ['pav']],
  salad: [['bowl'], ['chaat'], ['sprout']],
  chaat: [['puri'], ['bhel'], ['sprout']],
  thali: [['dal'], ['paneer'], ['rice']],
};

/** Dishes for "something light". */
export const LIGHT = /idli|upma|salad|sprouts|khichdi|custard/i;

/** Everyday words that say nothing about the food. What is left tells how much of a message the rules missed. */
export const EVERYDAY = new Set(('the and for with but not you your can could would will may please get give have had has want wants need needs like some something anything food foods eat eating meal meals dish dishes item items order find show make made '
  + 'what which who how that this these those there here now today tonight later soon good nice best great popular tasty yummy delicious very really just only also too all any one our out off are was were its '
  + 'recommend suggest surprise choose pick decide whatever options ideas idea suggestions choices me us we i a an in on at to of is it be do so or if my mood feel feeling hungry kuch chahiye khana khane mujhe hai lunch dinner breakfast snack snacks supper nashta '
  + 'under below less than budget rupees minutes mins min within fast quick quickly asap cheap light mild spicy hot veg vegetarian vegan jain genie hey hello thanks hmm oh ok okay brunch').split(' '));

/** Words the rules act on, and the ones around them. In a request that is clear already, these don't call for a second opinion. */
export const UNDERSTOOD = new Set(('what\'s who\'s where\'s how\'s thing things am i\'m i\'d i\'ve i\'ll we\'re we\'ve we\'ll it\'s that\'s let\'s don\'t doesn\'t can\'t won\'t isn\'t shouldn\'t must should might shall may going go be been being got getting let know think say said tell try trying take takes taking come comes keep help look looking search open available possible able '
  + 'order ordering ordered place placing send sending bring deliver delivers delivered delivery arrive arrives arriving reach reaches fetch buy serve served preferably prefer maybe perhaps actually honestly basically also only both either '
  + 'no not without nothing none nor never avoid except free intolerant allergic allergy allergies allergen allergens sensitive meat eggless plant based diet dairy lactose onion garlic non '
  + 'he she they them their he\'s she\'s my his her our us person people someone somebody everyone everybody friend friends family wife husband partner girlfriend boyfriend mom mum mummy mother dad papa father parents kid kids child children son daughter brother sister boss team colleagues guests roommate roommates office home house place desk work alone myself group '
  + 'day morning afternoon evening night midnight noon late early hour hours half time moment next while when after before break rush hurry urgent soon sooner weekend tonight\'s today\'s near nearby nearest closest around here area city '
  + 'money spend spending cost costs costing price priced prices pocket limit limited maximum minimum max most more less least than under over total bill low lower high cheaper cheapest affordable economical expensive economy rupee range '
  + 'rated rating ratings star stars top highly recommended favourite favorite famous healthy fresh proper decent complete full simple different new filling big small large regular portion bite bites plate side main course quickest fastest every any '
  + 'spice spices spicier spiciest chilli extra super little bit too much medium fiery level '
  + 'ka ke ki ko se mein me par pe aur ya bhi hi toh to na ji haan nahi bhai yaar arre bhejo bhej do dena de dedo lao la mangao karo kar khilao khila khaana khane lagi lag rahi raha bhook andar tak kam zyada thoda thodi sa si wala wali sasta accha acha badhiya jaldi abhi aaj raat subah shaam dopahar log logon liye aisa aisi jo wo woh jaye jaaye milega milegi mirchi bachon eats grub lunchtime dinnertime broke teekha chatpata masaledar halka phulka mat mann man mood hum hume mera meri mere ek bina khaya').split(' '));
