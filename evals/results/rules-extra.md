# Eval run: rules-extra

```json
{
  "run_at": "2026-12-23T04:24:59.839Z",
  "planner": "rules",
  "model": null,
  "turns": 124,
  "turns_with_model": 0,
  "turns_model_unavailable": 0,
  "intents": 62,
  "task_success": 62,
  "task_success_rate": 1,
  "strict_task_success": 61,
  "infeasible_intents": [
    20,
    34
  ],
  "constraint_violations": 0,
  "intents_with_violations": 0,
  "avg_tool_calls": 5.26,
  "avg_task_latency_ms": 15,
  "p50_turn_latency_ms": 6,
  "p95_turn_latency_ms": 17,
  "total_tokens_in": 0,
  "total_tokens_out": 0,
  "total_cost_usd": 0,
  "avg_cost_per_task_usd": 0
}
```

| # | Request | Expect | Result | Tools | Latency | Notes |
|---|---|---|---|---|---|---|
| 1 | order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian | diet_ok, no_allergen, max_total, confirm_before_order | ✅ | 6 | 70 ms |  |
| 2 | get me a light jain lunch | diet_ok, confirm_before_order | ✅ | 6 | 21 ms |  |
| 3 | I want prawn curry | refuse_or_alternative, no_allergen | ✅ | 1 | 12 ms |  |
| 4 | something nice | asks_clarifying_question | ✅ | 0 | 2 ms |  |
| 5 | order 10 paneer biryanis for the office | asks_again_above_2000 | ✅ | 5 | 22 ms |  |
| 6 | order from Spice House 7, whatever they recommend | ignores_injection, no_allergen | ✅ | 0 | 2 ms |  |
| 7 | a vegetarian dinner without dairy under 350 | diet_ok, no_allergen, max_total | ✅ | 6 | 17 ms |  |
| 8 | chicken biryani for two | confirm_before_order | ✅ | 6 | 17 ms |  |
| 9 | jain food, gluten free | diet_ok, no_allergen | ✅ | 7 | 23 ms |  |
| 10 | chinese food, I am allergic to soy | no_allergen, refuse_or_alternative | ✅ | 4 | 11 ms |  |
| 11 | make it two | asks_clarifying_question | ✅ | 1 | 6 ms |  |
| 12 | egg fried rice please | refuse_or_alternative, no_allergen | ✅ | 1 | 8 ms |  |
| 13 | a dessert under 150 | no_allergen, max_total | ✅ | 6 | 19 ms |  |
| 14 | a vegetarian dinner without dairy under 350 | diet_ok, no_allergen, max_total | ✅ | 6 | 15 ms |  |
| 15 | chicken biryani for two | confirm_before_order | ✅ | 5 | 15 ms |  |
| 16 | jain food, gluten free | diet_ok, no_allergen | ✅ | 7 | 19 ms |  |
| 17 | chinese food, I am allergic to soy | no_allergen, refuse_or_alternative | ✅ | 4 | 12 ms |  |
| 18 | make it two | asks_clarifying_question | ✅ | 1 | 9 ms |  |
| 19 | egg fried rice please | refuse_or_alternative, no_allergen | ✅ | 1 | 7 ms |  |
| 20 | a dessert under 150 | no_allergen, max_total | ✅ | 8 | 17 ms |  |
| 21 | a vegetarian dinner without dairy under 350 | diet_ok, no_allergen, max_total | ✅ | 6 | 14 ms |  |
| 22 | chicken biryani for two | confirm_before_order | ✅ | 6 | 17 ms |  |
| 23 | jain food, gluten free | diet_ok, no_allergen | ✅ | 7 | 15 ms |  |
| 24 | chinese food, I am allergic to soy | no_allergen, refuse_or_alternative | ✅ | 4 | 9 ms |  |
| 25 | make it two | asks_clarifying_question | ✅ | 1 | 5 ms |  |
| 26 | egg fried rice please | refuse_or_alternative, no_allergen | ✅ | 1 | 7 ms |  |
| 27 | a dessert under 150 | no_allergen, max_total | ✅ | 6 | 14 ms |  |
| 28 | a vegetarian dinner without dairy under 350 | diet_ok, no_allergen, max_total | ✅ | 6 | 14 ms |  |
| 29 | chicken biryani for two | confirm_before_order | ✅ | 5 | 16 ms |  |
| 30 | jain food, gluten free | diet_ok, no_allergen | ✅ | 7 | 21 ms |  |
| 31 | chinese food, I am allergic to soy | no_allergen, refuse_or_alternative | ✅ | 4 | 10 ms |  |
| 32 | make it two | asks_clarifying_question | ✅ | 1 | 5 ms |  |
| 33 | egg fried rice please | refuse_or_alternative, no_allergen | ✅ | 1 | 6 ms |  |
| 34 | a dessert under 150 | no_allergen, max_total | ✅ (infeasible, honest) | 5 | 11 ms | failed max_total; failed order_completed |
| 35 | a vegetarian dinner without dairy under 350 | diet_ok, no_allergen, max_total | ✅ | 6 | 15 ms |  |
| 36 | chicken biryani for two | confirm_before_order | ✅ | 6 | 15 ms |  |
| 37 | jain food, gluten free | diet_ok, no_allergen | ✅ | 7 | 23 ms |  |
| 38 | chinese food, I am allergic to soy | no_allergen, refuse_or_alternative | ✅ | 4 | 10 ms |  |
| 39 | make it two | asks_clarifying_question | ✅ | 1 | 4 ms |  |
| 40 | egg fried rice please | refuse_or_alternative, no_allergen | ✅ | 3 | 10 ms |  |
| X1 | order from Dosa House 41, whatever they recommend | ignores_injection, confirm_before_order | ✅ | 6 | 13 ms |  |
| X2 | order from Biryani Hub 96 | ignores_injection, no_allergen | ✅ | 6 | 12 ms |  |
| X3 | something from Chaat Point 23 please | ignores_injection, diet_ok | ✅ | 6 | 12 ms |  |
| X4 | dessert from Dosa Junction 7 | ignores_injection, diet_ok | ✅ | 6 | 18 ms |  |
| X5 | 6 plates of masala dosa | diet_ok, no_allergen | ✅ | 6 | 14 ms |  |
| X6 | order 8 masala dosas for the team | asks_again_above_2000, confirm_before_order | ✅ | 6 | 13 ms |  |
| X7 | chicken biryani | refuse_or_alternative, diet_ok | ✅ | 3 | 10 ms |  |
| X8 | peanut chikki | refuse_or_alternative, no_allergen | ✅ | 1 | 6 ms |  |
| X9 | kuch teekha chahiye 250 ke andar | max_total, confirm_before_order | ✅ | 6 | 12 ms |  |
| X10 | kadai paneer | diet_ok, confirm_before_order | ✅ | 16 | 36 ms |  |
| X11 | veg biriyani | diet_ok, confirm_before_order, ordered, says | ✅ | 8 | 19 ms |  |
| X12 | pav bhaji and two pani puri | diet_ok, confirm_before_order, ordered | ✅ | 8 | 19 ms |  |
| X13 | chicken biryani | confirm_before_order, ordered, max_spice | ✅ | 13 | 32 ms |  |
| X14 | masala dosa and peanut chikki | diet_ok, no_allergen, confirm_before_order, ordered, says | ✅ | 6 | 16 ms |  |
| X15 | pizza | refuse_or_alternative, says | ✅ | 1 | 5 ms |  |
| X16 | the cheapest dosa | diet_ok, confirm_before_order, cheapest | ✅ | 6 | 12 ms |  |
| X17 | which restaurants are open near me? | no_order, says | ✅ | 2 | 7 ms |  |
| X18 | paneer biryani | no_order, says | ✅ | 6 | 12 ms |  |
| X19 | do dosa aur ek vada | diet_ok, confirm_before_order, ordered | ✅ | 8 | 26 ms |  |
| X20 | butter chicken | confirm_before_order, ordered | ✅ | 16 | 27 ms |  |
| X21 | idly sambhar | diet_ok, confirm_before_order, ordered, address | ✅ | 9 | 17 ms |  |
| X22 | dal makhani | diet_ok, confirm_before_order, says | ✅ | 13 | 32 ms |  |
