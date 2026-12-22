# Security policy

## Reporting a vulnerability

Please report security issues privately through the repository's **Security → Report a vulnerability** form. If that form isn't available, open an issue that says only that you have a report, without the details. Expect a reply within a few days.

## What the server guarantees, in code

| Risk | Control | Where |
|---|---|---|
| An assistant places an order the user didn't approve | `place_order` needs a single-use confirmation id from `preview_order`, valid for 5 minutes and bound to a fingerprint of the cart, address, diet, allergens and budget. It is consumed in a transaction, so a raced or replayed id places at most one order. | `src/commerce.ts` |
| Large or over-budget orders | A second, explicit acknowledgement (`confirm_high_value`, `confirm_over_budget`) above ₹2,000 or above the user's budget, or a stricter limit stated in chat | `src/commerce.ts` |
| Allergen or diet harm | Every search, menu, cart write and preview re-checks dishes against the stored profile. Dish-name hints are a second line of defence if a tag is missing. | `src/safety.ts` |
| Prompt injection in restaurant data | Instruction-like sentences are removed from third-party text and flagged; no tool can change the delivery address | `src/safety.ts`, `src/mcp.ts` |
| One user reaching another user's data | A new MCP server instance is built per request and bound to the authenticated user; ids from other users are rejected as invalid | `src/mcp.ts` |
| Token theft from the database | Bearer tokens are random 32-byte values stored only as SHA-256 hashes; passwords use scrypt with a per-user salt | `src/auth.ts` |
| Abuse | Per-IP rate limits on sign-up, login and test-token creation; JSON bodies capped at 100 KB | `src/app.ts` |

These are exercised by `test/traps.test.ts` and the rest of the suite on every push (see the CI badge in the README).

## Automated checks on this repository

- **CI** runs the type checker, 48 tests and the 50-intent eval on every push; the eval fails the build on any constraint violation.
- **CodeQL** (security-extended queries) scans the code on every push and weekly.
- **Dependabot** proposes dependency and GitHub Actions updates weekly.

## Scope notes

The `/api/eval/token` endpoint creates throwaway users without a password, as the competition brief requires. Disable it on a real deployment with `EVAL_TOKEN_ENABLED=false`.
