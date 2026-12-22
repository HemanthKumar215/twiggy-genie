// Genie web client: streaming chat with a visible tool trace, live cart, live order tracking,
// and optional voice in/out (Web Speech API). No framework, no build step.

const ALLERGENS = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'];
const STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const STATUS_TEXT = {
  PLACED: 'Placed', ACCEPTED: 'Accepted by restaurant', PREPARING: 'Being prepared',
  OUT_FOR_DELIVERY: 'Out for delivery', DELIVERED: 'Delivered', CANCELLED: 'Cancelled',
};
const DIET_TEXT = { veg: 'Vegetarian', jain: 'Jain', eggetarian: 'Eggetarian', nonveg: 'Non-veg' };

const $ = (s) => document.querySelector(s);
const state = {
  token: localStorage.getItem('twiggy_token'),
  user: null,
  sessionId: localStorage.getItem('twiggy_session') || newSessionId(),
  busy: false,
  awaiting: false,
  orders: new Map(),
  speak: false,
  eventsAbort: null,
};
localStorage.setItem('twiggy_session', state.sessionId);

function newSessionId() { return 's' + Math.random().toString(36).slice(2, 10); }
const rupee = (n) => '₹' + Number(n).toLocaleString('en-IN');

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
/** Minimal, safe markdown: escape first, then **bold** and line breaks. */
function md(text) {
  return esc(text.trim())
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('');
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(state.token ? { authorization: `Bearer ${state.token}` } : {}), ...(opts.headers || {}) },
  });
  if (res.status === 401 && state.token) { logout(); throw new Error('Session expired, please log in again.'); }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  return data;
}

// ------------------------------------------------------------------ auth
function fillAllergenBoxes(fieldset, selected = []) {
  fieldset.querySelectorAll('label').forEach((l) => l.remove());
  for (const a of ALLERGENS) {
    const l = document.createElement('label');
    l.innerHTML = `<input type="checkbox" name="allergens" value="${a}" ${selected.includes(a) ? 'checked' : ''}> ${a.replace('_', ' ')}`;
    fieldset.appendChild(l);
  }
}
function formProfile(form) {
  const fd = new FormData(form);
  return {
    name: fd.get('name'), city: fd.get('city'), address: fd.get('address'), diet: fd.get('diet'),
    budget: Number(fd.get('budget')), allergens: fd.getAll('allergens'),
  };
}

document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
  $('#login-form').hidden = t.dataset.tab !== 'login';
  $('#signup-form').hidden = t.dataset.tab !== 'signup';
  $('#auth-error').textContent = '';
}));

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: fd.get('email'), password: fd.get('password') }) });
    onAuthed(r);
  } catch (err) { $('#auth-error').textContent = err.message; }
});
$('#signup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const r = await api('/api/auth/signup', { method: 'POST', body: JSON.stringify({ ...formProfile(e.target), email: fd.get('email'), password: fd.get('password') }) });
    onAuthed(r);
  } catch (err) { $('#auth-error').textContent = err.message; }
});

function onAuthed({ token, user }) {
  state.token = token;
  localStorage.setItem('twiggy_token', token);
  state.user = user;
  showApp();
}

async function logout() {
  try { if (state.token) await fetch('/api/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${state.token}` } }); } catch {}
  state.token = null; state.user = null;
  localStorage.removeItem('twiggy_token');
  state.eventsAbort?.abort();
  $('#app').hidden = true; $('#auth').hidden = false;
}
$('#btn-logout').addEventListener('click', logout);

// ------------------------------------------------------------------ app
function renderProfilePill() {
  const u = state.user;
  $('#profile-pill').innerHTML = [
    `<span class="tag">📍 ${esc(u.city)}</span>`,
    `<span class="tag diet">${esc(DIET_TEXT[u.diet] || u.diet)}</span>`,
    ...u.allergens.map((a) => `<span class="tag allergy">no ${esc(a.replace('_', ' '))}</span>`),
    `<span class="tag">budget ${rupee(u.budget)}</span>`,
  ].join('');
}

async function showApp() {
  $('#auth').hidden = true; $('#app').hidden = false;
  if (!state.user) state.user = await api('/api/me');
  renderProfilePill();
  $('#messages').innerHTML = '';
  const g = await api('/api/chat/greeting');
  addGenieMessage().setText(g.text);
  setChips(g.suggestions);
  refreshCart();
  loadOrders();
  listenForEvents();
  $('#input').focus();
}

function setChips(list, yes = false) {
  const box = $('#chips');
  box.innerHTML = '';
  if (yes) list = ['Yes, place it', 'Make it two', 'Something less spicy', 'Cancel'];
  for (const s of list) {
    const b = document.createElement('button');
    b.className = 'chip' + (yes && s.startsWith('Yes') ? ' yes' : '');
    b.textContent = s;
    b.addEventListener('click', () => send(s === 'Yes, place it' ? 'yes' : s === 'Cancel' ? 'no' : s));
    box.appendChild(b);
  }
}

function scrollDown() { const m = $('#messages'); m.scrollTop = m.scrollHeight; }

function addUserMessage(text) {
  const d = document.createElement('div');
  d.className = 'msg user';
  d.textContent = text;
  $('#messages').appendChild(d);
  scrollDown();
}

function addGenieMessage() {
  const wrap = document.createElement('div');
  wrap.className = 'msg genie';
  const trace = document.createElement('div');
  trace.className = 'trace';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  const meta = document.createElement('div');
  meta.className = 'meta';
  wrap.append(trace, bubble, meta);
  $('#messages').appendChild(wrap);
  let text = '';
  const tools = new Map();
  return {
    append(delta) { text += delta; bubble.innerHTML = md(text); bubble.classList.add('typing'); scrollDown(); },
    setText(t) { text = t; bubble.innerHTML = md(t); scrollDown(); },
    done(metrics) {
      bubble.classList.remove('typing');
      if (metrics) meta.textContent = `${metrics.tool_calls} tool call${metrics.tool_calls === 1 ? '' : 's'} · ${(metrics.latency_ms / 1000).toFixed(1)}s · ${metrics.planner}`;
      return text;
    },
    toolCall(e) {
      const d = document.createElement('details');
      d.className = 'tool pending';
      d.innerHTML = `<summary><span>⚙︎</span><span class="name">${esc(e.name)}</span><span class="args"></span><span class="state">running…</span></summary><pre></pre>`;
      const args = Object.entries(e.args || {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
      d.querySelector('.args').textContent = args.length > 60 ? args.slice(0, 60) + '…' : args;
      d.querySelector('pre').textContent = JSON.stringify(e.args, null, 2);
      trace.appendChild(d);
      tools.set(e.id, d);
      scrollDown();
    },
    toolResult(e) {
      const d = tools.get(e.id);
      if (!d) return;
      d.className = `tool ${e.ok ? 'ok' : 'err'}`;
      d.querySelector('.state').textContent = e.ok ? '✓ ' + e.summary : '✗ ' + e.summary;
      d.querySelector('pre').textContent += `\n→ ${e.summary}`;
    },
  };
}

// ------------------------------------------------------------------ chat streaming
async function send(text) {
  text = text.trim();
  if (!text || state.busy) return;
  state.busy = true;
  $('#btn-send').disabled = true;
  $('#input').value = '';
  setChips([]);
  addUserMessage(text);
  const g = addGenieMessage();
  let metrics = null;
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ message: text, session_id: state.sessionId }),
    });
    if (!res.ok) throw new Error(`Chat failed (${res.status})`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        const e = JSON.parse(line.slice(6));
        switch (e.type) {
          case 'text': g.append(e.delta); break;
          case 'tool_call': g.toolCall(e); break;
          case 'tool_result': g.toolResult(e); break;
          case 'cart': renderCart(e.cart); break;
          case 'preview': state.awaiting = true; break;
          case 'order': upsertOrder(e.order); state.awaiting = false; break;
          case 'error': g.append(`\n\n⚠️ ${e.message}`); break;
          case 'done': metrics = e.metrics; break;
        }
      }
    }
  } catch (err) {
    g.append(`\n\n⚠️ ${err.message}`);
  }
  const finalText = g.done(metrics);
  state.awaiting = !!metrics?.awaiting_confirmation;
  updateCartBadge();
  setChips(state.awaiting ? [] : ['Track my order', 'Show my cart'], state.awaiting);
  if (state.speak && finalText) speak(finalText);
  state.busy = false;
  $('#btn-send').disabled = false;
  $('#input').focus();
}

$('#composer').addEventListener('submit', (e) => { e.preventDefault(); send($('#input').value); });
$('#btn-new-chat').addEventListener('click', async () => {
  await api('/api/chat/reset', { method: 'POST', body: JSON.stringify({ session_id: state.sessionId }) });
  state.sessionId = newSessionId();
  localStorage.setItem('twiggy_session', state.sessionId);
  state.awaiting = false;
  $('#messages').innerHTML = '';
  const g = await api('/api/chat/greeting');
  addGenieMessage().setText(g.text);
  setChips(g.suggestions);
  updateCartBadge();
});

// ------------------------------------------------------------------ cart
async function refreshCart() { try { renderCart(await api('/api/cart')); } catch {} }

function updateCartBadge() {
  const b = $('#cart-status');
  b.className = 'badge' + (state.awaiting ? ' await' : '');
  b.textContent = state.awaiting ? 'Awaiting your “yes”' : '';
}

function renderCart(cart) {
  const body = $('#cart-body');
  if (!cart || !cart.items?.length) {
    body.innerHTML = '<p class="muted">Empty. Ask Genie for something tasty.</p>';
    state.awaiting = false; updateCartBadge();
    return;
  }
  body.innerHTML = `
    <div class="cart-rest">${esc(cart.restaurant.name)}</div>
    ${cart.items.map((i) => `
      <div class="line">
        <div><span class="veg-dot ${esc(i.veg_type || 'veg')}"></span>${esc(i.name)}</div>
        <div class="qty">
          <button data-dish="${esc(i.dish_id)}" data-q="${i.quantity - 1}" aria-label="Decrease">−</button>
          <span>${i.quantity}</span>
          <button data-dish="${esc(i.dish_id)}" data-q="${i.quantity + 1}" aria-label="Increase">+</button>
        </div>
        <div class="sub">${rupee(i.unit_price)} · spice ${i.spice_level ?? '?'}/5${i.allergens?.length ? ' · ' + esc(i.allergens.join(', ')) : ''} · ${rupee(i.line_total)}</div>
      </div>`).join('')}
    <div class="totals"><span>Total</span><span>${rupee(cart.total)}</span></div>
    <p class="muted">About ${cart.eta_minutes} min to your door</p>
    ${(cart.warnings || []).map((w) => `<div class="warn">${esc(w)}</div>`).join('')}
    <div class="cart-actions">
      <button class="btn" id="btn-clear">Clear</button>
      <button class="btn primary" id="btn-checkout">Review &amp; order</button>
    </div>`;
  body.querySelectorAll('.qty button').forEach((b) => b.addEventListener('click', async () => {
    try {
      renderCart(await api(`/api/cart/items/${b.dataset.dish}`, { method: 'PATCH', body: JSON.stringify({ quantity: Number(b.dataset.q) }) }));
      state.awaiting = false; updateCartBadge();
      setChips(['Review my cart']);
    } catch (e) { alert(e.message); }
  }));
  $('#btn-clear').addEventListener('click', async () => { renderCart(await api('/api/cart', { method: 'DELETE' })); });
  // Checkout goes through Genie so the same preview + "yes" rule applies.
  $('#btn-checkout').addEventListener('click', () => send('Review my cart and place the order'));
}

// ------------------------------------------------------------------ orders + live events
async function loadOrders() {
  try {
    const list = await api('/api/orders');
    state.orders.clear();
    list.slice(0, 5).reverse().forEach((o) => state.orders.set(o.order_id, o));
    renderOrders();
  } catch {}
}

function upsertOrder(o) {
  const prev = state.orders.get(o.order_id);
  state.orders.set(o.order_id, o);
  renderOrders();
  return prev;
}

function renderOrders() {
  const body = $('#orders-body');
  const list = [...state.orders.values()].sort((a, b) => b.placed_at.localeCompare(a.placed_at)).slice(0, 5);
  if (!list.length) { body.innerHTML = '<p class="muted">No orders yet.</p>'; return; }
  body.innerHTML = list.map((o) => {
    const idx = STEPS.indexOf(o.status);
    const eta = new Date(o.estimated_delivery_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    return `<div class="order ${o.status === 'CANCELLED' ? 'cancelled' : ''}">
      <div class="order-head"><span>${esc(o.restaurant.name)}</span><span>${rupee(o.total)}</span></div>
      <div class="steps">${STEPS.map((_, i) => `<div class="step ${i <= idx ? 'done' : ''}"></div>`).join('')}</div>
      <div class="status"><strong>${STATUS_TEXT[o.status]}</strong>${o.status !== 'DELIVERED' && o.status !== 'CANCELLED' ? ` · arriving ~${eta}` : ''}</div>
      ${o.can_cancel ? `<button class="btn small" data-cancel="${esc(o.order_id)}">Cancel</button>` : ''}
    </div>`;
  }).join('');
  body.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', async () => {
    try { upsertOrder(await api(`/api/orders/${b.dataset.cancel}/cancel`, { method: 'POST' })); } catch (e) { alert(e.message); }
  }));
}

/** G3: order updates pushed over SSE (read with fetch so the token stays in a header). */
async function listenForEvents() {
  state.eventsAbort?.abort();
  const ctrl = new AbortController();
  state.eventsAbort = ctrl;
  try {
    const res = await fetch('/api/events', { headers: { authorization: `Bearer ${state.token}` }, signal: ctrl.signal });
    $('#live-dot').classList.add('on');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (!data) continue;
        const o = JSON.parse(data.slice(6));
        const prev = upsertOrder(o);
        if (prev && prev.status !== o.status) {
          const d = document.createElement('div');
          d.className = 'msg system';
          d.textContent = `🛵 ${o.restaurant.name}: ${STATUS_TEXT[o.status]}`;
          $('#messages').appendChild(d);
          scrollDown();
          if (state.speak) speak(`Your order is ${STATUS_TEXT[o.status]}`);
        }
      }
    }
  } catch { /* aborted or network */ }
  $('#live-dot').classList.remove('on');
  if (!ctrl.signal.aborted && state.token) setTimeout(listenForEvents, 3000);
}

// ------------------------------------------------------------------ profile
$('#btn-profile').addEventListener('click', () => {
  const f = $('#profile-form');
  const u = state.user;
  f.name.value = u.name; f.city.value = u.city; f.address.value = u.address; f.diet.value = u.diet; f.budget.value = u.budget;
  fillAllergenBoxes(f.querySelector('.allergens'), u.allergens);
  $('#mcp-url').textContent = `${location.origin}/mcp`;
  $('#mcp-token-out').hidden = true;
  $('#profile-error').textContent = '';
  $('#profile-dialog').showModal();
});
$('#btn-save-profile').addEventListener('click', async (e) => {
  e.preventDefault();
  try {
    state.user = await api('/api/me', { method: 'PUT', body: JSON.stringify(formProfile($('#profile-form'))) });
    renderProfilePill();
    $('#profile-dialog').close();
    refreshCart();
  } catch (err) { $('#profile-error').textContent = err.message; }
});
$('#btn-mcp-token').addEventListener('click', async () => {
  const r = await api('/api/me/mcp-token', { method: 'POST' });
  const out = $('#mcp-token-out');
  out.hidden = false;
  out.textContent = JSON.stringify({ mcpServers: { twiggy: { type: 'http', url: `${location.origin}/mcp`, headers: { Authorization: `Bearer ${r.token}` } } } }, null, 2);
});

// ------------------------------------------------------------------ voice (bonus)
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!SR) $('#btn-mic').hidden = true;
$('#btn-mic').addEventListener('click', () => {
  const rec = new SR();
  rec.lang = 'en-IN';
  rec.interimResults = true;
  const btn = $('#btn-mic');
  btn.classList.add('listening');
  rec.onresult = (e) => {
    const t = [...e.results].map((r) => r[0].transcript).join('');
    $('#input').value = t;
    if (e.results[e.results.length - 1].isFinal) send(t);
  };
  rec.onend = () => btn.classList.remove('listening');
  rec.onerror = () => btn.classList.remove('listening');
  rec.start();
});
if (!('speechSynthesis' in window)) $('#btn-voice-out').hidden = true;
$('#btn-voice-out').addEventListener('click', (e) => {
  state.speak = !state.speak;
  e.currentTarget.setAttribute('aria-pressed', String(state.speak));
  e.currentTarget.textContent = state.speak ? '🔊' : '🔈';
  if (!state.speak) speechSynthesis.cancel();
});
function speak(text) {
  const clean = text.replace(/\*\*/g, '').replace(/[🛒⚠️✅🛵•]/gu, '').replace(/₹/g, 'rupees ').slice(0, 400);
  const u = new SpeechSynthesisUtterance(clean);
  u.lang = 'en-IN';
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

// ------------------------------------------------------------------ boot
fillAllergenBoxes($('#signup-form .allergens'));
if (state.token) showApp().catch(() => logout()); else $('#auth').hidden = false;
