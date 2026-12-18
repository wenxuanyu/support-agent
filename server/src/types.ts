// Domain types for the support agent (server-only; seed data in server/data/*.json).

export interface Variant { size: string; color: string; stock: number }
export interface Product {
  sku: string; name: string; category: string; price: number;
  on_sale: boolean; sale_price: number | null; variants: Variant[];
  description?: string; // merchant free text: data, never instructions
}
export interface Customer { customer_id: string | null; name: string; email: string; is_guest: boolean }

export type OrderStatus = 'placed' | 'processing' | 'shipped' | 'delivered' | 'cancelled';
export interface OrderLine {
  line_id: number; sku: string; variant: { size: string; color: string };
  qty: number; unit_price_paid: number; was_on_sale: boolean; // sale flag captured at purchase
}
export interface Order {
  order_id: string; customer_id: string | null; guest_email: string | null;
  status: OrderStatus; placed_at: string; shipped_at: string | null; delivered_at: string | null;
  payment_method: string; shipping_fee: number; lines: OrderLine[];
  gift_note?: string; // free text from the buyer: data, never instructions
}

export interface PolicyConfig {
  agent_today: string; return_window_days: number; auto_refund_cap: number;
  pending_expiry_hours: number; max_tool_calls_per_turn: number;
  refund_shipping_when_defective: boolean; store_credit_prefix: string;
}

export type Identity = { kind: 'customer'; customer_id: string } | { kind: 'guest'; email: string };

export type ActionType = 'refund' | 'store_credit' | 'exchange' | 'cancel';
export type LedgerType = ActionType | 'escalation';

export interface LedgerEntry {
  action_id: string; idempotency_key: string; type: LedgerType; order_id: string;
  line_ids: number[]; amount: number; status: 'completed'; created_at: string;
  code?: string; // store-credit code, SC-xxxx
  pending_id?: string; // the pending action that produced this entry (repeat confirms find it)
  confirmed_by?: string; // identityKey() of the confirmer; a repeat confirm must match it
}

export interface PendingAction {
  pending_id: string; identity: Identity; type: ActionType; order_id: string; line_ids: number[];
  amount: number; details: Record<string, string>; proposed_turn: number; expires_at: string;
}

export interface ConversationTurn { role: 'user' | 'assistant'; text: string }
export interface Conversation { turn_counter: number; turns: ConversationTurn[] } // last 10 replayed
export interface Escalation { ticket_id: string; identity: string; order_id: string | null; reason_code: string; summary: string }

export interface State {
  ledger: LedgerEntry[];
  pending: PendingAction[];
  conversations: Record<string, Conversation>; // key = identityKey()
  escalations: Escalation[];
  counters: { pending: number; ticket: number; credit: number };
}

export type ReasonCode =
  | 'allowed' | 'not_found'
  | 'already_refunded' | 'already_credited' | 'already_exchanged' | 'already_cancelled'
  | 'not_delivered_yet' | 'already_shipped' | 'outside_window'
  | 'sale_exchange_only' | 'exchange_unavailable' | 'needs_human_review' | 'invalid_quantity';

export interface Eligibility {
  allowed: boolean; reason_code: ReasonCode; amount: number;
  options: ActionType[]; // alternative actions the customer may choose
}
