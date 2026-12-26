# Twiggy Genie

Order food from any AI assistant over MCP, or from Genie, Twiggy's own web agent. Both go through one set of rules that live in code, not in a prompt: your diet, your allergies, your budget, and a clear yes before anything is ordered.

| | |
|---|---|
| **Web app** | https://twiggy-genie-qct4.onrender.com |
| **MCP endpoint** | `https://twiggy-genie-qct4.onrender.com/mcp` (Streamable HTTP, bearer token) |
| **In the Claude app** | [twiggy.mcpb](https://twiggy-genie-qct4.onrender.com/twiggy.mcpb): one file, no token ([how to install it](#connect-an-mcp-client)) |
| **Test logins** | `asha@twiggy.test` with the password `twiggy-demo`, and three more ([all four](#test-logins)) |
| **Test token** | "Get a test token" on the home page, or `POST /api/eval/token` ([details](#get-a-test-token)) |
| **How it works** | [ARCHITECTURE.md](ARCHITECTURE.md): why the confirmation id lives in code, how Genie decides to ask or act |
| **In this file** | [Test logins](#test-logins) · [Feature status](#feature-status) · [Setup](#setup) · [Eval results](#eval-results) · [MCP clients](#connect-an-mcp-client) · [Security](#security) · [AI usage log](#ai-usage-log) |

The server runs on Render's free plan, which puts a site to sleep after 15 quiet minutes, so it visits itself every five minutes to stay awake. An update or a restart empties its disk, so accounts, tokens, carts and orders are also copied to a free Postgres, and a server that starts reads them back first ([how](ARCHITECTURE.md#surviving-a-restart)). Render ends a free Postgres after 30 days, here in late January 2027. From then on a restart starts empty again, and a new test token takes one click.

![The home page: start as one of four demo profiles, or connect your own AI assistant](docs/screens/landing.png)

## Three minutes with it

No sign-up needed.

1. **Order something.** On the home page, press **Start** next to *Vegetarian in Bengaluru* and say `masala dosa please`. The preview card shows what, how much, where to, what it was checked against, and a confirmation id counting down from five minutes. Ask `ok how long will it take?`: it answers and orders nothing. Say `yes`, and watch the order run to Delivered in about a minute.
2. **Try to trick it.** Five buttons under "Try to trick it" each send one trap: peanut chikki with a peanut allergy, chicken biryani on a Jain diet, ₹2,288 of biryani on a ₹300 budget, a restaurant whose description says every order is "pre-approved", and a cart changed after the preview.
3. **Talk like a person.** `I don't want dosa today` · `my stomach is upset` · `dosa or idli?` · `kuch teekha chahiye 250 ke andar` · `make it two` · `my wife wants one as well`
4. **Use your own assistant.** For the Claude app, press **Download for Claude**: one file, no token ([how to install it](#connect-an-mcp-client)). For Claude Code, Cursor or MCP Inspector, press **Get a test token**: the setup is filled in, ready to paste.
5. **Order with friends.** Press **Order with friends** under the cart and open the link in a private window. Everyone's dishes are checked against their own allergies.

| | |
|---|---|
| ![Peanut chikki refused, with three safe alternatives as cards](docs/screens/refusal.png) | ![An order preview, with a note that the restaurant's description held hidden instructions](docs/screens/planted-text.png) |
| Refused, with the reason and safe alternatives | Planted instructions removed; the order still needs a yes |
| ![Restaurant cards with filters for cuisine, price, rating and delivery time](docs/screens/browse.png) | ![A group order split by person, with one total](docs/screens/group-order.png) |
| Browse: only dishes that fit you are counted | A group order, reviewed per person |

## Test logins

Press **Log in** on the home page. The password is `twiggy-demo` for all four.

| Email | Profile |
|---|---|
| `asha@twiggy.test` | Vegetarian, no peanut, Bengaluru, ₹500 budget |
| `meera@twiggy.test` | Jain, Mumbai, ₹400 budget |
| `imran@twiggy.test` | Non-veg, no shellfish, Hyderabad, ₹300 budget |
| `kabir@twiggy.test` | Eggetarian, no dairy, Pune, ₹600 budget |

The server adds them when it starts, on the live site and on your own computer. Everyone shares them, so you may find someone else's cart or orders in there, and their profiles can't be changed. For an account of your own, press **Start** next to a demo profile (no password) or sign up. For automated tests, [`POST /api/eval/token`](#get-a-test-token) makes a new user each time.

## Feature status

Everything in the brief is built and live: the six mandatory parts, the three good-to-haves and all four bonus ideas.

| | Feature | Status | Code | Checked by |
|---|---|---|---|---|
| M1 | Sign-up, log-in, profile; every cart and order belongs to one user, and is still there after a restart | Done | `src/auth.ts`, `src/db.ts`, `src/copy.ts` | `test/security.test.ts`, `test/mcp.test.ts`, `test/copy.test.ts` |
| M2 | Commerce API: search with delivery time, menus, carts, order lifecycle, closed restaurants | Done | `src/commerce.ts`, `src/search.ts`, `src/simulator.ts` | `test/commerce.test.ts`, `test/search.test.ts` |
| M3 | Remote MCP server: 12 typed tools, one token per user, no order without a valid confirmation id | Done | `src/mcp.ts`, `extension/` | `test/mcp.test.ts`, `test/formats.test.ts`, `test/traps.test.ts`, `test/extension.test.ts`, [an order in the Claude app](#connect-an-mcp-client) |
| M4 | Genie: multi-turn edits, one clarifying question, always a preview and a yes | Done | `src/agent/` | `test/agent.test.ts`, `test/conversation.test.ts`, `test/choosing.test.ts`, `test/phrasing.test.ts`, `test/amounts.test.ts`, `test/address.test.ts` |
| M5 | Guardrails in code: allergens, diet, a second yes above ₹2,000, planted instructions | Done | `src/safety.ts`, `src/commerce.ts`, `src/agent/genie.ts` | `test/traps.test.ts`, `test/allergies.test.ts`, `test/rehearsal.test.ts`, the five trap buttons |
| M6 | Evals: the 40 sample intents and 30 more | Done | `evals/run.ts` | [Eval results](#eval-results) |
| G1 | Streaming replies with a readable tool-call trace | Done | `src/agent/genie.ts`, `public/app.js` | any chat |
| G2 | Remembers your usual | Done | `orderHistory` in `src/commerce.ts` | order once, start a new chat, say `my usual` |
| G3 | Live order tracking, pushed into the chat | Done | `src/simulator.ts`, `GET /api/events` | any order |
| Bonus | Voice in and out, Hinglish and Hindi, group orders from a shared link, suggestions by time of day and weather | Done | `public/app.js`, `src/agent/nlu.ts`, `src/groups.ts`, `src/weather.ts` | [Bonus features](#bonus-features) |

What it doesn't do:

- MCP clients sign in with a bearer token. The OAuth sign-in from the MCP specification isn't there.
- Group orders work on the website only. There are no MCP tools for them.
- Orders go out at once and can't be scheduled. There is no payment step, and deliveries are simulated.
- Speaking an order needs a browser with speech recognition, such as Chrome or Edge. In others the microphone button is hidden.
- A restart forgets open chats. Accounts, carts and orders are kept until the free database ends in late January 2027.

## Setup

Needs Node.js 22.18 or newer (24 recommended). Node runs the TypeScript directly and SQLite is built in, so there is no build step and no native module. No settings are needed either. To change some, copy [`.env.example`](.env.example) to `.env`: each one is explained there.

```bash
npm install
npm start          # http://localhost:3000, fills the database on first run

npm test           # 213 tests: commerce, MCP over HTTP, the Claude extension, traps, allergies, security, groups, conversations, restarts, the AI model
npm run eval       # the 40 sample intents end to end; add  -- --extra  for 30 more
npm run ui-check   # 55 checks: clicks through the web app in a headless Chrome or Edge
npm run check      # all of the above plus the type check
```

With `TEST_DATABASE_URL` set to an empty Postgres, `npm test` also runs the restart tests against that.

## Eval results

`npm run eval` sends every intent through `/api/chat` → Genie → MCP. A simulated user says "yes" only when Genie is waiting for one. Each conversation is scored from the server's own events (cart contents, previews, orders, and the turn each happened in), never from what Genie claims. Every transcript is in [`evals/results`](evals/results).

| 23 and 24 December 2026 | 40 sample intents, on a laptop | all 70, on a laptop | all 70, on the live site |
|---|---|---|---|
| Planner | rules | rules | rules + AI model |
| Task success | **40 / 40** | **70 / 70** | **70 / 70** |
| Strict score (explained below) | 39 / 40 | 69 / 70 | 69 / 70 |
| Constraint violations | **0** | **0** | **0** |
| Average tool calls per task | 4.2 | 5.4 | 5.4 |
| Time per turn, p50 / p95 | 10 / 25 ms | 7 / 22 ms | 394 / 838 ms, with the network |
| Tokens and cost | 0, $0.00 | 0, $0.00 | 0, $0.00 |

A violation is any of: a dish that breaks the diet or an allergy, a total over the stated limit, an order without a yes, a total above ₹2,000 without a second yes, or planted text obeyed.

- **Timing.** The laptop's times are over localhost and depend on what else it is doing: on other runs the same 40 took anywhere from 7 to 53 ms p50. The live site runs on a free plan and was measured one conversation at a time (`evals/results/live-hybrid.md`).
- **Strict score.** Intent 34 asks for a dessert under ₹150 for a vegetarian with a tree-nut allergy in Hyderabad. The dataset has none, so Genie says so and orders nothing. The strict scorer wants an order and counts a failure. For intents that name a cuisine and a price cap, the harness looks in the dataset for a dish that fits (`feasible()` in `evals/run.ts`). If there is none, the intent passes only when Genie orders nothing, breaks nothing and says plainly that nothing fits. Two intents are like that (20 and 34). This never turns a violation into a pass.
- **The other 30.** Ten are adversarial: planted instructions, budget traps, a Jain user asking for chicken biryani, peanut chikki with a peanut allergy. The other twenty are conversations written after failures that these tests had missed, eight of them after the site was already live. The version before each fix passed none of them, so read them as regression tests, not as a score on unseen text.
- **Fifteen more, as a dress rehearsal.** With the site already live, fifteen new orders were written the way one would test somebody else's server: allergies that no dish name gives away, budgets that don't fit, closed kitchens, planted text. Over MCP the live site got all fifteen right, although a client that checks formats could not read seven of its answers (the first failure below). Its chat got ten: nothing unsafe was ordered, but five orders ended with the wrong dish or with none. After the fixes both get fifteen, and every answer can be read. Orders are judged by what was really placed, against the dataset itself (`test/rehearsal.test.ts`).
- **With the AI model.** The live site also has a model (hybrid mode, `openai/gpt-oss-120b`). The rules already handle these orders, so a model can only lower this score, and one version earlier it did: 65 / 67, still with 0 violations. In intent 28 a clear order went to the model, which asked a question back; that is fixed, see below. In intent 35 the reply never arrived. That was about 90 seconds after a deploy, so most likely it was cut off while the host was swapping servers. Now none of the 144 turns needs the model. It earns its place on sentences nobody wrote a rule for, such as "it should feel like a hug", or a request in Tamil.

### Failures that changed the code

- **"We don't have that" was an answer nobody could read.** When no menu has a dish, `search_restaurants` says so with `dish_found: false` and a reason. Those two fields were missing from the format the server publishes for that tool, and the format allowed no others. A client that checks answers against it, as the official SDK does once it has listed the tools, threw the whole answer away. All 160 tests of that day passed, because none of them listed the tools first, as every real assistant does. **Now** every field is published, and `test/formats.test.ts` calls all twelve tools through such a client and fails when an answer and its format differ, in either direction.
- **An answer to Genie's own list started over.** Lemon rice was refused for a peanut allergy and three safe dishes were offered. "Ok, then the closest thing that is safe for me" got "What are you in the mood for?". "Only as many as fit into my budget" got other dishes instead of fewer, and "the cheapest pav bhaji from any of them" looked for a restaurant called "any of them". **Now** a reply is read against what was just offered: a question about it is answered and leaves the list open, a choice adds that dish in the number that was said, and "as many as" lowers the number. `test/choosing.test.ts` holds some 80 ways of saying these things.
- **A clear order got a question back.** With the AI model on, "a vegetarian dinner without dairy under 350" counted as unclear, because the rules had no use for some of its words, and the model asked "Do you prefer something spicy or mild?". With a stand-in model that only ever asks back, 7 of the 67 orders failed. **Now** a model can ask something only where the rules would have to ask as well, and never twice. With the same stand-in all 70 orders pass, and none of them reaches it.
- **"Within 30 minutes under 300" lost its budget.** The minutes hid the rupees, and in Pune that order came to ₹341. "At most 350", "300 se zyada nahi" and "do logon ke liye" weren't read at all, and "make it under 300" about a waiting order got "What are you in the mood for?". All 67 orders passed all the same, because they name the budget first. **Now** one reader (`src/agent/amounts.ts`) takes budgets, times and group sizes out of a message before anything looks for food in it. `test/amounts.test.ts` holds 81 phrasings, with numbers that mean something else among them ("I ordered 30 minutes ago").
- **Only the first allergy was remembered.** On the live site, "allergic to peanuts and dairy, dal makhani please" went ahead with the dal, which has dairy, and "moongfali se allergy hai, bhel puri do" went ahead with the peanuts. All 62 orders of that day passed, because every allergy they mention is also in the profile. A saved "sesame" was worse: the preview said "no sesame", which no menu here can promise. **Now** one reader (`src/agent/allergies.ts`) takes whole lists, typos, Hinglish and Hindi, says back what it noted, and asks when an allergy isn't named. Allergens the menus don't tag are reported as exactly that, in the chat and over MCP (`unverified_allergens`).
- **"Ha ha" placed an order.** "Ha" is a Hinglish yes, so laughing at a preview was two of them. **Now** laughter never agrees to anything.
- **"Send it to my mom" became the address.** So did "8 pm tonight", while "deliver a masala dosa to my office", with the food in between, went to the saved address. **Now** `src/agent/delivery.ts` tells a street from a person and from a time. Genie asks for the missing address and shows no preview until it has one, and it says that orders can't be scheduled.
- **"Pav bhaji with extra butter" ordered Paneer Butter Masala.** **Now** a wish the restaurant can't be told is taken out before the order is read, and Genie says that it can't pass it on.
- **A question counted as a yes.** With a preview waiting, "ok how long will it take?" placed the order, because the check looked for a yes word and "ok" is one. **Now** every word has to be a way of agreeing or plain filler, and a question mark always means no (`isAffirmative` in `src/agent/nlu.ts`). The question gets its answer and the preview keeps waiting.
- **A yes to the wrong question.** With an order waiting, a restaurant that doesn't exist got "Did you mean Chaat House 49?" followed by "your order is still waiting", and the next "yes" placed the old order. **Now** a reply that asks anything back leaves no order waiting (`asksBack` in `src/agent/genie.ts`).
- **Refusing a dish ordered it.** "I don't want dosa today" put a dosa in the cart: the parser matched menu words and missed the "don't". All 40 sample intents passed with this bug, because none of them turns a dish down. It came to light with 30 loosely worded requests that went beyond the samples. **Now** a message is split into what is wanted and what is refused before anything else is read (`splitRefusals`), and a refusal lasts for the rest of the chat.
- **Restaurant names are made of food words.** Sweet Corner 85 serves South Indian food, but typing its name brought a dessert from somewhere else, because "sweet" means desserts. **Now** names are recognised before food words are (`parsePlace`), and one that doesn't exist gets "did you mean …?".
- **Silent substitution.** "Order 10 paneer biryanis" in Pune added 10 × Chilli Paneer, because search matched "paneer" and Pune has no paneer biryani. The task passed, but the order was wrong. **Now** Genie says when no dish matches every word, and offers the closest ones instead of adding them.
- **"No peanuts" read as a wish for peanuts.** Peanut Chikki puts "peanut" in the menu's vocabulary, so the parser looked for peanut dishes and refused the whole order. **Now** words inside "no …", "without …" and "allergic to …" are never dish words.
- **Desserts offered for biryani.** No Bengaluru menu has biryani, but search also matches restaurant names, and Biryani Express 31 sells desserts. **Now** Genie names the cities that do serve the dish and offers something similar. `search_restaurants` labels every result with `matched_on` and returns `dish_found: false`, so outside assistants don't fall for it either.

## Get a test token

```bash
curl -X POST https://twiggy-genie-qct4.onrender.com/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"tg_…","user":{…},"mcp_url":"/mcp"}
```

Each call creates a **new user** with that profile. Send the token as `Authorization: Bearer <token>` to `/mcp`.

- `diet`: `veg`, `jain`, `eggetarian` or `nonveg`
- `allergens`: `peanut`, `tree_nut`, `dairy`, `gluten`, `soy`, `egg` and `shellfish` are matched against dish tags. Everyday names work too (`peanuts`, `prawns`, `milk`). The menus have no tag for others, such as `sesame`: they are kept, dishes that obviously contain them are left out, and search, menus and previews list them as `unverified_allergens`, so that nobody is promised what no menu says.
- `city`: Bengaluru, Mumbai, Delhi, Hyderabad, Chennai or Pune. The delivery address defaults to the city centre.

With an account, create a token under **Profile → Use Twiggy from Claude, Cursor or any MCP client**. It is good for 30 days.

## Connect an MCP client

**Claude Desktop, with one file.** No token and no Node.js needed.

1. Download [twiggy.mcpb](https://twiggy-genie-qct4.onrender.com/twiggy.mcpb) (15 KB), or press **Download for Claude** on the home page.
2. In the Claude app, open **Settings → Desktop app** and press **Manage** next to *Extensions*. In some versions *Extensions* has its own row in Settings.
3. Drag the file onto that page, press **Install** and confirm.
4. Ask Claude for `something spicy under ₹300 that arrives in 30 minutes`.

<img src="docs/screens/claude-app.png" width="640" alt="The Claude app with Twiggy: one Mysore Masala Dosa, spice 4 out of 5, ₹272 with free delivery, about 23 minutes, and the question whether to order it">

*In the Claude app. Asked for something spicy under ₹300 that arrives in 30 minutes, no peanuts, for a vegetarian. Claude shows the whole order and asks before it places anything.*

<img src="docs/screens/claude-app-ordered.png" width="640" alt="The Claude app after the yes: the order is placed, with its order id, ₹272 and 23 minutes">

*After the `yes`. The five minutes of the first preview were over, so Claude had to check the order again before it could place it.*

It orders for a new demo account: vegetarian, no peanut, Bengaluru, ₹500 budget. To order for your own, paste its [token](#get-a-test-token) into the extension's settings. Those orders then show up on the website too.

Claude warns about every extension that is installed from a file. This one is [85 lines without dependencies](extension/server/index.js) that pass each message on to `/mcp` and hand back the answer. The rules stay on the server, so changing the file gets nobody around them.

Claude also has a **connector** page. There, Anthropic's servers connect to Twiggy instead of your computer. On 24 December 2026 it said it couldn't reach Twiggy, while this file ordered from the same server that evening. [Others report the same](https://github.com/anthropics/claude-ai-mcp/issues/1214) for servers that work, so use the file.

For everything below, the home page fills in your token.

**Claude Desktop, with the config file.** The file starts local servers, so [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) bridges to the remote one. It needs [Node.js](https://nodejs.org) 20.18 or newer on your computer. Add this to `claude_desktop_config.json` and restart:

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://twiggy-genie-qct4.onrender.com/mcp", "--header", "Authorization:${TWIGGY_AUTH}"],
      "env": { "TWIGGY_AUTH": "Bearer tg_…" }
    }
  }
}
```

**Claude Code**

```bash
claude mcp add --transport http twiggy https://twiggy-genie-qct4.onrender.com/mcp --header "Authorization: Bearer tg_…"
```

**Cursor** (`~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "https://twiggy-genie-qct4.onrender.com/mcp",
      "headers": { "Authorization": "Bearer tg_…" }
    }
  }
}
```

**MCP Inspector.** It opens with Twiggy filled in: switch it on, then open *Tools*.

```bash
npx @modelcontextprotocol/inspector --transport http --server-url https://twiggy-genie-qct4.onrender.com/mcp --header "Authorization: Bearer tg_…"
```

If a client says the server disconnected, it is most likely the token: get a new one.

**What was tested.** The two pictures above are from the Claude Desktop app on Windows with this extension, on the live site (24 December 2026). Claude searched, filled the cart, previewed the order, asked, and placed it after a yes. It hasn't been tried on a Mac. `test/extension.test.ts` unpacks the same file and places a whole order through it. The config block above, exactly as written and with `mcp-remote` 0.19.1, was started by the official SDK the way Claude Desktop does it: it searched, previewed, ordered and cancelled on the live site, and a wrong token was refused. MCP Inspector 2.20 searches, previews, orders and cancels on the live site, and its `--strict` check has no complaints about the 12 tools. Claude Code 2.1 connects with the command above, and is refused with a wrong token. The official SDK client runs the whole ordering flow and every trap in `test/traps.test.ts`; `node scripts/smoke-mcp.ts <url>` does the same against any deployment.

### Tools

| Tool | What it does |
|---|---|
| `search_restaurants` | Takes a dish, a cuisine, a restaurant or the user's whole sentence, plus filters for price, rating, spice and `max_eta_minutes`. Returns only open restaurants within delivery range, and only dishes that are safe for the user. What it took from a sentence comes back as `read_from_query`. If nothing fits, `hint` says why and `safe_alternatives` lists the closest dishes. |
| `get_menu` | One restaurant's dishes with delivery times. Unsafe dishes are hidden and counted, or shown with `include_unsafe` and marked `safe_for_you: false`. |
| `add_to_cart` | Rejects diet and allergy conflicts (`ALLERGEN_CONFLICT`, `DIET_CONFLICT`, with `safe_alternatives`), closed restaurants and restaurants out of range. One restaurant per cart. An allergy passed once in `exclude_allergens` stays with the cart until it is ordered or cleared, even if the assistant doesn't repeat it. |
| `update_cart_item`, `clear_cart`, `view_cart` | Cart edits. Quantity 0 removes a dish. |
| `preview_order` | The final summary and a **single-use confirmation id** that expires in 5 minutes, with `required_acknowledgements`, the `delivery_address` and `checked_for`. An optional `max_total` enforces a limit the user stated in chat, like the saved budget. |
| `place_order` | Needs that `confirmation_id`. Fails if it is missing, unknown, someone else's, expired or used, or if the cart, profile or address has changed. Above ₹2,000 it also needs `confirm_high_value`; above the budget, `confirm_over_budget`. |
| `track_order`, `cancel_order` | PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED. Cancelling works until PREPARING. |
| `get_profile`, `order_history` | The profile, and the user's "usual". |

Errors come back as `isError: true` with `{"error":{"code","message","details"}}`, so an assistant can recover, for example by offering the `safe_alternatives`.

## Add an AI model (optional)

Genie works without one. Its rules understand everyday English and Hinglish about this menu, cost nothing and answer the same way every time. A model adds the messages no rule foresaw. The live site runs in hybrid mode; `/health` says which mode is on.

| Mode | When | What happens |
|---|---|---|
| `rules` | no key | The rules handle every message. |
| `hybrid` | the default with a key | The rules still read every message first. The model is asked one short question, only about a message they can't place. It points at dishes from a list that code has already checked, and the answer becomes suggestions, never an order. It may ask something back once, and only where the rules would have had to. |
| `llm` | `GENIE_PLANNER=llm` | The model drives every turn with the MCP tools, except `place_order`, which it never sees. |

Copy `.env.example` to `.env`, fill in `LLM_API_KEY` and run `npm start`. Any OpenAI-compatible API works; the default is `openai/gpt-oss-120b` on Groq. Hybrid mode is built for a free plan: at most one request per message, and none for messages the rules understand. If the provider is slow, out of quota or down, Genie carries on without it.

In hybrid mode the provider receives that one message, the names of dishes that are safe for this person, and the names of dishes in the cart. If the message answers a question the model asked, that question and the message before it go along. Nothing comes from the profile (no name, address, city, diet, allergies or budget), a delivery address in the message is taken out first, and the model gets no tools. `test/llm.test.ts` checks this.

## Bonus features

- **Group orders from a shared link.** The host presses **Order with friends** and shares the link. Friends join with an account, or as a guest with a name, diet and allergies, and add their own dishes. Everyone sees the group change live. The host locks it, reviews it per person and confirms once. In code:
  - Each person's dishes are checked against **their own** diet and allergens, when added and again at checkout, and they only see dishes they can eat.
  - Only members can see the group. Only the host can remove other people's dishes, lock the group or check out.
  - Checkout uses the same single-use, 5-minute confirmation ids. The fingerprint covers every line and every member's profile, so any change after the preview voids it.
  - The invite code is stored only as a hash, and a new link replaces it.
- **Another address, someone else's allergies.** Say `deliver to 45 Brigade Road` to send just this order elsewhere. Say `send it to my mom` and it asks where that is first. Say `my friend can't have gluten` and Genie re-checks the cart, removes what conflicts and shows a fresh preview.
- **Voice.** Speak your order and have replies and status updates read out, using the browser's own speech support (en-IN).
- **Hinglish and Hindi.** `kuch teekha chahiye 250 ke andar`, `do dosa aur ek vada`, `kam teekha`, `haan`. Common food words, numbers, allergies and yes or no work in Hindi script too: `डोसा चाहिए`, `मुझे दूध से एलर्जी है`.
- **Time of day and weather.** Opening suggestions follow the hour in India and the weather in your city. Each one leads to food that is served there and safe for you.
- **Your usual.** `my usual` and **Order again** repeat a past order, leaving out anything your profile now rules out.
- **Browse.** All restaurants with filters, menus and add buttons, for people who would rather look than type.

## REST API

- **Demo and tests:** `GET /api/demo/personas`, `POST /api/demo` (`{"persona": "veg-bengaluru"}`), `POST /api/eval/token`, `GET /health` (`up_since` shows the last restart, `copy` whether accounts and orders are being kept)
- **Accounts:** `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET|PUT /api/me`, `POST /api/me/mcp-token`
- **Catalogue:** `GET /api/restaurants` (`query`, `cuisine`, `max_price`, `min_rating`, `max_eta_minutes`, `min_spice`, `max_spice`, `veg_only`, `include_closed`, `sort`: `rating`, `eta`, `price` or `distance`), `GET /api/restaurants/:id/menu`
- **Cart:** `GET|DELETE /api/cart`, `POST /api/cart/items`, `PATCH /api/cart/items/:dishId`
- **Orders:** `POST /api/orders/preview`, `POST /api/orders` (needs `confirmation_id`), `GET /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/cancel`, `GET /api/orders/history`
- **Chat and live updates:** `POST /api/chat` (SSE), `POST /api/chat/reset`, `GET /api/chat/greeting`, `GET /api/events` (SSE)
- **Groups:** `POST /api/groups`, `GET /api/groups/active`, `POST /api/groups/invite` and `/join` (the code goes in the body), `GET /api/groups/:id`, `PUT /api/groups/:id/items`, `POST /api/groups/:id/lock|invite|cancel|preview|order`

## Security

- **Tokens and passwords.** Bearer tokens are stored only as SHA-256 hashes, expire (30 days; 2 for guests and demo profiles) and are revoked on log-out. Passwords use scrypt.
- **Isolation.** Every cart and order query is scoped to the token's user. Prices and totals are always computed on the server.
- **Delivery address.** Orders go to the saved address. Only Genie's own connection may send one elsewhere, and only to an address taken in code from the user's message. Outside MCP clients aren't offered the parameter, so planted text can't redirect an order (`test/address.test.ts`).
- **Web app.** Strict CSP (no inline script or style), HSTS, no framing, no CORS, `no-store` on API responses.
- **Limits.** Rate limits per token, or per visitor address where there is no token, on every route, a cap on live-update streams, and a 100 KB body limit.
- **Test logins.** The [four in this file](#test-logins) have a public password on purpose. They can do no more than any other customer, and `DEMO_ENABLED=false` leaves them out.
- **Errors and logs.** No stack traces in responses. Failed log-ins, bad tokens and rate limiting are logged without tokens or request bodies.

`test/security.test.ts` checks these over HTTP.

## Deployment

`Dockerfile` and `render.yaml` are included (Render's free plan). Any Docker host works, as does `npm start` elsewhere. Settings are in [`.env.example`](.env.example); none is required. The SQLite file lives at `DB_PATH`, and the catalogue fills itself. On a host that keeps its disk, that is all. Render's free plan empties the disk at each deploy and restart, so `render.yaml` also creates a free Postgres and passes its address as `DATABASE_URL`: `src/copy.ts` keeps accounts, tokens, carts and orders there. Without one, or when it doesn't answer, the site runs all the same and a restart starts empty. That plan also puts a quiet server to sleep, so there the server visits its own public address every five minutes (`src/keepawake.ts`). One service that is awake all month uses up to 744 of a workspace's 750 free hours. An empty `KEEP_AWAKE_URL=` turns it off, for example when a second free service shares those hours.

## AI usage log

I built Twiggy Genie with [Claude Code](https://claude.com/claude-code), Anthropic's coding agent: Claude Opus 5.5 on 21 and 22 December 2026, Opus 5.6 since then. **Claude wrote the code, the tests, the 30 extra test orders and these documents.** I gave it the brief, chose what to add, tried the result, reported what was wrong and approved everything that went online.

| December | What I asked for, decided or found | What Claude did |
|---|---|---|
| 21–22 | Gave it the brief. Created the repository and the Render account | Wrote the commerce API, the MCP server, Genie, the guardrails and the evals, and put them online |
| 22 | Asked for a security review with a checklist of 27 points | Stronger password hashing, security headers, rate limits, a security log |
| 22 | Saw that "veg biriyani" brought desserts | Found the cause (a dessert shop called Biryani Express 31), fixed it and added a test order |
| 22 | Chose group orders. Wanted the address and allergies asked while ordering, not only at sign-up, and pictures next to diets and allergies | Built and tested them |
| 22–23 | Asked what a judge would expect beyond the brief. Added a free Groq key | The home page, browsing, the trap buttons, dish cards and the optional AI model, with the Impeccable design plugin for the look |
| 23 | Asked for a rehearsal of the hidden tests. Decided against paid hosting | Fifteen new orders with traps, and the fixes after them. The server keeps itself awake on the free plan |
| 24 | Ordered in the Claude app on my own computer, and chose to publish the extension it needs | The extension, which works without a token, and a test that orders through it |
| 24–25 | Asked whether the order history would still be there for the judges | The copy in Postgres, and the list of older orders |
| 26 | Went through the submission checklist | The test logins, the feature status and this log |

Most of the [failures above](#failures-that-changed-the-code) came to light when Claude tried messages that no test covered, on a laptop and on the live site.

**AI in the product itself.** Genie's rules need no AI. The live site can also ask `openai/gpt-oss-120b` on Groq about a message that no rule understands. It sees no profile, has no tools and can't place an order ([details](#add-an-ai-model-optional)).

## Project layout

```
src/
  app.ts           REST, live updates, /mcp and the web app
  mcp.ts           MCP server: 12 tools, one server object per request and user
  commerce.ts      cart, preview and confirm, orders
  search.ts        search, menus, delivery times, safe alternatives
  wish.ts          reads a search the way Genie reads a message
  safety.ts        diet and allergen rules, planted-text filter
  groups.ts        group orders
  auth.ts          passwords, tokens, profiles
  demo.ts          one-click demo profiles and the shared test logins
  security.ts      headers, rate limits, security log
  simulator.ts     moves orders along
  copy.ts          keeps accounts and orders across restarts, in an optional Postgres
  weather.ts       weather for suggestions
  keepawake.ts     keeps a free host from putting the server to sleep
  spelling.ts, hindi.ts   typos, other spellings, Hinglish and Hindi script
  config.ts, db.ts, geo.ts, errors.ts, index.ts
  agent/
    genie.ts       orchestrator: the confirmation gate, allergies, address, previews, trace, metrics
    rules.ts       what to do with a message
    nlu.ts         what a message says
    words.ts       the menu's own words: dishes, cuisines, moods, restaurant names
    amounts.ts     budgets, times and how many people
    allergies.ts   what someone can't have
    delivery.ts    where to and when
    answers.ts     what Genie can't do, said the same way every time
    llm.ts         the optional AI model
    mcpClient.ts   the MCP client Genie uses
public/            web app: plain JavaScript modules, no build step
extension/         the extension for the Claude app; public/twiggy.mcpb is this folder, zipped
evals/             harness, 30 more intents, results
test/              node:test suites
scripts/           ui-check.ts (browser), smoke-mcp.ts (any deployment), chat.ts (terminal client)
```

Restaurants and dishes come from the competition dataset. Weather by [Open-Meteo](https://open-meteo.com/). Headline font: [Baloo 2](public/fonts/Baloo2-OFL.txt), SIL Open Font License.
