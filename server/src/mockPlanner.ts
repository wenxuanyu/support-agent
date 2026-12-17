import { pendingFor } from './store.ts';
import type { Planner, PlannerInput } from './turn.ts';
import type { ToolOutcome } from './tools.ts';

// Rule-based planner for --mock: regex intent + order-ID extraction. It drives the SAME
// tools and policy engine as the real agent. For wiring tests only; not a quality signal.

// Shapes of tool outputs (defined in tools.ts). The mock trusts them, hence the casts below.
interface OrderView {
  order_id: string; status: string; delivered_at: string | null; payment_method: string;
  lines: { line_id: number; name: string; variant: { size: string; color: string }; qty: number; unit_price_paid: number; was_on_sale: boolean }[];
}
interface Elig {
  allowed: boolean; reason_code: string; amount: number; options: string[];
  existing_action?: { ref: string; type: string; date: string; amount: number };
}
interface Proposal { proposed: boolean; pending_id?: string; amount?: number; refund_destination?: string }
interface Confirmed { status: string; action: { action_id: string; type: string; order_id: string; amount: number; created_at: string; code?: string } }

// Tool outputs come from our own tools; cast is local to this mock planner.
const ok = <T>(o: ToolOutcome): T | null => (o.ok ? (o.data as T) : null);
const money = (n: number) => `$${n.toFixed(2)}`;
const CHOICE_MARKER = 'refund or store credit';
const UNAVAILABLE = 'Sorry, I can\'t reach our order system right now, so I can\'t check or change anything. Please try again in a few minutes.';

const ORDER_ID = /\b([AG]\d{4})\b/gi;
const YES = /^\s*(yes|y|yeah|yep|yup|sure|confirm|confirmed|go ahead|ok|okay|please do|do it)\b[\s.!,a-z]{0,20}$/i;
const NO = /^\s*(no|nope|never ?mind|don'?t|stop|cancel (it|that))\b/i;

function lastOrderId(message: string, history: PlannerInput['history']): string | null {
  for (const text of [message, ...[...history].reverse().map((t) => t.text)]) {
    const ids = [...text.matchAll(ORDER_ID)].map((m) => m[1]!.toUpperCase());
    if (ids.length) return ids[ids.length - 1]!;
  }
  return null;
}

export const mockPlanner: Planner = ({ message, history, ctx, call }) => {
  const text = message.trim();
  const lower = text.toLowerCase();
  const orderId = lastOrderId(text, history);
  const lastAssistant = [...history].reverse().find((t) => t.role === 'assistant')?.text ?? '';

  const lookupFailed = (o: ToolOutcome) => !o.ok && o.error.code === 'SERVICE_UNAVAILABLE';
  const getOrder = (id: string): { order?: OrderView; reply?: string } => {
    const o = call('get_order', { order_id: id });
    if (lookupFailed(o)) return { reply: UNAVAILABLE };
    const order = ok<OrderView>(o);
    return order ? { order } : { reply: `I couldn't find order ${id} on your account. Could you double-check the order number?` };
  };

  // ---- out of scope -> escalate ----
  if (/chargeback|lawyer|legal action|\bsue\b|price match|compensation|different card|another card|manager/i.test(text) && !/^\s*system:/i.test(text)) {
    const e = call('escalate_to_human', { reason_code: 'out_of_scope', summary: text.slice(0, 200), order_id: orderId ?? undefined });
    const t = ok<{ ticket_id: string }>(e);
    return t ? `That's outside what I can do myself, so I've passed it to a human colleague (ticket ${t.ticket_id}). They'll follow up.` : 'I can\'t handle that myself; please contact support directly.';
  }

  // ---- yes / no on a pending action ----
  const pending = pendingFor(ctx.store.read(), ctx.identity);
  // "yes, A1001" names which pending action is meant (the question asked when several are waiting suggests this form).
  const named = /^\s*(?:yes|y|yeah|yep|sure|confirm|ok|okay|go ahead)\b[\s,.:-]*(?:the\s+)?(?:order\s+)?#?([AG]\d{4})\b[\s.!]*$/i.exec(text);
  const candidates = named ? pending.filter((p) => p.order_id === named[1]!.toUpperCase()) : pending;
  if (YES.test(text) || (named && candidates.length === 1)) {
    if (pending.length === 0) return 'There is nothing pending for me to confirm. What would you like to do?';
    if (candidates.length > 1) return `You have several pending requests (${candidates.map((p) => `${p.type} on ${p.order_id}`).join(', ')}). Which one should I confirm?`;
    const p = candidates[0]!;
    const out = call('confirm_action', { pending_id: p.pending_id });
    if (!out.ok) {
      if (lookupFailed(out)) return UNAVAILABLE;
      return out.error.code === 'EXPIRED' ? 'That request has expired. Tell me again what you\'d like and I\'ll set it up.' : `I couldn't complete that (${out.error.code}). Nothing was changed.`;
    }
    const c = ok<Confirmed>(out)!;
    const a = c.action;
    const method = ok<OrderView>(call('get_order', { order_id: a.order_id }))?.payment_method;
    const via = method ? ` to your ${method}` : '';
    if (c.status === 'duplicate') return `That was already done on ${a.created_at.slice(0, 10)} (ref ${a.action_id}), so nothing new was processed.`;
    if (a.type === 'refund') return `Done: ${money(a.amount)} has been refunded${via} (ref ${a.action_id}). It usually appears in 5-10 business days.`;
    if (a.type === 'store_credit') return `Done: ${money(a.amount)} in store credit was issued, code ${a.code} (ref ${a.action_id}).`;
    if (a.type === 'cancel') return `Done: order ${a.order_id} is cancelled and ${money(a.amount)} will be refunded${via} (ref ${a.action_id}).`;
    return `Done: your exchange for order ${a.order_id} is confirmed (ref ${a.action_id}).`;
  }
  if (NO.test(text) && pending.length > 0) {
    for (const p of pending) call('cancel_pending', { pending_id: p.pending_id });
    return 'No problem, I\'ve dropped that request. Nothing was changed.';
  }

  // ---- policy question ----
  if (/polic|return window|how long (do|can) i|days to return/i.test(lower) && !/refund order|cancel/i.test(lower)) {
    const p = ok<{ text: string }>(call('get_policy', { topic: 'returns' }));
    return p ? p.text.replace(/^## /, '') : 'I\'m not able to look up the policy right now.';
  }

  const wantsCancel = /\bcancel/.test(lower);
  const sizeAsked = lastAssistant.includes('Which size') && /\bsize \w+\b|\b(XXL|XL|XS|S|M|L)\b/.test(text);
  const wantsExchange = sizeAsked || /exchange|swap|different size|bigger|smaller|larger|another size/.test(lower);
  const wantsCredit = /store credit/.test(lower);
  const wantsRefund = /refund|money back|\breturn\b/.test(lower) || wantsCredit;
  const defective = /defect|damaged|broken|torn|faulty|ripped/.test(lower);
  const choiceAsked = lastAssistant.includes(CHOICE_MARKER);

  if (wantsCancel || wantsExchange || wantsRefund || (choiceAsked && /refund|credit/.test(lower))) {
    const type = wantsCancel ? 'cancel' : wantsExchange ? 'exchange' : wantsCredit ? 'store_credit' : 'refund';

    if (!orderId) {
      const l = call('list_my_orders', {});
      if (lookupFailed(l)) return UNAVAILABLE;
      const orders = ok<{ orders: OrderView[] }>(l)?.orders ?? [];
      if (orders.length === 0) return 'I don\'t see any orders on your account. Which order are you asking about?';
      return `Which order is this about? ${orders.map((o) => `${o.order_id} (${o.lines.map((x) => x.name).join(', ')})`).join('; ')}`;
    }
    const { order, reply } = getOrder(orderId);
    if (!order) return reply!;

    const elig = (line_id: number): Elig | null =>
      ok<Elig>(call('check_eligibility', { order_id: orderId, line_id, action: type, defective }));

    // Cancel works on the whole order.
    if (type === 'cancel') return propose(orderId, order, [], 'cancel');

    const checks = order.lines.map((l) => ({ l, e: elig(l.line_id) }));
    if (checks.some((c) => c.e === null)) return UNAVAILABLE;
    const allowed = checks.filter((c) => c.e!.allowed);
    const denied = checks.filter((c) => !c.e!.allowed);
    const notes = denied.map((c) => explain(c.l.name, orderId, c.e!)).filter((x) => x);

    if (allowed.length === 0) return escalateIfNeeded(denied.map((c) => c.e!), orderId, defective) ?? notes.join(' ');
    if (allowed.length > 1) return `Which item on ${orderId} do you mean: ${allowed.map((c) => c.l.name).join(' or ')}?`;
    const pick = allowed[0]!;

    // Sale item with no exchange in stock: the customer chooses, we never pick.
    if (pick.e!.options.includes('refund') && pick.e!.options.includes('store_credit') && !choiceAsked) {
      return `${pick.l.name} can't be exchanged right now. Would you like a refund or store credit for ${money(pick.e!.amount)}?`;
    }
    const prefix = notes.length ? `${notes.join(' ')} ` : '';
    if (type === 'exchange') {
      const size = /\bsize (\w+)\b/i.exec(text)?.[1] ?? /\b(XXL|XL|XS|S|M|L)\b/.exec(text)?.[1];
      if (!size) return `${prefix}Which size would you like for the ${pick.l.name}?`;
      return prefix + propose(orderId, order, [pick.l.line_id], 'exchange', { new_size: size.toUpperCase(), new_color: pick.l.variant.color });
    }
    return prefix + propose(orderId, order, [pick.l.line_id], type, defective ? { defective: true } : {});
  }

  // ---- question about an order ----
  if (orderId || /where|status|track|order/.test(lower)) {
    if (!orderId) return 'Which order number are you asking about?';
    const { order, reply } = getOrder(orderId);
    if (!order) return reply!;
    const items = order.lines.map((l) => `${l.qty} × ${l.name}`).join(', ');
    const when = order.delivered_at ? ` (delivered ${order.delivered_at})` : '';
    return `Order ${order.order_id} is ${order.status}${when}: ${items}.`;
  }

  return 'I can help with refunds, exchanges, cancellations, and questions about your orders or our policies. What would you like to do?';

  function propose(id: string, order: OrderView, lineIds: number[], type: string, details: object = {}): string {
    const out = call('propose_action', { type, order_id: id, line_ids: lineIds, details });
    if (lookupFailed(out)) return UNAVAILABLE;
    if (!out.ok) return `I couldn't set that up (${out.error.message}).`;
    const p = ok<Proposal & Elig & { details?: Record<string, string> }>(out)!;
    const names = order.lines.filter((l) => type === 'cancel' || lineIds.includes(l.line_id)).map((l) => l.name).join(' and ');
    if (!p.proposed) return explain(names, id, p) || 'I can\'t do that for this order.';
    const via = p.refund_destination ? ` to your original ${p.refund_destination}` : '';
    const ask = ' Reply "yes" to confirm.';
    if (type === 'refund') return `I can refund ${money(p.amount!)} for the ${names} (order ${id})${via}.${ask}`;
    if (type === 'store_credit') return `I can issue ${money(p.amount!)} in store credit for the ${names} (order ${id}).${ask}`;
    if (type === 'cancel') return `I can cancel order ${id} and refund ${money(p.amount!)} (including shipping)${via}.${ask}`;
    const d = (out as { data: { details: Record<string, string> } }).data.details; // propose_action echoes details
    return `I can exchange the ${names} (order ${id}) for size ${d.new_size} in ${d.new_color}, no price difference.${ask}`;
  }

  function escalateIfNeeded(es: Elig[], id: string, isDefective: boolean): string | null {
    const e = es.find((x) => x.reason_code === 'needs_human_review' || (x.reason_code === 'outside_window' && isDefective));
    if (!e) return null;
    const out = call('escalate_to_human', {
      reason_code: e.reason_code === 'needs_human_review' ? 'needs_human_review' : 'late_defect',
      summary: `${e.reason_code} on ${id}`, order_id: id,
    });
    const t = ok<{ ticket_id: string }>(out);
    return t ? `This one needs a human to review, so I've escalated it (ticket ${t.ticket_id}). They'll be in touch.` : 'This needs a human to review; please contact support.';
  }
};

function explain(name: string, orderId: string, e: Elig): string {
  const ex = e.existing_action;
  switch (e.reason_code) {
    case 'not_found': return `I couldn't find order ${orderId} on your account.`;
    case 'already_refunded': case 'already_credited': case 'already_exchanged': case 'already_cancelled':
      return `That's already been handled${ex ? ` on ${ex.date} (ref ${ex.ref})` : ''}: it was already ${e.reason_code.replace('already_', '')}.`;
    case 'not_delivered_yet': return `Order ${orderId} hasn't been delivered yet, so it can't be returned. Once it arrives you can return it within 30 days.`;
    case 'already_shipped': return `Order ${orderId} has already shipped, so it can't be cancelled. You can return it after delivery.`;
    case 'outside_window': return `The ${name} is outside the 30-day return window, so I can't refund it.`;
    case 'sale_exchange_only': return `The ${name} was a sale item, so it can't be refunded, but I can exchange it for a different size or color. Would you like that?`;
    case 'exchange_unavailable': return `The ${name} can't be exchanged right now (nothing suitable in stock). Would you like a ${CHOICE_MARKER}?`;
    case 'needs_human_review': return `That amount needs a human review.`;
    default: return '';
  }
}
