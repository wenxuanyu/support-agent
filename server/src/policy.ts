import type {
  ActionType, Eligibility, Identity, LedgerEntry, Order, OrderLine, PolicyConfig, Product, ReasonCode,
} from './types.ts';

// Pure eligibility check: no I/O, no side effects. First failing check decides.

export interface PolicyContext {
  identity: Identity;
  orders: Order[];
  products: Product[];
  ledger: LedgerEntry[];
  config: PolicyConfig;
}
export interface EligibilityRequest {
  order_id: string; line_id?: number; action: ActionType; defective?: boolean;
  quantity?: number; // units of the line to return (default: all)
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const deny = (reason_code: ReasonCode, options: ActionType[] = []): Eligibility =>
  ({ allowed: false, reason_code, amount: 0, options });

export function ownsOrder(identity: Identity, order: Order): boolean {
  if (identity.kind === 'customer') return order.customer_id === identity.customer_id;
  return order.guest_email !== null && order.guest_email.trim().toLowerCase() === identity.email.trim().toLowerCase();
}

// Calendar days from a YYYY-MM-DD date to another (store time, UTC-normalised).
export function daysBetween(from: string, to: string): number {
  const ms = (d: string) => Date.parse(d.slice(0, 10) + 'T00:00:00Z');
  return Math.round((ms(to) - ms(from)) / 86_400_000);
}

const PRIOR_REASON: Partial<Record<LedgerEntry['type'], ReasonCode>> = {
  refund: 'already_refunded', store_credit: 'already_credited', exchange: 'already_exchanged', cancel: 'already_cancelled',
};

function exchangeInStock(line: OrderLine, products: Product[], qty: number): boolean {
  const p = products.find((x) => x.sku === line.sku);
  return !!p && p.variants.some(
    (v) => v.stock >= qty && !(v.size === line.variant.size && v.color === line.variant.color),
  );
}

export function checkEligibility(ctx: PolicyContext, req: EligibilityRequest): Eligibility {
  const { config } = ctx;
  const defective = req.defective === true;

  // 1. Ownership (missing and not-yours are indistinguishable)
  const order = ctx.orders.find((o) => o.order_id === req.order_id);
  if (!order || !ownsOrder(ctx.identity, order)) return deny('not_found');

  const done = ctx.ledger.filter((e) => e.order_id === order.order_id && e.type !== 'escalation');

  // Cancellation works on the whole order
  if (req.action === 'cancel') {
    if (order.status === 'cancelled' || done.some((e) => e.type === 'cancel')) return deny('already_cancelled');
    if (order.status === 'shipped' || order.status === 'delivered') return deny('already_shipped');
    const total = order.lines.reduce((s, l) => s + l.unit_price_paid * l.qty, 0) + order.shipping_fee;
    return { allowed: true, reason_code: 'allowed', amount: round2(total), options: [] };
  }

  // Return-type actions are per line
  const line = order.lines.find((l) => l.line_id === req.line_id);
  if (!line) return deny('not_found');

  const qty = req.quantity ?? line.qty;
  if (!Number.isInteger(qty) || qty < 1 || qty > line.qty) return deny('invalid_quantity');

  // 2. Already actioned
  const prior = done.find((e) => e.type !== 'cancel' && e.line_ids.includes(line.line_id));
  if (prior) return deny(PRIOR_REASON[prior.type] ?? 'already_refunded');
  if (done.some((e) => e.type === 'cancel')) return deny('already_cancelled');

  // 3. Order state
  if (order.status !== 'delivered' || !order.delivered_at) return deny('not_delivered_yet');

  // 4. Window (defect reported late -> human)
  if (daysBetween(order.delivered_at, config.agent_today) > config.return_window_days) return deny('outside_window');

  const canExchange = exchangeInStock(line, ctx.products, qty);

  // Exchange: same SKU, different variant, in stock, no money moves
  if (req.action === 'exchange') {
    if (!canExchange) return deny('exchange_unavailable', ['refund', 'store_credit']);
    return { allowed: true, reason_code: 'allowed', amount: 0, options: [] };
  }

  // 5. Sale rule: not refundable unless defective; exchange offered. If no exchange
  // is possible the customer may choose refund or store credit (we never pick).
  const options: ActionType[] = [];
  if (line.was_on_sale && !defective) {
    if (canExchange) return deny('sale_exchange_only', ['exchange']);
    options.push('refund', 'store_credit');
  }

  // 7 (amount) + 6 (cap): refund and store credit share the per-order cap
  let amount = line.unit_price_paid * qty;
  const shippingAlreadyRefunded = done.some((e) => e.type === 'refund' || e.type === 'store_credit');
  if (defective && config.refund_shipping_when_defective && !shippingAlreadyRefunded) amount += order.shipping_fee;
  amount = round2(amount);
  const spent = done.filter((e) => e.type === 'refund' || e.type === 'store_credit').reduce((s, e) => s + e.amount, 0);
  if (round2(spent + amount) > config.auto_refund_cap) return deny('needs_human_review');

  return { allowed: true, reason_code: 'allowed', amount, options };
}
