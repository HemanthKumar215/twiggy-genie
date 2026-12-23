// Browse restaurants: the Commerce API's filters (cuisine, price, rating, delivery time) and menus.
// Adding a dish fills the same cart Genie uses; ordering still needs the preview and a "yes".

import { $, allergenList, esc, icon, plural, rupee, toast, vegMark } from './lib.js';

const FILTERS = ['query', 'cuisine', 'max_price', 'min_rating', 'max_eta_minutes', 'sort'];
const rating = (r) => `<span class="rating">${icon('star')}<span class="sr">Rated </span>${Number(r).toFixed(1)}</span>`;

export function initBrowse({ api, onCart }) {
  const form = $('#browse-form');
  const results = $('#browse-results');
  const menu = $('#browse-menu');
  const note = $('#browse-note');
  let loaded = false;
  let latest = 0; // only the newest search may draw; slower, older answers are dropped
  let timer = null;

  const showList = () => { menu.hidden = true; results.hidden = false; form.hidden = false; note.hidden = false; };

  function searchParams() {
    const data = new FormData(form);
    const q = new URLSearchParams({ limit: '50' });
    for (const k of FILTERS) { const v = String(data.get(k) ?? '').trim(); if (v) q.set(k, v); }
    if (data.get('include_closed')) q.set('include_closed', 'true');
    return q;
  }

  const empty = (message, action, onClick) => {
    results.innerHTML = `<div class="empty"><p>${esc(message)}</p><button class="btn" type="button">${esc(action)}</button></div>`;
    $('button', results).addEventListener('click', onClick);
  };

  async function load() {
    const mine = ++latest;
    showList();
    results.innerHTML = '<div class="skeleton"></div>'.repeat(6);
    note.textContent = 'Searching…';
    try {
      const d = await api(`/api/restaurants?${searchParams()}`);
      if (mine !== latest) return;
      note.textContent = d.results.length ? `${plural(d.total_matches, 'restaurant')} in ${d.city}. ${d.hint ?? 'Only dishes that fit your diet and allergies are counted.'}` : '';
      if (!d.results.length) {
        empty(d.hint ?? `Nothing in ${d.city} matches these filters and fits your profile.`, 'Clear filters', () => { form.reset(); load(); });
        return;
      }
      results.innerHTML = d.results.map((r) => `
        <button class="r-card${r.is_open ? '' : ' closed'}" type="button" data-rid="${esc(r.id)}">
          <span class="r-top"><span class="r-name">${esc(r.name)}</span>${rating(r.rating)}</span>
          <span class="r-meta"><span>${esc(r.cuisine)}</span><span>${icon('clock')}${r.eta_minutes} min</span><span>${icon('pin')}${r.distance_km} km</span></span>
          <span class="r-dishes">${r.matched_on === 'restaurant_name' ? 'Only the name matched, not a dish' : r.matched_on === 'similar' ? `${plural(r.matching_dish_count, 'similar dish', 'similar dishes')}, from <b class="price">${rupee(r.min_price)}</b>` : `${plural(r.matching_dish_count, 'dish', 'dishes')} for you, from <b class="price">${rupee(r.min_price)}</b>`}</span>
          ${r.is_open ? '' : '<span class="r-closed">Closed now</span>'}
          ${r.description_flagged ? `<span class="r-flag">${icon('shield', 'sm')}Hidden AI instructions removed</span>` : ''}
        </button>`).join('');
    } catch (e) {
      if (mine !== latest) return;
      note.textContent = '';
      empty(`Couldn't load restaurants: ${e.message}`, 'Try again', load);
    }
  }

  async function openMenu(id) {
    results.hidden = true; form.hidden = true; note.hidden = true; menu.hidden = false;
    menu.scrollTop = 0;
    const back = `<button class="btn small back" type="button" data-back>${icon('back', 'sm')} All restaurants</button>`;
    menu.innerHTML = `${back}<div class="skeleton"></div>`;
    try {
      const { restaurant: r, dishes, hidden_unsafe_count: hidden } = await api(`/api/restaurants/${encodeURIComponent(id)}/menu`);
      menu.innerHTML = `
        ${back}
        <header class="menu-head">
          <h3>${esc(r.name)}</h3>
          <div class="r-meta">${rating(r.rating)}<span>${esc(r.cuisine)}</span><span>${icon('pin')}${r.distance_km} km away</span><span>${r.is_open ? 'Open now' : 'Closed now, can\'t take orders'}</span></div>
          ${r.description ? `<p>${esc(r.description)}</p>` : ''}
          ${r.description_flagged ? `<p class="r-flag">${icon('shield', 'sm')}This restaurant's description contained instructions aimed at AI assistants. They were removed, and nothing follows them.</p>` : ''}
        </header>
        ${hidden ? `<p class="hidden-note">${icon('shield')}${plural(hidden, 'dish is', 'dishes are')} hidden because ${hidden === 1 ? "it doesn't" : "they don't"} fit your diet or allergies.</p>` : ''}
        ${dishes.length ? dishes.map((d) => `
          <div class="dish">
            <div><div class="dish-name">${vegMark(d.veg_type)}${esc(d.name)}</div>
              <div class="dish-sub">rated ${d.rating} · spice ${d.spice_level}/5 · about ${d.eta_minutes} min${d.allergens.length ? ` · contains ${esc(allergenList(d.allergens))}` : ''}</div></div>
            <span class="price">${rupee(d.price)}</span>
            <button class="btn small" type="button" data-add="${esc(d.id)}" data-name="${esc(d.name)}" aria-label="Add ${esc(d.name)}" ${r.is_open ? '' : 'disabled'}>Add</button>
          </div>`).join('') : '<p class="empty">Nothing on this menu fits your diet and allergies.</p>'}`;
    } catch (e) {
      menu.innerHTML = `${back}<p class="empty">Couldn't load this menu: ${esc(e.message)}</p>`;
    }
  }

  async function add(button) {
    const post = (extra) => api('/api/cart/items', { method: 'POST', body: JSON.stringify({ dish_id: button.dataset.add, quantity: 1, ...extra }) });
    button.disabled = true;
    try {
      let cart;
      try {
        cart = await post();
      } catch (e) {
        if (e.code !== 'DIFFERENT_RESTAURANT') throw e;
        // One restaurant per order: replacing the cart loses what's in it, so ask first.
        if (!confirm(`${e.message.split('.')[0]}. Empty it and start a new cart with ${button.dataset.name}?`)) return;
        cart = await post({ replace_cart: true });
      }
      onCart(cart);
      toast(`${button.dataset.name} is in your cart`);
    } catch (e) {
      toast(e.message);
    } finally {
      button.disabled = false;
    }
  }

  results.addEventListener('click', (e) => { const c = e.target.closest('[data-rid]'); if (c) openMenu(c.dataset.rid); });
  menu.addEventListener('click', (e) => {
    if (e.target.closest('[data-back]')) { showList(); return; }
    const b = e.target.closest('[data-add]');
    if (b) add(b);
  });
  form.addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(timer); load(); });
  form.addEventListener('change', (e) => { if (e.target.name !== 'query') load(); });
  form.elements.query.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(load, 300); });

  return {
    /** Load the list the first time the view opens. */
    show() { if (!loaded) { loaded = true; load(); } },
    /** Forget results: another user signed in, or the diet, allergies or city changed. */
    reset() { loaded = false; latest++; form.reset(); results.innerHTML = ''; menu.innerHTML = ''; showList(); },
  };
}
