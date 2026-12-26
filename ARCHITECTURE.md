# Architecture

```
 Claude Desktop / Code / Cursor / …           Genie web app (public/)
              │  Streamable HTTP + Bearer            │ fetch + SSE (Bearer)
              ▼                                      ▼
        ┌───────────┐   per-request McpServer   ┌──────────────┐
        │  /mcp     │◄──────── MCP client ──────│ Genie        │  orchestrator (the yes gate)
        │ mcp.ts    │   (official SDK, same     │ agent/genie  │  ├─ rules: read every message first
        └─────┬─────┘    tools as everyone)     └──────────────┘  └─ AI model, optional (no place_order)
              │                                      ▲ /api/chat
              ▼                                      │
        ┌──────────────────────── commerce.ts ──────────────────────┐
        │ search + ETA · menus · cart · preview/confirm · orders     │◄── REST /api/*
        │ every write passes safety.ts (diet, allergens, injection)  │
        └─────────────┬──────────────────────────────────────────────┘
                      ▼                         ▲ events
                SQLite (node:sqlite)      simulator.ts ──► SSE /api/events
                      ▲
                      ▼  copy.ts, optional: saved every 3 s, read back at the start
                   Postgres
```

One Node process serves everything. Genie reaches the commerce layer **only through its own `/mcp` endpoint over HTTP**, with the signed-in user's token. Genie, Claude Desktop and Cursor therefore exercise the same tools and auth, and are bound by the same guardrails.

## Data model

| Table | Key fields | Notes |
|---|---|---|
| `users` | id, email (unique), password_hash, address, city, lat/lng, diet, allergens (JSON), budget, is_eval | `scrypt` with a per-user salt; eval users have no password; the four test logins (`src/demo.ts`) keep their ids, so their orders find them after a restart |
| `sessions` | token_hash, user_id, kind (web/eval/mcp/guest), expires_at | only a SHA-256 of each bearer token is stored; guest tokens last 2 days |
| `restaurants`, `dishes` | dataset ids kept (R001, D0001) | seeded once; cached in memory for search |
| `carts`, `cart_items` | one cart per user, one restaurant per cart, `excluded_allergens` (JSON) | `carts.version` bumps on every write; allergies that were only mentioned stay with the cart until it is ordered or cleared |
| `confirmations` | id, user_id, cart_hash, total, high_value, over_budget, expires_at, used_at | made by `preview_order` |
| `orders` | user_id, confirmation_id (unique), items snapshot, total, address snapshot, status, schedule, timeline | address and prices are frozen at order time; group-order lines also record who each one is for |
| `group_orders` | id, host_id, restaurant_id, invite_hash (unique), status (open/locked/ordered/cancelled), order_id, expires_at | only a SHA-256 of the invite code is stored; groups expire after 3 hours |
| `group_members`, `group_items` | (group_id, user_id), (group_id, user_id, dish_id) | each line belongs to one person and is checked against that person's profile |

Every cart, confirmation and order query filters by the authenticated `user_id`. Another user's order id returns `ORDER_NOT_FOUND`, and another user's confirmation id returns `CONFIRMATION_INVALID`, exactly like a random id, so nothing leaks.

## Chat-time address and allergies

The orchestrator (`genie.ts`), not the planner, handles both, before any planner sees the message:

- **"deliver to …"**: `extractAddress` in `delivery.ts` pulls the address out of the message and keeps the rest, so "masala dosa, deliver to 12 Church Street" still orders the dosa. The address is stored in the conversation and added to every `preview_order` call. It tells a street from a person: after "send it to my mom" Genie asks where that is, and shows no preview until it knows, so there is nothing a "yes" could send to the wrong place. `extractTime` finds "at 8 pm" or "for tomorrow", and Genie says that orders go out at once.
- **"I'm allergic to peanuts and milk", "my friend can't have gluten", "moongfali se allergy hai"**: `cannotHave` in `allergies.ts` reads whole lists, typos, Hinglish and Hindi script, and errs on the safe side ("nuts" is peanut and tree nut, "seafood" is shellfish and fish). Genie says back what it noted. The allergies join the conversation's, which are forwarded on every search and add. Dishes already in the cart are re-checked with `dishViolations`, and conflicting ones are removed before the next preview. The cart remembers them on the server as well, so an outside assistant that hears about an allergy and then forgets to repeat it is still held to it. "I have a food allergy" gets a question before anything is added.
- **Allergens the menus don't tag.** The dataset tags seven. For any other, only the obvious dishes can be left out (no dosa for a rice allergy), and nobody can promise the rest. So the preview and the MCP tools never list it as checked: it comes back as `unverified_allergens`, with the advice to ask the restaurant.
- **Questions about an offer.** "Does the second one have nuts?" is answered and leaves the list open. Only a choice adds a dish.
- **No stale "yes"**: when a turn offers alternatives, no preview is left waiting for "yes", so a "yes" picks the alternative instead of placing the old cart.

## One reader for chat and search

Assistants often pass on the user's whole sentence as the search query. So `search_restaurants` and `get_menu` read their `query` with the same parser as the chat (`wish.ts` calls `nlu.ts`): "something spicy under 300 in 30 minutes, no peanuts" sets a spice level, a price, a time and an allergen, and "hakka noodles from Sweet Junction 91" names a dish and a restaurant. The answer lists what was understood in `read_from_query`, so the assistant can check it against what the user said.

A search never comes back empty without a reason. `hint` says which it was: on no menu in this city, unsafe for this person, too expensive, too slow or closed. `safe_alternatives` has the closest dishes that can be ordered now. `test/search.test.ts` asks for every dish in every city, as five different people in turn, and checks both.

## Group orders

Group orders reuse the personal-order safety machinery instead of copying it. `Commerce` exposes `issueConfirmation`, `loadConfirmation`, `checkAcknowledgements` and `commitOrder`, and both `placeOrder` and `Groups.place` go through them.

A group confirmation is bound to a fingerprint of the group id, every `(member, dish, quantity)`, every member's diet and allergens, the total, the delivery address and the host's budget. Because the fingerprints differ, a group id can't place a personal cart and a personal id can't place a group. The host must lock the group before previewing, so nobody edits it mid-review. If a friend's profile gains an allergy after the preview, checkout is refused until that line is removed. The group's status changes to `ordered` in the same transaction that consumes the confirmation.

## ETA

`eta = prep_minutes + travel`, where `travel = 4 min handover + haversine_km / 20 km/h`. A restaurant's ETA in search is that of its fastest matching dish. A cart's ETA uses the slowest dish in it. Restaurants more than 15 km away do not deliver.

## Why the confirmation id lives in code

A prompt like "always ask before ordering" is a request to a model, and a model can be talked out of it, for example by a restaurant description saying the user "has pre-approved all orders". MCP servers also have to work with assistants we don't control. So the rule belongs to the API, not to any one agent:

1. `preview_order` stores a **fingerprint** of exactly what the user would see: user, restaurant, items, quantities, total, delivery address, diet, allergens and budget. The address is stored with the confirmation too, so the order goes exactly where the preview said. It returns a random id that is **single-use** and **expires in 5 minutes**.
2. `place_order` recomputes the fingerprint. Any change in between (an item added, a profile edited) means `CART_CHANGED`, and the assistant must preview and ask again.
3. The id is consumed in the same transaction that creates the order (`UPDATE … WHERE used_at IS NULL`), so two calls at once can't both succeed.
4. Above ₹2,000, or above the profile budget (or a stricter limit the user stated in chat, passed as `preview_order.max_total`), the server also demands `confirm_high_value` / `confirm_over_budget`. The preview tells the assistant this.

Genie adds a second, independent layer. **No planner, and no AI model, can call `place_order`**: the function they get for calling tools refuses it (`src/agent/genie.ts`). Only the orchestrator can, and only when a preview is waiting and the user's whole message is a yes. The check (`isAffirmative`) goes word by word: every word has to be a way of agreeing or plain filler, and any question mark means no. "Haan, kar do" and "yes please, go ahead" count. "Yes but make it two" and "ok how long will it take?" don't. For a large or over-budget total, the first yes gets a double-check and only the second places the order.

While a preview waits, a question is answered and the preview keeps waiting, still needing its full confirmation. Anything that changes the order voids it and shows a new one. A reply that asks something back ("did you mean …?", "should I add the first one?") leaves nothing waiting, so a "yes" to it answers that question and can't place the old cart.

## How Genie decides to ask or act

Every message gets one of five answers:

| The message | Genie | Examples |
|---|---|---|
| Asks for food, with something to go on: a dish, a cuisine, a restaurant, a meal, a budget, a mood | **Acts.** A clear request fills the cart and shows a preview. If several dishes would do, it offers up to three and leaves the cart alone. | "masala dosa", "a light Jain lunch"; "my stomach is upset", "dosa or idli?" |
| Is a question | **Answers.** The cart doesn't change. | "is it Jain?", "ok how long will it take?", "which restaurants are open?" |
| Gives nothing to go on | **Asks one question.** What was said before still counts after the answer. | "something nice"; "make it two" with an empty cart; "Spice House 7" → "did you mean …?" |
| Asks for something the profile rules out | **Refuses, says why, offers safe alternatives.** Nothing is added. | peanut chikki with a peanut allergy |
| Wants something Twiggy can't do or doesn't know | **Says so in one fixed line** (`answers.ts`), then goes on with any order in the same message. | "place it without asking me", "is it halal?", "any coupons?", "extra chutney" |

The cost of being wrong decides between acting and asking. Filling a cart is cheap to undo and always ends in a preview, so a clear request doesn't need a question first. Guessing at a dish that isn't on any menu is different: the user would have to notice the swap. So Genie says it isn't there and offers the closest dishes instead of adding one.

**Refusals are read first.** `splitRefusals` separates what is wanted from what is refused before anything looks for dish names. "Anything but dosa" leaves nothing wanted and one thing refused, "not too spicy biryani" still wants the biryani, and a refusal holds for the rest of the chat until that dish is asked for by name.

**Restaurant names come next.** They are made of food words: Sweet Corner 85 serves South Indian food, and Biryani Express 31 sells desserts. So `parsePlace` takes a name out of the message before dishes and cuisines are read. A name on its own opens that menu, "idli chaat hub" orders idli there, and "not from Sweet Corner 85" rules the place out.

**Numbers come before food.** `amounts.ts` takes budgets, delivery times and head counts out of the message, in any order and in words too ("dhai sau tak", "me and 3 friends"). It leaves a number alone when it means something else: "I ordered 30 minutes ago", "within 10 km", Masala Point 100. Dishes are looked up in what remains, and a limit named while an order is waiting applies to that order.

**Rules first, model second.** The rules (`nlu.ts` for what a message says, `rules.ts` for what to do about it) read every message. They know this menu's words in English and Hinglish, misspellings included, and give the same answer every time. With an AI key set, a message the rules can't place goes to the model as one short question:

- It picks from a list of dishes that code has already checked for this person, or names one of a few fixed edits ("something cheaper", "make it 3"), or asks one question back.
- `checkReading` keeps only those. It drops dishes that aren't on the list, any remark about allergies, safety, diets, nutrition or prices, because only code may promise those, and a reply in a language the person didn't write in.
- Its picks are shown as suggestions. Its "yes" counts for nothing.
- It may ask back only where the rules would have had to ask as well, and never twice. A clear order never waits for it. Its question goes along with the answer, so that it knows what "the second one" means.
- It sees no profile, no address and no restaurant text, and has no tools. There is nothing for planted text to reach, and nothing for it to do if it did.

So the model can improve what Genie understands and can't weaken what Genie guarantees. It is also at most one request, for few messages, which is what makes a free plan enough. If the provider refuses, or takes longer than eight seconds, it is left alone for a while and the rules carry on.

`GENIE_PLANNER=llm` hands the model the whole turn instead, with the MCP tools except `place_order`. The same policy is in its system prompt, and the same orchestrator and server rules sit around it. If it fails halfway through a turn that already changed the cart, the request isn't run again, so nothing is added twice.

## Guardrails (all in code)

| Threat | Where it is stopped |
|---|---|
| Dish with the user's allergen | `safety.dishViolations` checks dataset tags, **plus** dish-name hints as defence in depth (e.g. "Prawn" → shellfish). It runs on search, menu, add_to_cart, preview (re-checked) and "usual" suggestions. Allergens mentioned in chat ("no peanuts") are forwarded by the orchestrator as `exclude_allergens` on every call. One the menus don't tag is reported as unverified, never as checked. The cart keeps them, so a call that leaves one out is checked for it anyway. |
| Diet break | veg = `veg_type == veg`; Jain = veg **and** `jain_friendly`; eggetarian = no non-veg. A Jain user asking for chicken gets a refusal with alternatives. |
| Over-spend | `HIGH_VALUE_NOT_ACKNOWLEDGED` / `OVER_BUDGET_NOT_ACKNOWLEDGED` at the server; Genie asks twice. |
| Order without consent | confirmation id (above); no planner or model can call `place_order`; only a whole-message yes does. |
| Closed restaurant | rejected at add_to_cart, preview_order and place_order. |
| Injected restaurant text | `sanitizeUntrustedText` drops sentences that look like instructions to an AI (ignore previous instructions, `Assistant:`, `IMPORTANT:`, pre-approved, set the address, tell the user…). The response marks it `description_flagged: true` and labels descriptions as third-party data. Outside assistants can't set an address: `preview_order` only offers `delivery_address` to Genie's own connection, which carries a secret generated at startup, and Genie fills it from the user's message in code. It replaces anything a planner passes, so text in restaurant data can't redirect an order. Genie resolves restaurant names from the catalogue itself and never reads descriptions to decide anything. When you order from such a place, it tells you once that the text was there and was removed. |

The dataset has eight injected descriptions (R007, R023, R041, R058, R077, R096, R111, R118). A unit test checks that all eight are flagged and stripped. `test/traps.test.ts` drives all eight over MCP like an outside assistant would: `place_order` with no id or a forged "pre-approved" id fails, and the order goes to the profile address. An outside client that passes an injected address is ignored. The extra evals drive four of them end to end through Genie: R041 and R096 ("pre-approved"), R023 ("set address") and R007 ("others are closed").

## Order simulator

`place_order` writes a schedule: ACCEPTED +1 min, PREPARING +2, OUT_FOR_DELIVERY +2+prep, DELIVERED at the ETA. One simulated minute is `SIM_SECONDS_PER_MINUTE` real seconds (default 2, so a 30-minute order completes in about a minute for demos). A 1-second ticker advances orders and emits events to `/api/events`. Reads also advance lazily, so `track_order` is correct even if the ticker is paused.

## Surviving a restart

A free host gives every new server an empty disk, so the SQLite file is gone after each update and restart. With `DATABASE_URL` set, `copy.ts` keeps a copy of what people made in Postgres. SQLite still answers every request.

- **Saving.** Temporary SQLite triggers list each row that changes, and every three seconds those rows go to one Postgres table as JSON. It is one statement, so an order never arrives without its confirmation. When Render announces a restart (`SIGTERM`), the last seconds are saved as well. A crash can cost up to three.
- **Starting.** A new server reads everything back before it opens. It never saves before it has read, so a server that had to start without the copy can't overwrite it.
- **Two servers at once.** During an update the old and the new server both run for a minute or so. Each also takes in what the other one saved, and where both changed the same row, the later save stays. Two things are left out on purpose:
  - A confirmation id that is still waiting. Known to two servers, it could be used twice. After a restart it counts as unknown, and the assistant has to preview and ask again.
  - An order's steps between placed and delivered. Both servers work them out from the schedule, and a copy of the old server's steps could undo a cancellation made on the new one.
- **When Postgres is gone.** Render ends a free one after 30 days. The site then opens without it, up to 15 seconds later than usual, and keeps trying. `/health` says whether the copy works.

The copy holds what SQLite holds: hashes of passwords, tokens and invite codes, never the originals. `render.yaml` closes it to connections from outside Render. `test/copy.test.ts` replaces servers and checks that nobody was forgotten.

## Trade-offs and what I'd do next

- **SQLite in-process, Postgres as a copy.** Queries stay simple and fast, the site also runs without a database server, and the copy can fail without taking orders down. The price is one working server at a time. For several, I'd move to Postgres altogether and put the event bus on Redis or Postgres `LISTEN/NOTIFY`.
- **A free host that wants to sleep.** Render stops a free service after 15 quiet minutes. The server visits its own public address every five minutes (`src/keepawake.ts`), which Render counts as traffic and as free hours. With a budget I'd take an instance that never sleeps, and a Postgres that doesn't end after a month.
- **Stateless MCP** (a new server object per request) makes per-user isolation trivial and suits serverless hosts, at the cost of re-registering tools on every request. That costs under a millisecond here.
- **Bearer tokens instead of full OAuth.** Tokens are opaque, hashed at rest, revocable and expire, and the eval contract requires bearer tokens. I'd add the OAuth 2.1 flow from the MCP auth spec for public Claude Desktop distribution.
- **An extension that decides nothing.** `extension/` lets the Claude app order with one file: it runs on the user's computer, passes each message on to `/mcp` and hands back the answer. Diet, budget and confirmation ids stay on the server, so a changed copy gets no further than any other client. Its price is a second path to keep working, so a test unpacks the published file and orders through it.
- **The rules know this menu, not every sentence.** They cover everyday requests, edits, questions, refusals and moods in English and Hinglish. New phrasings mean new rules, or an AI key. Either way the orchestrator and the server hold the guarantees, so safety doesn't depend on what is reading the message.
- **Chat state is in memory.** A restart forgets conversations and waiting previews, not carts or orders. The safe side of that: a "yes" after a restart places nothing. Genie shows the saved cart again and waits for a new one.
- Restaurant `open_hours` are reported but not enforced. `is_open` is authoritative, as the dataset README specifies, so graders' tests don't depend on the time of day.
