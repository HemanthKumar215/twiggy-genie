// Cards inside the chat: dish options you can add, and the order preview you agree to.
// The buttons only send a chat reply ("yes", "the first one"), so Genie's confirmation gate
// decides what happens. No card places an order by itself.

import { $, DIET_TEXT, allergenList, esc, icon, rupee, vegMark } from './lib.js';

/** What to say first: tappable examples under the greeting, gone once the conversation starts. */
export function starterCards(starters, onReply) {
  const el = document.createElement('div');
  el.className = 'starters';
  el.innerHTML = starters.map((x) => `<button class="starter" type="button" data-say="${esc(x.say)}"><span class="starter-icon">${icon(x.icon)}</span><span><strong>${esc(x.say)}</strong><small>${esc(x.note)}</small></span></button>`).join('');
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-say]'); if (b) onReply(b.dataset.say); });
  return { el, retire: () => el.remove() };
}

/** Alternatives Genie offered. `reply` is the sentence that picks each one. */
export function optionCards(options, onReply) {
  const el = document.createElement('div');
  el.className = 'opts';
  el.innerHTML = options.map((o) => `
    <div class="opt">
      <strong>${vegMark(o.veg_type)}${esc(o.name)}</strong>
      <small>${esc(o.restaurant_name)}</small>
      <small>rated ${esc(o.rating ?? '?')} · spice ${esc(o.spice_level ?? '?')}/5${o.allergens?.length ? ` · contains ${esc(allergenList(o.allergens))}` : ''}</small>
      <div class="opt-foot"><span class="price">${rupee(o.price)}${o.quantity > 1 ? ` × ${esc(o.quantity)}` : ''}</span>
        <button class="btn small" type="button" data-reply="${esc(o.reply)}" aria-label="Add ${esc(o.name)}">Add this</button></div>
    </div>`).join('');
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-reply]'); if (b) onReply(b.dataset.reply); });
  return { el, retire: () => el.classList.add('spent') };
}

/** Asked for a second yes (above ₹2,000 or over budget): the buttons again, under the question. */
export function confirmRow(total, onReply) {
  const el = document.createElement('div');
  el.className = 'confirm-row';
  el.innerHTML = `<button class="btn yes" type="button" data-reply="yes">Yes, place it${total ? ` for ${rupee(total)}` : ''}</button><button class="btn" type="button" data-reply="no">Cancel</button>`;
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-reply]'); if (b) onReply(b.dataset.reply); });
  return { el, retire: () => el.remove() };
}

/**
 * The order preview: what you are agreeing to, and the confirmation id that vouches for it,
 * counting down. Once it is used, replaced, expired or the cart changes, the card says so.
 */
export function previewCard(p, { onReply, onAddress }) {
  const unlisted = p.unverified_allergens || p.checked_for?.unverified_allergens || [];
  const allergens = [...new Set([...(p.checked_for?.allergens || []), ...(p.session_allergens || [])])].filter((a) => !unlisted.includes(a));
  const diet = p.session_jain ? 'jain' : p.checked_for?.diet;
  const el = document.createElement('section');
  el.className = 'pv';
  el.setAttribute('aria-label', `Order preview from ${p.restaurant.name}`);
  el.innerHTML = `
    <div class="pv-head">${icon('receipt')}<span>${esc(p.restaurant.name)}</span></div>
    ${p.items.map((i) => `<div class="pv-line"><span>${vegMark(i.veg_type)}${i.quantity} × ${esc(i.name)}</span><span class="price">${rupee(i.line_total)}</span></div>`).join('')}
    <div class="pv-total"><span>Total</span><span class="price">${rupee(p.total)}</span></div>
    <div class="pv-info">
      <div>${icon('clock')}<span>About <b>${p.eta_minutes} min</b></span></div>
      <div>${icon('pin')}<span>Deliver to <b>${esc(p.delivery_address)}</b>${p.delivery_address_is_saved === false ? ' (this order only)' : ''}</span></div>
      <div>${icon('shield')}<span>Checked for <b>${esc((DIET_TEXT[diet] || diet || 'your profile').toLowerCase().replace('jain', 'Jain'))}</b>${allergens.length ? `, no ${esc(allergenList(allergens))}` : ''}${unlisted.length ? `. The menus don't list ${esc(unlisted.join(' or '))}: please ask the restaurant` : ''}</span></div>
    </div>
    ${p.high_value || p.over_budget ? `<div class="pv-warn">${[p.high_value ? 'Above ₹2,000' : '', p.over_budget ? `${p.high_value ? 'above' : 'Above'} your ${rupee(p.budget)} budget` : ''].filter(Boolean).join(' and ')}: Genie will ask you to confirm twice.</div>` : ''}
    <div class="pv-foot">
      <div class="pv-actions">
        <button class="btn yes" type="button" data-act="yes">Yes, place it</button>
        <button class="btn" type="button" data-act="address">Different address</button>
        <button class="btn ghost" type="button" data-act="no">Cancel</button>
      </div>
      <p class="pv-code">Confirmation <code>${esc(p.confirmation_id.slice(0, 9))}…</code> works once, for <b data-left></b></p>
    </div>`;

  const foot = $('.pv-foot', el);
  const left = $('[data-left]', el);
  const until = Date.now() + (p.expires_in_seconds ?? 300) * 1000; // from arrival, so a wrong device clock doesn't matter
  let timer = null;

  const close = (cls, note) => {
    if (!timer) return;
    clearInterval(timer); timer = null;
    el.classList.remove('busy');
    el.classList.add(cls);
    foot.innerHTML = `<p class="pv-note">${icon(cls === 'done' ? 'check' : 'x', 'sm')} ${esc(note)}</p>`;
  };
  const tick = () => {
    const s = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    left.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    if (!s) close('void', 'This confirmation expired. Ask Genie to review your cart again.');
  };
  timer = setInterval(tick, 1000);
  tick();

  el.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'address') onAddress(); else if (act) onReply(act);
  });

  return {
    el,
    total: p.total,
    items: p.items,
    /** A reply is on its way: no more clicks on this card until we know what happened. */
    busy: () => el.classList.add('busy'),
    placed: () => close('done', 'Placed. This confirmation id can never be used again.'),
    close: (note) => close('void', note),
  };
}
