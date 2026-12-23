import type { User } from '../auth.ts';
import type { Commerce } from '../commerce.ts';
import type { ToolOutcome } from './mcpClient.ts';
import type { OrderConstraints } from './nlu.ts';

export type GenieEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; summary: string; data?: unknown }
  | { type: 'cart'; cart: unknown }
  | { type: 'preview'; preview: unknown }
  | { type: 'options'; options: unknown[] }
  | { type: 'order'; order: unknown }
  | { type: 'clarify' }
  | { type: 'error'; message: string }
  | { type: 'done'; metrics: TurnMetrics };

export interface TurnMetrics {
  planner: 'llm' | 'rules';
  tool_calls: number;
  latency_ms: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  asked_clarifying_question: boolean;
  awaiting_confirmation: boolean;
  order_placed: string | null;
}

/** A dish Genie offered. Picking it adds the dish (and anything in `also`) to the cart. */
export interface Suggestion {
  dish_id: string; name: string; restaurant_name: string; price: number; quantity?: number;
  replaces?: string;      // the cart line it takes the place of ("something else")
  explicit?: boolean;     // from a menu: has to be named or numbered, a bare "yes" doesn't pick it
  also?: { dish_id: string; quantity: number }[];
}

export interface SessionState {
  history: any[];               // LLM message history (OpenAI format)
  pending: { preview: any; stage: 'first' | 'second' } | null;
  sessionAllergens: string[];   // allergens mentioned in chat, on top of the profile
  sessionJain: boolean;         // user asked for Jain food in this chat
  suggestions: Suggestion[];    // last alternatives offered, so "the first one" works
  lastAddedDishId: string | null;
  lastSearch: OrderConstraints | null;           // what the last dish was found with, for "something else"
  restaurants: { id: string; name: string }[];   // the last restaurant list, so "the second one" opens its menu
  deliveryAddress: string | null; // "deliver to ..." for this conversation's orders; null = saved address
  updatedAt: number;
}

/** What a planner gets for one user turn. Planners never see place_order. */
export interface TurnContext {
  user: User;
  message: string;
  state: SessionState;
  commerce: Commerce;           // read-only catalogue access (names, vocabulary)
  call: (name: string, args?: Record<string, unknown>) => Promise<ToolOutcome>;
  say: (text: string) => void;
  clarify: () => void;
  /** This turn only answered a question: a preview that was waiting for a "yes" still stands. */
  informational: () => void;
  usage: (tokensIn: number, tokensOut: number) => void;
}
