// Helpers and labels shared by every part of the web client.
// Rule for all modules: anything that came from a person, a restaurant or the server goes
// through esc() before it reaches innerHTML, and nothing uses inline styles (the CSP blocks them).

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

export const ALLERGENS = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'];
export const STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
export const STEP_TEXT = {
  PLACED: 'Placed', ACCEPTED: 'Accepted', PREPARING: 'Preparing', OUT_FOR_DELIVERY: 'On the way', DELIVERED: 'Delivered',
};
export const STATUS_TEXT = {
  PLACED: 'Placed', ACCEPTED: 'Accepted by restaurant', PREPARING: 'Being prepared',
  OUT_FOR_DELIVERY: 'Out for delivery', DELIVERED: 'Delivered', CANCELLED: 'Cancelled',
};
export const DIET_TEXT = { veg: 'Vegetarian', jain: 'Jain', eggetarian: 'Eggetarian', nonveg: 'Non-veg' };
export const DIET_ICON = { veg: '🥦', jain: '🌱', eggetarian: '🥚', nonveg: '🍗' };
const ALLERGEN_ICON = { peanut: '🥜', tree_nut: '🌰', dairy: '🥛', gluten: '🌾', soy: '🫘', egg: '🥚', shellfish: '🦐' };
const VEG_TEXT = { veg: 'Vegetarian', egg: 'Contains egg', nonveg: 'Non-vegetarian' };

export const rupee = (n) => '₹' + Number(n).toLocaleString('en-IN');
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const allergenText = (a) => `${ALLERGEN_ICON[a] || ''} ${a.replace(/_/g, ' ')}`.trim();
export const allergenList = (list) => list.map(allergenText).join(', ');

export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Minimal, safe markdown: escape first, then **bold** and line breaks. */
export function md(text) {
  return esc(text.trim())
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('');
}

/** An icon from the sprite at the top of index.html. */
export const icon = (name, cls = '') => `<svg class="ic ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

/** The Indian food mark: green dot for veg, brown triangle for non-veg, amber dot for egg. */
export const vegMark = (type) => `<span class="veg-dot ${esc(type || 'veg')}" role="img" aria-label="${VEG_TEXT[type] || VEG_TEXT.veg}"></span>`;

/** One pressed button in a group (view switcher, client picker, log in / sign up). */
export function choose(buttons, active) {
  for (const b of buttons) {
    b.classList.toggle('active', b === active);
    b.setAttribute('aria-pressed', String(b === active));
  }
}

let toastTimer;
export function toast(message) {
  const t = $('#toast');
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, Math.max(2800, message.length * 55));
}

/** Copy text and flash a tick on the button that asked for it. */
export async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    toast("Your browser blocked copying. Select the text and copy it yourself.");
    return;
  }
  const use = button.querySelector('use');
  button.classList.add('copied');
  use?.setAttribute('href', '#i-check');
  setTimeout(() => { button.classList.remove('copied'); use?.setAttribute('href', '#i-copy'); }, 1500);
}
