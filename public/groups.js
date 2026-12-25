// Group orders: share a link, everyone adds their own dishes, the host reviews and places one order.

import { $, $$, STATUS_TEXT, allergenList, copyText, esc, icon, plural, rupee, toast, vegMark } from './lib.js';

const GROUP_STATUS = { open: 'Open', locked: 'Locked for checkout', ordered: 'Ordered', cancelled: 'Cancelled' };
const inviteKey = (id) => `twiggy_invite_${id}`;
const HIDDEN = 'twiggy_group_hidden';
const JOIN = 'twiggy_join';

export function initGroups({ api, onAuthed, systemMsg, speak, refreshCart, clearChips, upsertOrder, fillAllergenBoxes }) {
  let group = null;
  let preview = null;
  const isLive = () => !!group && (group.status === 'open' || group.status === 'locked');
  const post = (path, body = {}) => api(`/api/groups${path}`, { method: 'POST', body: JSON.stringify(body) });

  async function load() {
    try { render((await api('/api/groups/active')).group); } catch { render(null); }
  }
  async function refresh() {
    if (!group) { await load(); return; }
    try { render(await api(`/api/groups/${group.group_id}`)); } catch { render(null); }
  }

  async function start() {
    try {
      const r = await post('');
      sessionStorage.setItem(inviteKey(r.group.group_id), location.origin + r.invite_url);
      sessionStorage.removeItem(HIDDEN);
      render(r.group);
      refreshCart();
      clearChips(); // an earlier preview was for the personal cart, which is now empty
      systemMsg('Group order started. Share the link from the Group order panel; friends add their own dishes.', 'users');
    } catch (e) { toast(e.message); }
  }

  /** Say what changed since the last time this group was drawn. */
  function announce(before, now) {
    if (!before || before.group_id !== now.group_id) return;
    if (before.status !== now.status) {
      if (now.status === 'locked' && !now.is_host) systemMsg(`${now.host_name} locked the group order and is reviewing it.`, 'lock');
      if (now.status === 'ordered') systemMsg(`The group order from ${now.restaurant.name} is placed!`, 'check');
      if (now.status === 'cancelled') systemMsg('The group order was cancelled.', 'x');
    }
    // Friends hear about delivery progress here (the host already gets it from their own orders).
    if (!now.is_host && now.order && before.order && before.order.status !== now.order.status) {
      const status = STATUS_TEXT[now.order.status] || now.order.status;
      systemMsg(`${now.restaurant.name}: ${status}`, 'bike');
      speak(`The group order is ${status}`);
    }
  }

  const lineHtml = (g, i) => {
    const editable = g.status === 'open';
    const quantity = i.mine && editable
      ? `<button type="button" data-dish="${esc(i.dish_id)}" data-q="${i.quantity - 1}" aria-label="One less ${esc(i.name)}">−</button><span>${i.quantity}</span><button type="button" data-dish="${esc(i.dish_id)}" data-q="${i.quantity + 1}" aria-label="One more ${esc(i.name)}">+</button>`
      : `<span>×${i.quantity}</span>${g.is_host && !i.mine && editable ? `<button class="remove" type="button" data-dish="${esc(i.dish_id)}" data-q="0" data-owner="${esc(i.owner_id)}" aria-label="Remove ${esc(i.name)}">${icon('x', 'sm')}</button>` : ''}`;
    return `<div class="line ${i.unsafe_for_owner ? 'unsafe' : ''}">
      <div>${vegMark(i.veg_type)}${esc(i.name)}</div><div class="qty">${quantity}</div>
      <div class="sub">${rupee(i.unit_price)} each · ${rupee(i.line_total)}${i.unsafe_for_owner ? ' · no longer fits this person, remove it' : ''}</div>
    </div>`;
  };

  function actionsHtml(g) {
    if (g.status === 'open') return `<button class="btn primary" type="button" id="g-add">Add my dishes</button>${g.is_host ? '<button class="btn" type="button" id="g-lock">Lock &amp; review</button>' : ''}`;
    if (g.status === 'locked') {
      return g.is_host ? '<button class="btn" type="button" id="g-unlock">Unlock</button><button class="btn primary" type="button" id="g-review">Review &amp; place</button>'
        : `<p class="muted">${esc(g.host_name)} is reviewing the order.</p>`;
    }
    const o = g.order;
    return `<p class="muted">${o ? `${esc(STATUS_TEXT[o.status] || o.status)} · ${rupee(o.total)}` : GROUP_STATUS[g.status]}</p><button class="btn small" type="button" id="g-close">Close</button>`;
  }

  function render(g) {
    const before = group;
    group = g && sessionStorage.getItem(HIDDEN) !== g.group_id ? g : null;
    $('#group-panel').hidden = !group;
    if (!group) { if (before) refreshCart(); return; }
    announce(before, g);

    const badge = $('#group-status');
    badge.className = `badge ${g.status}`;
    badge.textContent = GROUP_STATUS[g.status] || g.status;
    const invite = sessionStorage.getItem(inviteKey(g.group_id));
    const people = g.members.map((m) => {
      const lines = g.items.filter((i) => i.member === m.ref);
      return `<div class="person">
        <div class="person-head"><span>${esc(m.name)}${m.is_you ? ' <span class="you">(you)</span>' : ''}${m.is_host ? ' · host' : ''}</span><span class="price">${rupee(m.subtotal)}</span></div>
        ${lines.length ? lines.map((i) => lineHtml(g, i)).join('') : '<p class="muted">Nothing yet.</p>'}
      </div>`;
    }).join('');
    const link = !g.is_host || !isLive() ? '' : invite
      ? `<div class="invite"><input id="g-link" readonly value="${esc(invite)}" aria-label="Invite link"><button class="btn small" type="button" id="g-copy">${icon('copy', 'sm')} Copy</button></div>`
      : '<div class="invite"><button class="btn small" type="button" id="g-newlink">Get a new invite link</button></div>';
    const body = $('#group-body');
    body.innerHTML = `
      <div class="cart-rest">${esc(g.restaurant.name)}</div>
      <p class="muted">${esc(g.host_name)}'s group, ${plural(g.members.length, 'person', 'people')}</p>
      ${link}${people}
      <div class="totals"><span>Total</span><span>${rupee(g.total)}</span></div>
      ${g.restaurant.eta_minutes ? `<p class="muted">About ${g.restaurant.eta_minutes} min to ${esc(g.host_name)}'s address</p>` : ''}
      <div class="cart-actions">${actionsHtml(g)}</div>
      ${g.is_host && isLive() ? '<button class="btn ghost small" type="button" id="g-cancel">Cancel group order</button>' : ''}`;

    $$('[data-dish]', body).forEach((b) => b.addEventListener('click', () => setItem(b.dataset.dish, Number(b.dataset.q), b.dataset.owner)));
    const on = (id, fn) => $(id, body)?.addEventListener('click', () => fn()); // never pass the click event on as an argument
    on('#g-add', openMenu);
    on('#g-lock', () => act('lock', { locked: true }));
    on('#g-unlock', () => act('lock', { locked: false }));
    on('#g-review', openPreview);
    on('#g-cancel', () => { if (confirm('Cancel this group order for everyone?')) act('cancel'); });
    on('#g-close', () => { sessionStorage.setItem(HIDDEN, g.group_id); render(null); });
    on('#g-copy', () => copyText(invite, $('#g-copy')));
    on('#g-newlink', async () => {
      try {
        sessionStorage.setItem(inviteKey(g.group_id), location.origin + (await post(`/${g.group_id}/invite`)).invite_url);
        render(group);
      } catch (e) { toast(e.message); }
    });
    if ($('#group-menu-dialog').open) renderMenu();
    if (before?.group_id !== g.group_id) refreshCart(); // the "Order with friends" button depends on the group
  }

  async function act(path, body) {
    try { render(await post(`/${group.group_id}/${path}`, body)); } catch (e) { toast(e.message); }
  }

  async function setItem(dishId, quantity, ownerId) {
    try {
      render(await api(`/api/groups/${group.group_id}/items`, {
        method: 'PUT', body: JSON.stringify({ dish_id: dishId, quantity, ...(ownerId ? { owner_id: ownerId } : {}) }),
      }));
      $('#group-menu-error').textContent = '';
    } catch (e) {
      if ($('#group-menu-dialog').open) $('#group-menu-error').textContent = e.message; else toast(e.message);
    }
  }

  // ---------------------------------------------------------------- the menu dialog
  function openMenu() {
    $('#group-menu-title').textContent = `Add your dishes from ${group.restaurant.name}`;
    $('#group-menu-search').value = '';
    $('#group-menu-error').textContent = '';
    renderMenu();
    $('#group-menu-dialog').showModal();
    $('#group-menu-search').focus();
  }
  function renderMenu() {
    if (!group) { $('#group-menu-dialog').close(); return; }
    const q = $('#group-menu-search').value.trim().toLowerCase();
    const mine = new Map(group.items.filter((i) => i.mine).map((i) => [i.dish_id, i.quantity]));
    const dishes = group.menu.filter((d) => !q || d.name.toLowerCase().includes(q));
    const box = $('#group-menu-list');
    box.innerHTML = dishes.map((d) => {
      const n = mine.get(d.id) || 0;
      return `<div class="menu-item">
        <div>${vegMark(d.veg_type)}${esc(d.name)}</div>
        <div class="qty">${n ? `<button type="button" data-dish="${esc(d.id)}" data-q="${n - 1}" aria-label="One less ${esc(d.name)}">−</button><span>${n}</span>` : ''}<button type="button" data-dish="${esc(d.id)}" data-q="${n + 1}" aria-label="Add ${esc(d.name)}">+</button></div>
        <div class="sub">${rupee(d.price)} · rated ${d.rating} · spice ${d.spice_level}/5${d.allergens.length ? ` · contains ${esc(allergenList(d.allergens))}` : ''}</div>
      </div>`;
    }).join('') || `<p class="empty">${q ? 'No dish matches that search.' : 'Nothing on this menu fits your diet and allergies.'}</p>`;
    $$('[data-dish]', box).forEach((b) => b.addEventListener('click', () => setItem(b.dataset.dish, Number(b.dataset.q))));
  }
  $('#group-menu-search').addEventListener('input', () => renderMenu());
  $('#group-menu-done').addEventListener('click', () => $('#group-menu-dialog').close());

  // ---------------------------------------------------------------- the host's checkout dialog
  async function openPreview(address) {
    const dialog = $('#group-preview-dialog');
    try {
      preview = await post(`/${group.group_id}/preview`, address ? { delivery_address: address } : {});
    } catch (e) {
      if (dialog.open) $('#group-preview-error').textContent = e.message; else toast(e.message);
      return;
    }
    const p = preview;
    const byPerson = Map.groupBy ? Map.groupBy(p.items, (i) => i.for) : p.items.reduce((m, i) => m.set(i.for, [...(m.get(i.for) || []), i]), new Map());
    $('#group-preview-body').innerHTML = `
      <p class="muted">${esc(p.restaurant.name)}, about ${p.eta_minutes} min</p>
      <label>Deliver to${p.delivery_address_is_saved ? '' : ' (this order only)'}
        <span class="with-btn"><input id="gp-addr" maxlength="200" value="${esc(p.delivery_address)}"><button type="button" class="btn" id="gp-addr-btn">Update</button></span>
      </label>
      ${[...byPerson].map(([name, items]) => `<div class="preview-person">${esc(name)}</div>${items.map((i) => `<div class="pv-line"><span>${i.quantity} × ${esc(i.name)}</span><span class="price">${rupee(i.line_total)}</span></div>`).join('')}`).join('')}
      <div class="totals"><span>Total</span><span>${rupee(p.total)}</span></div>
      <p class="hidden-note">${icon('shield')}Everyone's dishes were checked against their own diet and allergies.</p>
      ${p.high_value ? `<label class="ack"><input type="checkbox" id="ack-high"> Yes, I confirm ${rupee(p.total)} (above ₹2,000)</label>` : ''}
      ${p.over_budget ? `<label class="ack"><input type="checkbox" id="ack-budget"> Yes, go above my ${rupee(p.budget)} budget</label>` : ''}
      <p class="muted">This preview works for ${Math.round(p.expires_in_seconds / 60)} minutes.</p>`;
    $('#group-preview-error').textContent = '';
    $('#gp-addr-btn').addEventListener('click', () => openPreview($('#gp-addr').value));
    if (!dialog.open) dialog.showModal();
  }
  $('#group-preview-cancel').addEventListener('click', () => $('#group-preview-dialog').close());
  $('#group-preview-place').addEventListener('click', async () => {
    const p = preview;
    const error = $('#group-preview-error');
    if (!p) return;
    if ($('#gp-addr').value.trim() !== p.delivery_address) { error.textContent = 'Press Update to use the new address first.'; return; }
    if (p.high_value && !$('#ack-high')?.checked) { error.textContent = 'Please confirm the amount first.'; return; }
    if (p.over_budget && !$('#ack-budget')?.checked) { error.textContent = 'Please confirm going above your budget first.'; return; }
    try {
      const order = await post(`/${group.group_id}/order`, { confirmation_id: p.confirmation_id, confirm_high_value: p.high_value || undefined, confirm_over_budget: p.over_budget || undefined });
      preview = null;
      $('#group-preview-dialog').close();
      upsertOrder(order);
      refresh();
    } catch (e) { error.textContent = e.message; }
  });

  // ---------------------------------------------------------------- joining from a link
  /** Signed in and arrived with an invite link: ask before joining. */
  async function joinPending() {
    const code = sessionStorage.getItem(JOIN);
    if (!code) return;
    try {
      const p = await post('/invite', { code });
      $('#join-dialog-text').textContent = `${p.host_name} invited you to a group order from ${p.restaurant.name} in ${p.restaurant.city}. You'll only see dishes that fit your diet and allergies.${p.joinable ? '' : ' The host has stopped taking items, so you can no longer join.'}`;
      $('#join-dialog-yes').disabled = !p.joinable;
      $('#join-dialog-error').textContent = '';
      $('#join-dialog').showModal();
    } catch {
      sessionStorage.removeItem(JOIN);
      systemMsg('That group order link is no longer valid.', 'x');
    }
  }
  $('#join-dialog-no').addEventListener('click', () => { sessionStorage.removeItem(JOIN); $('#join-dialog').close(); });
  $('#join-dialog-yes').addEventListener('click', async () => {
    try {
      const r = await post('/join', { code: sessionStorage.getItem(JOIN) });
      sessionStorage.removeItem(JOIN);
      sessionStorage.removeItem(HIDDEN);
      $('#join-dialog').close();
      render(r.group);
      systemMsg(`You joined ${r.group.host_name}'s group order. Press "Add my dishes" to pick yours.`, 'users');
    } catch (e) { $('#join-dialog-error').textContent = e.message; }
  });

  /** Signed out and arrived with an invite link: offer to join as a guest, above everything else. */
  async function showJoinCard() {
    const code = sessionStorage.getItem(JOIN);
    if (!code) return;
    try {
      const p = await post('/invite', { code });
      $('#join-title').innerHTML = `<strong>${esc(p.host_name)}</strong> invited you to a group order from <strong>${esc(p.restaurant.name)}</strong> in ${esc(p.restaurant.city)}.${p.joinable ? ' Add your own dishes, and they place one order for everyone.' : ' The host has stopped taking items, so it can no longer be joined.'}`;
      $('#guest-form').hidden = !p.joinable;
      fillAllergenBoxes($('#guest-form .allergens'));
      $('#join-card').hidden = false;
    } catch { sessionStorage.removeItem(JOIN); }
  }
  $('#guest-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = new FormData(e.target);
    $('#guest-error').textContent = '';
    try {
      const r = await post('/join', { code: sessionStorage.getItem(JOIN), name: data.get('name'), diet: data.get('diet'), allergens: data.getAll('allergens') });
      sessionStorage.removeItem(JOIN);
      $('#join-card').hidden = true;
      onAuthed(r);
    } catch (err) { $('#guest-error').textContent = err.message; }
  });

  return {
    load, refresh, start, isLive, joinPending, showJoinCard,
    /** Is this order the current group's order? Then its panel needs a refresh too. */
    owns: (orderId) => group?.order?.order_id === orderId,
    reset() { group = null; preview = null; $('#group-panel').hidden = true; },
  };
}
