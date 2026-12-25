// Genie web client: sign-in, the app shell, streaming chat with a visible tool trace, the cart,
// live orders and voice. The landing page, browsing, group orders and chat cards have their own
// modules. No framework, no build step.

import {
  $, $$, ALLERGENS, DIET_ICON, DIET_TEXT, STATUS_TEXT, STEPS, STEP_TEXT,
  allergenList, allergenText, choose, esc, icon, md, rupee, toast, vegMark,
} from './lib.js';
import { confirmRow, optionCards, previewCard, starterCards } from './cards.js';
import { initBrowse } from './browse.js';
import { initGroups } from './groups.js';
import { clientConfig, initLanding, setupNote } from './landing.js';

const REVIEW = 'Review my cart'; // Genie answers with a preview and waits for a "yes"
const newSessionId = () => 's' + Math.random().toString(36).slice(2, 10);

const state = {
  token: localStorage.getItem('twiggy_token'),
  user: null,
  // A page load starts a new conversation, so a "yes" can only answer a preview that is on screen.
  sessionId: newSessionId(),
  busy: false,
  awaiting: false,   // Genie is waiting for a "yes"
  preview: null,     // the preview card whose confirmation id still works
  blocks: [],        // option cards and confirm buttons that the next message retires
  suggestions: [],   // Genie's opening suggestions, offered again when nothing is pending
  cartCount: 0,
  orders: new Map(),
  olderOpen: false,  // the orders before the last five are folded out
  speak: false,
  eventsAbort: null,
};

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(state.token ? { authorization: `Bearer ${state.token}` } : {}), ...(opts.headers || {}) },
  });
  if (res.status === 401 && state.token) { signOut(); throw new Error('Your session has ended. Please sign in again.'); }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) throw Object.assign(new Error(data?.error?.message || `The server answered ${res.status}. Please try again.`), { code: data?.error?.code });
  return data;
}

/** Read a server-sent event stream opened with fetch, so the token stays in a header. */
async function* sse(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const lines = buffer.slice(0, end).split('\n');
      buffer = buffer.slice(end + 2);
      const data = lines.find((l) => l.startsWith('data: '));
      if (data) yield { event: lines.find((l) => l.startsWith('event: '))?.slice(7), data: JSON.parse(data.slice(6)) };
    }
  }
}

// ------------------------------------------------------------------ signing in and out
function fillAllergenBoxes(fieldset, selected = []) {
  $$('label', fieldset).forEach((l) => l.remove());
  for (const a of [...ALLERGENS, ...selected.filter((x) => !ALLERGENS.includes(x))]) { // "sesame", set over the API, survives a save
    const l = document.createElement('label');
    l.innerHTML = `<input type="checkbox" name="allergens" value="${esc(a)}" ${selected.includes(a) ? 'checked' : ''}> ${esc(allergenText(a))}`;
    fieldset.append(l);
  }
}

function profileFrom(form) {
  const data = new FormData(form);
  return {
    name: data.get('name'), city: data.get('city'), address: data.get('address'), diet: data.get('diet'),
    budget: Number(data.get('budget')), allergens: data.getAll('allergens'),
  };
}

const accountTabs = $$('#account-tabs button');
accountTabs.forEach((t) => t.addEventListener('click', () => {
  choose(accountTabs, t);
  $('#login-form').hidden = t.dataset.tab !== 'login';
  $('#signup-form').hidden = t.dataset.tab !== 'signup';
  $('#auth-error').textContent = '';
}));

async function submitAccount(form, path, body) {
  const button = $('button[type="submit"]', form);
  $('#auth-error').textContent = '';
  button.disabled = true;
  try { onAuthed(await api(path, { method: 'POST', body: JSON.stringify(body) })); } catch (e) { $('#auth-error').textContent = e.message; }
  button.disabled = false;
}
$('#login-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const data = new FormData(e.target);
  submitAccount(e.target, '/api/auth/login', { email: data.get('email'), password: data.get('password') });
});
$('#signup-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const data = new FormData(e.target);
  submitAccount(e.target, '/api/auth/signup', { ...profileFrom(e.target), email: data.get('email'), password: data.get('password') });
});

/** Signed in. `say` is sent to Genie right away (the landing page's trap buttons use it). */
function onAuthed({ token, user }, say) {
  state.token = token;
  state.user = user;
  localStorage.setItem('twiggy_token', token);
  showApp(say);
}

function signOut() {
  if (state.token) fetch('/api/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${state.token}` }, keepalive: true }).catch(() => {});
  state.eventsAbort?.abort();
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  dropPreview('Signed out.');
  Object.assign(state, { token: null, user: null, suggestions: [], olderOpen: false, sessionId: newSessionId() });
  localStorage.removeItem('twiggy_token');
  state.orders.clear();
  groups.reset();
  browse.reset();
  renderCart(null);
  renderOrders();
  $('#messages').innerHTML = '';
  showLanding();
}
$('#btn-logout').addEventListener('click', () => signOut());

function showLanding() {
  document.documentElement.classList.remove('has-token');
  $('#app').hidden = true;
  $('#auth').hidden = false;
  window.scrollTo(0, 0);
  landing.show();
  groups.showJoinCard();
}

async function showApp(say) {
  $('#auth').hidden = true;
  $('#app').hidden = false;
  window.scrollTo(0, 0);
  try {
    if (!state.user) state.user = await api('/api/me');
    renderProfile();
    browse.reset();
    setMobileView('chat');
    await startChat();
  } catch (e) {
    if (state.token) systemMsg(`Couldn't start: ${e.message} Reload the page to try again.`, 'x');
    return;
  }
  refreshCart();
  loadOrders();
  groups.load().then(() => groups.joinPending());
  listenForEvents();
  if (say) send(say); else focusInput();
}

// ------------------------------------------------------------------ app shell
function renderProfile() {
  const u = state.user;
  $('#profile-pill').innerHTML = [
    `<span class="tag">${icon('pin', 'sm')}${esc(u.city)}</span>`,
    `<span class="tag diet">${DIET_ICON[u.diet] || ''} ${esc(DIET_TEXT[u.diet] || u.diet)}</span>`,
    ...u.allergens.map((a) => `<span class="tag allergy">No ${esc(allergenText(a))}</span>`),
    `<span class="tag">${rupee(u.budget)} budget</span>`,
  ].join('');
}

function renderWeather(w) {
  const el = $('#weather-pill');
  el.hidden = !w;
  if (!w) return;
  const name = { rain: 'rain', storm: 'rain', cloudy: 'cloud', fog: 'cloud', cold: 'cloud' }[w.kind] || (w.is_day ? 'sun' : 'moon');
  el.innerHTML = `${icon(name, 'sm')}${esc(w.temp_c)}°C`;
  el.title = `Weather in ${w.city}, from Open-Meteo`;
}

const viewTabs = $$('.view-tab');
function setView(view) {
  choose(viewTabs, viewTabs.find((t) => t.dataset.view === view));
  $('#view-chat').hidden = view !== 'chat';
  $('#view-browse').hidden = view !== 'browse';
  if (view === 'browse') browse.show();
}
viewTabs.forEach((t) => t.addEventListener('click', () => setMobileView(t.dataset.view)));

/** Phones show one section at a time: chat, browse, cart or orders. Wider screens ignore the last two. */
const mobileTabs = $$('.mobile-nav button');
function setMobileView(view) {
  $('#app').dataset.mview = view;
  choose(mobileTabs, mobileTabs.find((b) => b.dataset.mview === view));
  if (view === 'chat' || view === 'browse') setView(view);
}
mobileTabs.forEach((b) => b.addEventListener('click', () => setMobileView(b.dataset.mview)));

/** Focus the message box, except on touch screens, where that would pop the keyboard over the reply. */
function focusInput() { if (matchMedia('(hover: hover)').matches) $('#input').focus({ preventScroll: true }); }
function askForAddress() { const i = $('#input'); i.value = 'deliver to '; i.focus(); }

// ------------------------------------------------------------------ chat: messages
function scrollDown() { const m = $('#messages'); m.scrollTop = m.scrollHeight; }

function addMessage(kind, html) {
  const el = document.createElement('div');
  el.className = `msg ${kind}`;
  el.innerHTML = html;
  $('#messages').append(el);
  scrollDown();
  return el;
}
function systemMsg(text, name) { addMessage('system', `${icon(name, 'sm')}<span>${esc(text)}</span>`); }

/** One Genie reply: tool calls as they run, the text, then any cards. */
function genieMessage(waiting = false) {
  const el = addMessage('genie', '<div class="trace"></div><div class="bubble"></div><div class="extras"></div><div class="meta"></div>');
  const [trace, bubble, extras, meta] = el.children;
  const tools = new Map();
  let said = '';  // everything Genie said, for reading aloud
  let shown = ''; // what the bubble shows: the parts drawn as cards are left out
  let hasCard = false;
  const draw = () => { bubble.innerHTML = shown.trim() ? md(shown) : ''; scrollDown(); };
  if (waiting) bubble.innerHTML = '<span class="thinking" role="img" aria-label="Genie is working on it"><i></i><i></i><i></i></span>';

  return {
    said: () => said,
    text(delta) {
      said += delta;
      const at = hasCard ? delta.indexOf('🛒 **Order preview') : -1; // the same preview also came as data
      shown += at >= 0 ? delta.slice(0, at) : delta;
      draw();
    },
    fail(message) { shown += `\n\n${message}`; bubble.classList.add('failed'); draw(); },
    toolCall({ id, name, args = {} }) {
      const row = document.createElement('details');
      row.className = 'tool pending';
      const brief = Object.entries(args).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
      row.innerHTML = `<summary><span class="tool-icon"><span class="spinner" aria-hidden="true"></span></span><span class="name">${esc(name)}</span><span class="args">${esc(brief)}</span><span class="state">running</span></summary><pre>${esc(JSON.stringify(args, null, 2))}</pre>`;
      trace.append(row);
      tools.set(id, row);
      scrollDown();
    },
    toolResult({ id, ok, summary }) {
      const row = tools.get(id);
      if (!row) return;
      row.className = `tool ${ok ? 'ok' : 'err'}`;
      $('.tool-icon', row).innerHTML = icon(ok ? 'check' : 'x', 'sm');
      $('.state', row).textContent = summary;
      $('pre', row).textContent += `\n\n${ok ? 'Result' : 'Refused'}: ${summary}`;
    },
    note(text) {
      const row = document.createElement('p');
      row.className = 'tool note';
      row.innerHTML = `<span class="tool-icon">${icon('spark', 'sm')}</span><span>${esc(text)}</span>`;
      trace.append(row);
      scrollDown();
    },
    preview(p) {
      hasCard = true;
      const card = previewCard(p, { onReply: send, onAddress: askForAddress });
      extras.append(card.el);
      scrollDown();
      return card;
    },
    options(list) {
      shown = shown.split('\n').filter((line) => !/^\d\. \*\*/.test(line)).join('\n'); // the list becomes cards
      draw();
      const cards = optionCards(list, send);
      extras.append(cards.el);
      state.blocks.push(cards);
      scrollDown();
    },
    starters(list) {
      const cards = starterCards(list, send);
      extras.append(cards.el);
      state.blocks.push(cards);
    },
    askAgain(total) {
      const row = confirmRow(total, send);
      extras.append(row.el);
      state.blocks.push(row);
      scrollDown();
    },
    done(metrics) {
      draw();
      if (metrics) meta.textContent = `${metrics.tool_calls} tool call${metrics.tool_calls === 1 ? '' : 's'} · ${(metrics.latency_ms / 1000).toFixed(1)}s · ${{ llm: 'AI model', hybrid: 'rules + AI model' }[metrics.planner] ?? 'rules planner'}`;
    },
  };
}

function setChips(list) {
  const box = $('#chips');
  box.innerHTML = '';
  for (const text of list) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = text;
    b.addEventListener('click', () => send(text));
    box.append(b);
  }
}

/** Useful next messages once a turn is over. Cards carry their own buttons, so chips never repeat them. */
function nextChips({ placed, options, fresh }) {
  if (state.awaiting) {
    if (!fresh) return [];
    const one = fresh.items.length === 1 && fresh.items[0].quantity === 1;
    return [one && 'Make it two', fresh.items.some((i) => i.spice_level >= 2) && 'Something less spicy', 'Something else'].filter(Boolean);
  }
  if (options) return [];
  if (placed) return ['Track my order', 'Cancel my order'];
  const live = [...state.orders.values()].some(isLive);
  return [state.cartCount && REVIEW, live && 'Track my order', ...state.suggestions].filter(Boolean).slice(0, 4);
}

function dropPreview(why) {
  state.preview?.close(why);
  state.preview = null;
  state.awaiting = false;
  state.blocks.splice(0).forEach((b) => b.retire());
  renderAwaiting();
}

// ------------------------------------------------------------------ chat: talking to Genie
async function startChat() {
  dropPreview('A new chat was started.');
  $('#messages').innerHTML = '';
  const g = await api('/api/chat/greeting');
  const m = genieMessage();
  m.text(g.text);
  m.starters(g.starters);
  m.done();
  state.suggestions = g.suggestions;
  setChips([]);
  renderWeather(g.weather);
}

async function send(text) {
  text = String(text).trim();
  if (!text || state.busy || !state.token) return;
  const session = state.sessionId;
  state.busy = true;
  setMobileView('chat');
  $('#btn-send').disabled = true;
  $('#input').value = '';
  setChips([]);
  state.blocks.splice(0).forEach((b) => b.retire());
  const before = state.preview;
  before?.busy();
  addMessage('user', esc(text));
  const reply = genieMessage(true);
  let metrics = null; let fresh = null; let placed = false; let options = false; let failure = '';

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ message: text, session_id: session }),
    });
    if (res.status === 401) signOut();
    if (res.status === 429) throw new Error("That's a lot of messages in one minute. Wait a few seconds and try again.");
    if (!res.ok) throw new Error(`The server answered ${res.status}. Please try again.`);
    for await (const { data: e } of sse(res)) {
      if (session !== state.sessionId) break; // signed out meanwhile
      switch (e.type) {
        case 'text': reply.text(e.delta); break;
        case 'tool_call': reply.toolCall(e); break;
        case 'tool_result': reply.toolResult(e); break;
        case 'note': reply.note(e.text); break;
        case 'cart': renderCart(e.cart); break;
        case 'preview': fresh?.close('Replaced by the newer preview below.'); fresh = reply.preview(e.preview); break;
        case 'options': options = true; reply.options(e.options); break;
        case 'order': placed = true; upsertOrder(e.order); break;
        case 'error': reply.fail(e.message); break;
        case 'done': metrics = e.metrics; break;
      }
    }
    if (!metrics && session === state.sessionId) throw new Error('The connection dropped before Genie finished.');
  } catch (e) {
    failure = e.message;
    reply.fail(failure);
  }
  state.busy = false;
  $('#btn-send').disabled = false;
  if (session !== state.sessionId) return;
  reply.done(metrics);

  // Settle the preview that was on screen when this message was sent.
  state.awaiting = !!metrics?.awaiting_confirmation;
  if (placed) before?.placed();
  else if (failure) before?.close('Something went wrong. Check your orders before you try again.');
  else if (fresh) before?.close('Replaced by the newer preview below.');
  else if (state.awaiting) reply.askAgain(before?.total); // a question was answered, or a large order needs its second yes
  else before?.close('Not placed.');
  state.preview = state.awaiting ? fresh || before : null;
  if (failure) { refreshCart(); loadOrders(); }
  renderAwaiting();
  setChips(nextChips({ placed, options, fresh }));
  speak(reply.said());
  scrollDown();
  focusInput();
}

$('#composer').addEventListener('submit', (e) => { e.preventDefault(); send($('#input').value); });
$('#btn-new-chat').addEventListener('click', async () => {
  if (state.busy) return;
  try {
    await api('/api/chat/reset', { method: 'POST', body: JSON.stringify({ session_id: state.sessionId }) });
    state.sessionId = newSessionId();
    setMobileView('chat');
    await startChat();
    focusInput();
  } catch (e) { toast(e.message); }
});

// ------------------------------------------------------------------ cart
async function refreshCart() { try { renderCart(await api('/api/cart')); } catch { /* the next cart event redraws it */ } }

function renderAwaiting() {
  const b = $('#cart-status');
  b.className = `badge${state.awaiting ? ' await' : ''}`;
  b.textContent = state.awaiting ? 'Waiting for your yes' : '';
}

/** The cart was changed by hand, so a preview on screen no longer matches it (the server refuses its id). */
function cartEdited(cart) {
  renderCart(cart);
  if (state.preview) dropPreview('Your cart changed, so this confirmation no longer works.');
  if (!state.busy) setChips(state.cartCount ? [REVIEW] : $('.starters') ? [] : state.suggestions);
}

function renderCart(cart) {
  const items = cart?.items || [];
  state.cartCount = items.reduce((n, i) => n + i.quantity, 0);
  $('#m-cart-count').hidden = !state.cartCount;
  $('#m-cart-count').textContent = state.cartCount;
  const body = $('#cart-body');
  if (!items.length) {
    body.innerHTML = '<p class="muted">Nothing here yet. Ask Genie for something, or browse restaurants and add dishes yourself.</p>';
    return;
  }
  body.innerHTML = `
    <div class="cart-rest">${esc(cart.restaurant.name)}</div>
    ${items.map((i) => `
      <div class="line">
        <div>${vegMark(i.veg_type)}${esc(i.name)}</div>
        <div class="qty">
          <button type="button" data-dish="${esc(i.dish_id)}" data-q="${i.quantity - 1}" aria-label="One less ${esc(i.name)}">−</button>
          <span>${i.quantity}</span>
          <button type="button" data-dish="${esc(i.dish_id)}" data-q="${i.quantity + 1}" aria-label="One more ${esc(i.name)}">+</button>
        </div>
        <div class="sub">${rupee(i.unit_price)} each · ${rupee(i.line_total)}${i.allergens?.length ? ` · contains ${esc(allergenList(i.allergens))}` : ''}</div>
      </div>`).join('')}
    <div class="totals"><span>Total</span><span>${rupee(cart.total)}</span></div>
    <p class="muted">About ${cart.eta_minutes} min to your door</p>
    ${(cart.warnings || []).map((w) => `<div class="warn">${esc(w)}</div>`).join('')}
    <div class="cart-actions">
      <button class="btn" type="button" id="btn-clear">Clear</button>
      <button class="btn primary" type="button" id="btn-checkout">Review &amp; order</button>
    </div>
    ${groups.isLive() ? '' : `<button class="btn ghost group-start" type="button" id="btn-group">${icon('users')} Order with friends</button>`}`;
  $$('.qty button', body).forEach((b) => b.addEventListener('click', async () => {
    try { cartEdited(await api(`/api/cart/items/${encodeURIComponent(b.dataset.dish)}`, { method: 'PATCH', body: JSON.stringify({ quantity: Number(b.dataset.q) }) })); } catch (e) { toast(e.message); }
  }));
  $('#btn-clear').addEventListener('click', async () => { try { cartEdited(await api('/api/cart', { method: 'DELETE' })); } catch (e) { toast(e.message); } });
  $('#btn-checkout').addEventListener('click', () => send(REVIEW));
  $('#btn-group')?.addEventListener('click', () => { dropPreview('Your cart moved into a group order.'); groups.start(); });
}

// ------------------------------------------------------------------ orders and live events
const isLive = (o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED';

async function loadOrders() {
  try {
    const list = await api('/api/orders');
    state.orders = new Map(list.map((o) => [o.order_id, o]));
    renderOrders();
  } catch { /* live events fill the panel in */ }
}

function upsertOrder(o) {
  const before = state.orders.get(o.order_id);
  state.orders.set(o.order_id, o);
  renderOrders();
  return before;
}

/** Deliveries are simulated faster than real time; show the minutes the order was promised in. */
function etaText(o) {
  const placed = Date.parse(o.placed_at);
  const due = Date.parse(o.estimated_delivery_at);
  const left = Math.ceil(((due - Date.now()) / Math.max(1, due - placed)) * o.eta_minutes);
  return `about ${Math.max(1, left)} min away`;
}

/** When an order was delivered or cancelled, such as "24 Dec, 9:05 pm". */
const endedAt = (o) => new Date(o.timeline.at(-1).at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

function orderCard(o, steps) {
  const at = STEPS.indexOf(o.status);
  return `<article class="order ${o.status === 'CANCELLED' ? 'cancelled' : ''}">
    <div class="order-head"><span>${esc(o.restaurant.name)}</span><span class="price">${rupee(o.total)}</span></div>
    <p class="order-items">${esc(o.items.map((i) => `${i.quantity} × ${i.name}${i.for ? ` for ${i.for}` : ''}`).join(', '))}</p>
    ${steps ? `<ol class="steps">${STEPS.map((s, i) => `<li class="${i <= at ? 'done' : ''}"${i === at ? ' aria-current="step"' : ''}>${STEP_TEXT[s]}</li>`).join('')}</ol>` : ''}
    <div class="order-foot"><span class="status"><strong>${STATUS_TEXT[o.status]}</strong>, ${isLive(o) ? `<span data-eta="${esc(o.order_id)}">${etaText(o)}</span>` : endedAt(o)}</span>
      ${o.can_cancel ? `<button class="btn small" type="button" data-cancel="${esc(o.order_id)}">Cancel</button>` : ''}
      ${!isLive(o) && ownLines(o).length ? `<button class="btn small" type="button" data-again="${esc(o.order_id)}">${icon('refresh', 'sm')} Order again</button>` : ''}
    </div>
  </article>`;
}

/** The last five orders with their progress; the ones before fold out underneath. */
function renderOrders() {
  const body = $('#orders-body');
  const list = [...state.orders.values()].sort((a, b) => b.placed_at.localeCompare(a.placed_at));
  if (!list.length) { body.innerHTML = '<p class="muted">Orders you place show up here and update by themselves.</p>'; return; }
  const older = list.slice(5);
  body.innerHTML = list.slice(0, 5).map((o) => orderCard(o, o.status !== 'CANCELLED')).join('')
    + (list.some(isLive) ? '<p class="muted sim-note">Deliveries are simulated and run faster than real time.</p>' : '')
    + (older.length ? `<details class="older"${state.olderOpen ? ' open' : ''}><summary>${older.length} older order${older.length === 1 ? '' : 's'}</summary>${older.map((o) => orderCard(o, isLive(o))).join('')}</details>` : '');
  $('.older', body)?.addEventListener('toggle', (e) => { state.olderOpen = e.target.open; });
  $$('[data-cancel]', body).forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { upsertOrder(await api(`/api/orders/${b.dataset.cancel}/cancel`, { method: 'POST' })); } catch (e) { toast(e.message); b.disabled = false; }
  }));
  $$('[data-again]', body).forEach((b) => b.addEventListener('click', () => orderAgain(state.orders.get(b.dataset.again), b)));
}
setInterval(() => $$('[data-eta]').forEach((el) => { const o = state.orders.get(el.dataset.eta); if (o) el.textContent = etaText(o); }), 1000);

/** In a group order only your own dishes come back, not your friends'. */
const ownLines = (o) => o.items.filter((i) => i.for === undefined || i.yours);

/** Put a past order back in the cart, then let Genie preview it. Every dish is checked again on the way in. */
async function orderAgain(o, button) {
  if (state.busy) return;
  if (state.cartCount && !confirm("This replaces what's in your cart. Continue?")) return;
  button.disabled = true;
  const skipped = [];
  try {
    await api('/api/cart', { method: 'DELETE' });
    for (const i of ownLines(o)) {
      try { await api('/api/cart/items', { method: 'POST', body: JSON.stringify({ dish_id: i.dish_id, quantity: i.quantity }) }); } catch (e) { skipped.push(e.message); }
    }
    cartEdited(await api('/api/cart'));
  } catch (e) { skipped.push(e.message); }
  button.disabled = false;
  if (skipped.length) toast(skipped[0]);
  if (state.cartCount) send(REVIEW);
}

/** Order and group updates pushed by the server. */
async function listenForEvents() {
  state.eventsAbort?.abort();
  const ctrl = new AbortController();
  state.eventsAbort = ctrl;
  try {
    const res = await fetch('/api/events', { headers: { authorization: `Bearer ${state.token}` }, signal: ctrl.signal });
    if (!res.ok) throw new Error(String(res.status));
    $('#live-dot').classList.add('on');
    for await (const { event, data: o } of sse(res)) {
      if (event === 'group') { groups.refresh(); continue; }
      const before = upsertOrder(o);
      if (groups.owns(o.order_id)) groups.refresh();
      if (before && before.status !== o.status) {
        systemMsg(`${o.restaurant.name}: ${STATUS_TEXT[o.status]}`, o.status === 'CANCELLED' ? 'x' : o.status === 'DELIVERED' ? 'check' : 'bike');
        speak(`Your order is ${STATUS_TEXT[o.status]}`);
      }
    }
  } catch { /* aborted, or the network dropped: reconnect below */ }
  if (ctrl.signal.aborted) return;
  $('#live-dot').classList.remove('on');
  setTimeout(() => { if (state.token && state.eventsAbort === ctrl) { listenForEvents(); loadOrders(); } }, 3000);
}

// ------------------------------------------------------------------ profile
$('#btn-profile').addEventListener('click', () => {
  const f = $('#profile-form');
  const u = state.user;
  for (const k of ['name', 'city', 'address', 'diet', 'budget']) f.elements[k].value = u[k];
  fillAllergenBoxes($('.allergens', f), u.allergens);
  $('#mcp-url').textContent = `${location.origin}/mcp`;
  $('#mcp-setup').hidden = true;
  $('#profile-error').textContent = '';
  $('#profile-dialog').showModal();
});
$('#btn-close-profile').addEventListener('click', () => $('#profile-dialog').close());
$('#profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    state.user = await api('/api/me', { method: 'PUT', body: JSON.stringify(profileFrom(e.target)) });
    $('#profile-dialog').close();
    renderProfile();
    if (state.preview) dropPreview('Your profile changed, so this confirmation no longer works.');
    refreshCart();
    browse.reset();
    if (!$('#view-browse').hidden) browse.show();
  } catch (err) { $('#profile-error').textContent = err.message; }
});

let mcpToken = '';
function showMcpSetup() {
  const client = $('#mcp-client').value;
  $('#mcp-token-out').textContent = clientConfig(client, `${location.origin}/mcp`, mcpToken);
  $('#mcp-note').textContent = `${setupNote(client)} Anyone with this token can order as you, so keep it private.`;
}
$('#mcp-client').addEventListener('change', () => showMcpSetup());
$('#btn-mcp-token').addEventListener('click', async () => {
  try {
    mcpToken = (await api('/api/me/mcp-token', { method: 'POST' })).token;
    $('#mcp-setup').hidden = false;
    showMcpSetup();
  } catch (e) { $('#profile-error').textContent = e.message; }
});

// ------------------------------------------------------------------ voice
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const mic = $('#btn-mic');
mic.hidden = !Recognition;
let listening = null;
mic.addEventListener('click', () => {
  if (listening) { listening.stop(); return; }
  const rec = new Recognition();
  listening = rec;
  rec.lang = 'en-IN';
  rec.interimResults = true;
  mic.classList.add('listening');
  rec.onresult = (e) => {
    const heard = [...e.results].map((r) => r[0].transcript).join('');
    $('#input').value = heard;
    if (e.results[e.results.length - 1].isFinal) send(heard);
  };
  rec.onerror = (e) => {
    if (e.error === 'not-allowed') toast('The microphone is blocked for this site. Allow it in your browser to speak your order.');
    else if (e.error === 'no-speech') toast("I didn't hear anything. Try again a little closer to the microphone.");
  };
  rec.onend = () => { listening = null; mic.classList.remove('listening'); };
  rec.start();
});

const voiceOut = $('#btn-voice-out');
voiceOut.hidden = !('speechSynthesis' in window);
voiceOut.addEventListener('click', () => {
  state.speak = !state.speak;
  voiceOut.setAttribute('aria-pressed', String(state.speak));
  toast(state.speak ? 'Genie will read replies aloud' : 'Reading aloud is off');
  if (!state.speak) speechSynthesis.cancel();
});
/** Reads text aloud, if the listener asked for it. */
function speak(text) {
  if (!state.speak || !text) return;
  const plain = text.replace(/\*\*/g, '').replace(/\p{Extended_Pictographic}|\uFE0F|•/gu, '').replace(/₹\s?/g, 'rupees ').slice(0, 500);
  const u = new SpeechSynthesisUtterance(plain);
  u.lang = 'en-IN';
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

// ------------------------------------------------------------------ boot
const groups = initGroups({ api, onAuthed, systemMsg, speak, refreshCart, clearChips: () => setChips([]), upsertOrder, fillAllergenBoxes });
const browse = initBrowse({ api, onCart: cartEdited });
const landing = initLanding({ api, onAuthed });

fillAllergenBoxes($('#signup-form .allergens'));
localStorage.removeItem('twiggy_session'); // older versions kept the conversation id here
const invite = new URLSearchParams(location.search).get('join');
if (invite) {
  sessionStorage.setItem('twiggy_join', invite);
  history.replaceState(null, '', location.pathname); // keep the invite code out of history and screenshots
}
if (state.token) showApp(); else showLanding();
