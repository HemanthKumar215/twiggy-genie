import type { User } from '../auth.ts';
import type { Commerce } from '../commerce.ts';
import type { ToolOutcome } from './mcpClient.ts';
import type { Avoided, OrderConstraints } from './nlu.ts';

export type GenieEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; summary: string; data?: unknown }
  | { type: 'cart'; cart: unknown }
  | { type: 'preview'; preview: unknown }
  | { type: 'options'; options: unknown[] }
  | { type: 'order'; order: unknown }
  | { type: 'note'; text: string }   // a step worth showing in the trace that is not a tool call
  | { type: 'clarify' }
  | { type: 'error'; message: string }
  | { type: 'done'; metrics: TurnMetrics };

export interface TurnMetrics {
  /** Who read this message: the rules alone, the rules with one question to the model, or the model. */
  planner: 'rules' | 'hybrid' | 'llm';
  tool_calls: number;
  latency_ms: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  /** A model should have been asked, but the provider was refusing or too slow. */
  model_skipped: boolean;
  asked_clarifying_question: boolean;
  awaiting_confirmation: boolean;
  order_placed: string | null;
}

/** A dish Genie offered. Picking it adds the dish (and anything in `also`) to the cart. */
export interface Suggestion {
  dish_id: string; name: string; restaurant_name: string; price: number; quantity?: number;
  replaces?: string;      // the cart line it takes the place of ("something else")
  explicit?: boolean;     // from a menu: has to be named or numbered, a bare "yes" doesn't pick it
  meant?: boolean;        // the one we just talked about: a "yes" picks this one, not the first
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
  avoid: Avoided[];              // dishes ruled out in this chat ("I don't want dosa today")
  asked: OrderConstraints | null; // what was already said when Genie asked "what are you in the mood for?"
  before: Before | null;         // the same for a question the model asked: it has to know what "the second one" answers
  needsAllergy: string | null;   // "I have an allergy, get me a dosa": waiting to hear which one, then this message runs
  needsAddress: string | null;   // "send it to my mom": no preview until there is an address for "your mom"
  flaggedTold: string[];         // restaurants whose planted AI instructions the user has been told about
  deliveryAddress: string | null; // "deliver to ..." for this conversation's orders; null = saved address
  updatedAt: number;
}

/** The question a model asked, and the message it asked about. */
export interface Before { said: string; asked: string }

/** What the model made of a message the rules couldn't place. Suggestions only: code checks and acts on them. */
export interface Reading {
  dishes: string[];      // names from the list it was given
  edit: string | null;   // one of a few fixed phrases, e.g. "one more"
  ask: string | null;    // a question back, when it can't tell either
  why: string;           // "soft and sweet after a rough day"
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
  /** An allergy in this message was already acknowledged, so the planner needn't. */
  noted: boolean;
  /** Hybrid mode: asks the model what a loosely worded message means. Null when it can't say. */
  read?: (dishes: string[], cart: string[], before: Before | null) => Promise<Reading | null>;
}
