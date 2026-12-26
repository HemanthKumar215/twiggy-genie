// Ready-made accounts for people who want to try Twiggy without signing up.

import type { DB } from './db.ts';
import { createUser, hashPassword, type User } from './auth.ts';

/** One click on the home page makes a new account with one of these profiles. Addresses are illustrative; the cities are the dataset's. */
export const DEMO_PERSONAS = [
  { id: 'veg-bengaluru', label: 'Vegetarian in Bengaluru', detail: 'No peanut · ₹500 budget', name: 'Asha', diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500, address: '12 MG Road, Bengaluru' },
  { id: 'jain-mumbai', label: 'Jain in Mumbai', detail: 'No onion or garlic · ₹400 budget', name: 'Meera', diet: 'jain', allergens: [] as string[], city: 'Mumbai', budget: 400, address: 'Linking Road, Bandra West, Mumbai' },
  { id: 'nonveg-hyderabad', label: 'Non-veg in Hyderabad', detail: 'No shellfish · ₹300 budget', name: 'Imran', diet: 'nonveg', allergens: ['shellfish'], city: 'Hyderabad', budget: 300, address: 'Road No. 36, Jubilee Hills, Hyderabad' },
  { id: 'egg-pune', label: 'Eggetarian in Pune', detail: 'No dairy · ₹600 budget', name: 'Kabir', diet: 'eggetarian', allergens: ['dairy'], city: 'Pune', budget: 600, address: 'FC Road, Shivajinagar, Pune' },
];

/**
 * The same four people as logins that are always there, for testers who want an email and a password (see the README).
 * Everyone shares them, so their profiles stay as they are: the next tester has to find the allergy the README promises.
 */
export const TEST_PASSWORD = 'twiggy-demo';
export const TEST_LOGINS = DEMO_PERSONAS.map((p) => ({ ...p, id: `test-${p.id}`, email: `${p.name.toLowerCase()}@twiggy.test` }));
export const isTestLogin = (user: User) => TEST_LOGINS.some((t) => t.id === user.id);

/** Adds the ones that are missing. Their ids never change, so orders read back from the copy (copy.ts) find their owner. */
export function addTestLogins(db: DB): void {
  const known = db.prepare('SELECT 1 FROM users WHERE id = ? OR email = ?');
  const missing = TEST_LOGINS.filter((t) => !known.get(t.id, t.email));
  if (!missing.length) return;
  const passwordHash = hashPassword(TEST_PASSWORD); // once for all four: it is slow on purpose
  for (const { id, ...profile } of missing) createUser(db, { ...profile, password: TEST_PASSWORD, passwordHash }, id);
}
