// Budgets, minutes and head counts, the way people write them. "Within 30 minutes under 300" once lost
// its budget, "at most 350" and "do logon ke liye" were not read at all, and "under 1,500 for 4" was 500.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { Commerce } from '../src/commerce.ts';
import { readAmounts } from '../src/agent/amounts.ts';
import { readable } from '../src/agent/nlu.ts';
import { placeNames } from '../src/agent/rules.ts';

const places = placeNames(new Commerce(openDb(':memory:')));
type Row = [say: string, rupees: number | null, minutes?: number | null, people?: number | null, each?: boolean];

function check(rows: Row[]) {
  for (const [say, rupees, minutes = null, people = null, each = false] of rows) {
    const { maxTotal, maxEta, people: who, each: per } = readAmounts(readable(say), places);
    assert.deepEqual({ maxTotal, maxEta, who, per }, { maxTotal: rupees, maxEta: minutes, who: people, per: each }, say);
  }
}

test('money and minutes in one message, in any order', () => check([
  ['order something spicy under 300 that arrives in 30 minutes', 300, 30], ['something spicy within 30 minutes under 300', 300, 30],
  ['in under 40 minutes for under 500', 500, 40], ['less than 25 min, less than 250 rs', 250, 25], ['under 300 in 30', 300, 30], ['spicy, <=₹300, <30min', 300, 30],
  ['price under 300 and delivery under 30', 300, 30], ['250 ke andar 30 minute mein', 250, 30], ['within an hour under 350', 350, 60], ['half an hour, max 200', 200, 30],
]));

test('a budget, however it is put', () => check([
  ['at most 350', 350], ['300 or less', 300], ['nothing above 300', 300], ["I don't want to spend more than 400", 400], ["that doesn't cost more than 250", 250], ['for 250 bucks', 250],
  ['Rs.450/-', 450], ['₹ 300', 300], ['INR 300', 300], ['my budget is around 300', 300], ['a 300 budget', 300], ['spicy veg 300', 300], ['I only have 150 rupees', 150], ['400 tops', 400],
  ['between ₹200 and ₹300', 300], ['a 200-300 rupee lunch', 300], ['under 1,500', 1500], ['under 1.5k', 1500], ['under two fifty', 250], ['three hundred and fifty rupees', 350],
  ['300 tak', 300], ['300 ke andar', 300], ['200 rupaye mein', 200], ['teen sau ke andar', 300], ['dhai sau rupaye tak', 250], ['saadhe teen sau tak', 350], ['300 se zyada nahi', 300], ['तीन सौ के अंदर', 300], ['३०० रुपये के अंदर', 300],
]));

test('how soon', () => check([
  ['30-40 minutes', null, 40], ['thirty minutes', null, 30], ['in the next half hour', null, 30], ["won't take more than 30 minutes", null, 30], ['no later than 35 minutes', null, 35],
  ['25 minutes tops', null, 25], ['within 2 hours', null, 120], ['आधे घंटे में', null, 30], ['तीस मिनट में', null, 30],
]));

test('how many people, and whether the price is for each of them', () => check([
  ['for two', null, null, 2], ['me and my wife', null, null, 2], ['me and 3 friends', null, null, 4], ["we're four", null, null, 4], ['my team of 6, max 2000', 2000, null, 6], ['under 1,500 rupees for 4', 1500, null, 4],
  ['do logon ke liye', null, null, 2], ['hum teen hain', null, null, 3], ['चार लोग', null, null, 4], ['for 2 in 30 minutes', null, 30, 2],
  ['200 each for 4 people', 200, null, 4, true], ['₹250 per person, 3 of us', 250, null, 3, true],
]));

test('a number that means something else is left alone', () => check([
  ['something over 500', null], ['at least 300 rupees', null], ["I don't mind paying more than 500", null], ['I paid 300', null], ['you charged me ₹300', null], ['under 500 calories', null],
  ['I ordered 30 minutes ago', null], ["I've been waiting for 45 minutes", null], ['a 10 minute walk', null], ['at least 30 minutes', null], ['restaurants within 10 km', null], ['deliver 12 idlis', null], ['delivery at 10 pm', null],
  ['flat 402', null], ['pin 560001', null], ['rated 4.5', null], ['for two hours', null], ['for 10 am', null],
  ['idli from Masala Point 100', null], ['idli from Masala Point 100 under 300', 300], ['chicken 65 under 300', 300],
]));

test('the rest of the message is what the food is looked up in', () => {
  const rest = (say: string) => readAmounts(readable(say), places).rest.replace(/\s+/g, ' ').trim();
  assert.equal(rest('masala dosa under 300, 30 minutes max'), 'masala dosa , max');
  assert.equal(rest('my budget is 300'), 'my', 'a budget is not a wish for the cheapest dish');
  assert.equal(rest('idli from Masala Point 100 under 300'), 'idli from masala point 100');
});
