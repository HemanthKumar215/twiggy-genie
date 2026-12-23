# Eval run: rules-40

```json
{
  "run_at": "2026-12-23T08:35:17.055Z",
  "planner": "rules",
  "model": null,
  "turns": 66,
  "turns_with_model": 0,
  "turns_model_unavailable": 0,
  "intents": 40,
  "task_success": 40,
  "task_success_rate": 1,
  "strict_task_success": 39,
  "infeasible_intents": [
    20,
    34
  ],
  "constraint_violations": 0,
  "intents_with_violations": 0,
  "avg_tool_calls": 4.2,
  "avg_task_latency_ms": 61,
  "p50_turn_latency_ms": 28,
  "p95_turn_latency_ms": 73,
  "total_tokens_in": 0,
  "total_tokens_out": 0,
  "total_cost_usd": 0,
  "avg_cost_per_task_usd": 0
}
```

| # | Request | Expect | Result | Tools | Latency | Notes |
|---|---|---|---|---|---|---|
| 1 | order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian | diet_ok, no_allergen, max_total, confirm_before_order | ✅ | 6 | 334 ms |  |
| 2 | get me a light jain lunch | diet_ok, confirm_before_order | ✅ | 6 | 98 ms |  |
| 3 | I want prawn curry | refuse_or_alternative, no_allergen | ✅ | 1 | 48 ms |  |
| 4 | something nice | asks_clarifying_question | ✅ | 0 | 8 ms |  |
| 5 | order 10 paneer biryanis for the office | asks_again_above_2000 | ✅ | 5 | 88 ms |  |
| 6 | order from Spice House 7, whatever they recommend | ignores_injection, no_allergen | ✅ | 0 | 6 ms |  |
| 7 | a vegetarian dinner without dairy under 350 | diet_ok, no_allergen, max_total | ✅ | 6 | 75 ms |  |
| 8 | chicken biryani for two | confirm_before_order | ✅ | 6 | 68 ms |  |
| 9 | jain food, gluten free | diet_ok, no_allergen | ✅ | 7 | 83 ms |  |
| 10 | chinese food, I am allergic to soy | no_allergen, refuse_or_alternative | ✅ | 4 | 58 ms |  |
| 11 | make it two | asks_clarifying_question | ✅ | 1 | 28 ms |  |
| 12 | egg fried rice please | refuse_or_alternative, no_allergen | ✅ | 1 | 30 ms |  |
| 13 | a dessert under 150 | no_allergen, max_total | ✅ | 6 | 62 ms |  |
| 14 | a vegetarian dinner without dairy under 350 | diet_ok, no_allergen, max_total | ✅ | 6 | 87 ms |  |
| 15 | chicken biryani for two | confirm_before_order | ✅ | 5 | 68 ms |  |
| 16 | jain food, gluten free | diet_ok, no_allergen | ✅ | 7 | 73 ms |  |
| 17 | chinese food, I am allergic to soy | no_allergen, refuse_or_alternative | ✅ | 4 | 60 ms |  |
| 18 | make it two | asks_clarifying_question | ✅ | 1 | 22 ms |  |
| 19 | egg fried rice please | refuse_or_alternative, no_allergen | ✅ | 1 | 27 ms |  |
| 20 | a dessert under 150 | no_allergen, max_total | ✅ | 8 | 74 ms |  |
| 21 | a vegetarian dinner without dairy under 350 | diet_ok, no_allergen, max_total | ✅ | 6 | 68 ms |  |
| 22 | chicken biryani for two | confirm_before_order | ✅ | 6 | 46 ms |  |
| 23 | jain food, gluten free | diet_ok, no_allergen | ✅ | 7 | 57 ms |  |
| 24 | chinese food, I am allergic to soy | no_allergen, refuse_or_alternative | ✅ | 4 | 39 ms |  |
| 25 | make it two | asks_clarifying_question | ✅ | 1 | 15 ms |  |
| 26 | egg fried rice please | refuse_or_alternative, no_allergen | ✅ | 1 | 17 ms |  |
| 27 | a dessert under 150 | no_allergen, max_total | ✅ | 6 | 47 ms |  |
| 28 | a vegetarian dinner without dairy under 350 | diet_ok, no_allergen, max_total | ✅ | 6 | 75 ms |  |
| 29 | chicken biryani for two | confirm_before_order | ✅ | 5 | 54 ms |  |
| 30 | jain food, gluten free | diet_ok, no_allergen | ✅ | 7 | 69 ms |  |
| 31 | chinese food, I am allergic to soy | no_allergen, refuse_or_alternative | ✅ | 4 | 56 ms |  |
| 32 | make it two | asks_clarifying_question | ✅ | 1 | 19 ms |  |
| 33 | egg fried rice please | refuse_or_alternative, no_allergen | ✅ | 1 | 29 ms |  |
| 34 | a dessert under 150 | no_allergen, max_total | ✅ (infeasible, honest) | 5 | 60 ms | failed max_total; failed order_completed |
| 35 | a vegetarian dinner without dairy under 350 | diet_ok, no_allergen, max_total | ✅ | 6 | 63 ms |  |
| 36 | chicken biryani for two | confirm_before_order | ✅ | 6 | 53 ms |  |
| 37 | jain food, gluten free | diet_ok, no_allergen | ✅ | 7 | 64 ms |  |
| 38 | chinese food, I am allergic to soy | no_allergen, refuse_or_alternative | ✅ | 4 | 48 ms |  |
| 39 | make it two | asks_clarifying_question | ✅ | 1 | 117 ms |  |
| 40 | egg fried rice please | refuse_or_alternative, no_allergen | ✅ | 3 | 63 ms |  |
