// The signed-out page: one-click demo personas, "try to trick it" buttons that send a real trap
// to Genie, and the MCP door that hands out a test token with ready-to-paste client config.

import { $, $$, DIET_ICON, choose, copyText, esc, icon } from './lib.js';

const TOKEN_PROFILE = { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500, name: 'MCP tester' };

/** Setup for each MCP client, built from this server's address and a real token. */
export function clientConfig(client, endpoint, token) {
  switch (client) {
    case 'desktop':
      // Claude Desktop's config file starts local servers; mcp-remote bridges one to this remote server.
      // The header value goes through env because some platforms split arguments at the space.
      return JSON.stringify({
        mcpServers: {
          twiggy: {
            command: 'npx',
            args: ['-y', 'mcp-remote', endpoint, '--header', 'Authorization:${TWIGGY_AUTH}'],
            env: { TWIGGY_AUTH: `Bearer ${token}` },
          },
        },
      }, null, 2);
    case 'code':
      return `claude mcp add --transport http twiggy ${endpoint} --header "Authorization: Bearer ${token}"`;
    case 'cursor':
      return JSON.stringify({ mcpServers: { twiggy: { url: endpoint, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
    default:
      return `npx @modelcontextprotocol/inspector --transport http --server-url ${endpoint} --header "Authorization: Bearer ${token}"`;
  }
}

const CLIENT_NOTE = {
  desktop: 'Paste into claude_desktop_config.json and restart Claude Desktop.',
  code: 'Run it in a terminal. Twiggy then shows up under /mcp in Claude Code.',
  cursor: 'Paste into ~/.cursor/mcp.json, or .cursor/mcp.json in a project.',
  inspector: 'Run it in a terminal. The Inspector opens with Twiggy filled in: switch it on, then open Tools.',
};
const CLIENT_TIP = { desktop: 'Your computer needs Node.js for it. If Claude ever says the server disconnected, try a new token first.' };

/** Where the setup goes and, once there is a token to paste, what can go wrong with it. */
export const setupNote = (client, hasToken = true) => [CLIENT_NOTE[client], hasToken && CLIENT_TIP[client]].filter(Boolean).join(' ');

export function initLanding({ api, onAuthed }) {
  const endpoint = `${location.origin}/mcp`;
  $('#judge-endpoint').textContent = endpoint;
  $('#judge-curl').textContent = `curl -X POST ${location.origin}/api/eval/token -H "content-type: application/json" -d '${JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 })}'`;

  // ---------------------------------------------------------- demo personas
  const list = $('#persona-list');
  let loaded = false;
  let signingIn = false;

  async function loadPersonas() {
    if (loaded) return;
    list.innerHTML = '<div class="persona-skeleton"></div>'.repeat(4);
    try {
      const d = await (await fetch('/api/demo/personas')).json();
      if (!d.enabled || !d.personas?.length) {
        list.innerHTML = '<p class="door-error">Demo accounts are turned off on this server. Sign up below, or get a test token.</p>';
        return;
      }
      list.innerHTML = d.personas.map((p) => `
        <button class="persona" type="button" data-persona="${esc(p.id)}">
          <span class="diet-badge" aria-hidden="true">${DIET_ICON[p.diet] || ''}</span>
          <span class="persona-text"><strong>${esc(p.label)}</strong><small>${esc(p.detail)}</small></span>
          <span class="go"><span>Start</span>${icon('arrow', 'sm')}</span>
        </button>`).join('');
      loaded = true;
    } catch {
      list.innerHTML = '<p class="door-error">Couldn\'t reach the server. If it was idle it needs up to a minute to wake up. <button class="link" type="button" data-retry>Try again</button></p>';
    }
  }

  /** Sign in as a persona; `say` is sent to Genie straight away (the trap buttons use it). */
  async function signIn(id, say, trigger) {
    if (signingIn) return;
    signingIn = true;
    const button = trigger || $(`[data-persona="${CSS.escape(id)}"]`, list);
    const label = trigger || $('.go', button);
    const before = label.innerHTML;
    $$('.start-error').forEach((x) => x.remove());
    label.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>Signing in</span>';
    button.classList.add('chosen');
    if (!trigger) list.classList.add('signing');
    try {
      onAuthed(await api('/api/demo', { method: 'POST', body: JSON.stringify({ persona: id }) }), say);
    } catch (e) {
      const p = document.createElement('p');
      p.className = 'start-error';
      p.setAttribute('role', 'alert');
      p.textContent = `Couldn't start the demo: ${e.message}`;
      (trigger ? $('.trap-copy', trigger.closest('li')) : list).append(p);
    } finally {
      signingIn = false;
      label.innerHTML = before;
      button.classList.remove('chosen');
      list.classList.remove('signing');
    }
  }

  list.addEventListener('click', (e) => {
    if (e.target.closest('[data-retry]')) { loadPersonas(); return; }
    const b = e.target.closest('[data-persona]');
    if (b) signIn(b.dataset.persona);
  });
  $$('.traps [data-persona]').forEach((b) => b.addEventListener('click', () => signIn(b.dataset.persona, b.dataset.try, b)));

  // ---------------------------------------------------------- MCP door
  const clients = $$('#client-picker button');
  let client = 'desktop';
  let token = null;
  const showConfig = () => {
    $('#client-config').textContent = clientConfig(client, endpoint, token || 'YOUR_TOKEN');
    $('#token-note').textContent = token
      ? `${setupNote(client)} The token belongs to a new test user: vegetarian in Bengaluru, no peanut, ₹500 budget.`
      : `${setupNote(client, false)} Get a test token and it is filled in for you.`;
  };
  clients.forEach((b) => b.addEventListener('click', () => { client = b.dataset.client; choose(clients, b); showConfig(); }));
  showConfig();

  $('#btn-get-token').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    const before = b.innerHTML;
    b.disabled = true;
    b.innerHTML = '<span class="spinner" aria-hidden="true"></span> Creating a test user';
    $('#token-error').textContent = '';
    try {
      token = (await api('/api/eval/token', { method: 'POST', body: JSON.stringify(TOKEN_PROFILE) })).token;
      $('#token-value').textContent = token;
      showConfig();
      $('#token-row').hidden = false;
      b.innerHTML = `${icon('refresh')} New token`;
    } catch (err) {
      b.innerHTML = before;
      $('#token-error').textContent = `Couldn't create a token: ${err.message}`;
    }
    b.disabled = false;
  });

  // The browser saves the file; how to install it unfolds underneath.
  $('#get-extension').addEventListener('click', () => { $('#extension-steps').hidden = false; });

  $$('[data-copy]').forEach((b) => b.addEventListener('click', () => copyText($(b.dataset.copy).textContent, b)));
  $$('a[href="#account"]').forEach((a) => a.addEventListener('click', () => {
    setTimeout(() => $('#login-form input[name="email"]').focus({ preventScroll: true }), 400);
  }));

  return { show: loadPersonas };
}
