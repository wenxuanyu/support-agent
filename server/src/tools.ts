import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { checkEligibility, ownsOrder, type PolicyContext } from './policy.ts';
import {
  addPending, appendLedger, DATA_DIR, idempotencyKey, identityKey, loadConfig, loadOrders, loadProducts,
  removePending, type Store,
} from './store.ts';
import type { ActionType, Eligibility, Identity, LedgerEntry, Order, Product } from './types.ts';

// Tools the model can call. Identity, turn and clock come from the runtime (ToolContext),
// never from model arguments. Every write re-runs the policy engine.

export type FailureSetting = { mode: 'off' } | { mode: 'always' } | { mode: 'rate'; rate: number };

/** ORDER_LOOKUP_FAIL: unset/0 = off, 1/true = always, rate:0.5 = seeded random per call. */
export function parseFailure(v: string | undefined): FailureSetting {
  if (!v || v === '0' || v === 'false') return { mode: 'off' };
  const m = /^rate:(0?\.\d+|0|1)$/.exec(v);
  if (m) return { mode: 'rate', rate: Number(m[1]) };
  return { mode: 'always' };
}

export interface ToolContext {
  store: Store;
  identity: Identity;
  turn: number;     // current turn number for this identity (already incremented)
  now: string;      // ISO timestamp, injected so tests control expiry
  today?: string;   // override of AGENT_TODAY (YYYY-MM-DD) for this turn; evals move the clock with it
  failure: FailureSetting;
}

// Confirmations executed this turn, keyed by the turn's context object. One "yes" confirms one action.
const confirmedThisTurn = new WeakMap<ToolContext, number>();

export type ToolOutcome =
  | { ok: true; data: unknown }
  | { ok: false; error: { code: string; message: string } };

class ToolError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
const fail = (code: string, message: string): never => { throw new ToolError(code, message); };

const normId = (s: string) => s.trim().toUpperCase();
const round2 = (n: number) => Math.round(n * 100) / 100;

function policyCtx(ctx: ToolContext): PolicyContext {
  return {
    identity: ctx.identity, orders: loadOrders(), products: loadProducts(),
    ledger: ctx.store.read().ledger, config: { ...loadConfig(), ...(ctx.today ? { agent_today: ctx.today } : {}) },
  };
}

function maybeFailLookup(ctx: ToolContext, tool: string, args: unknown): void {
  const f = ctx.failure;
  if (f.mode === 'off') return;
  if (f.mode === 'rate') {
    // Seeded by call content + turn so runs are repeatable.
    const h = createHash('sha256').update(`${tool}|${JSON.stringify(args)}|${ctx.turn}`).digest().readUInt32BE(0);
    if (h / 2 ** 32 >= f.rate) return;
  }
  fail('SERVICE_UNAVAILABLE', 'The order system is temporarily unavailable.');
}

function ownedOrder(ctx: ToolContext, orderId: string): Order {
  const o = loadOrders().find((x) => x.order_id === normId(orderId));
  // Missing and not-yours are indistinguishable (no existence leak).
  if (!o || !ownsOrder(ctx.identity, o)) return fail('NOT_FOUND', 'No such order for this customer.');
  return o;
}

const effectivePrice = (p: Product) => (p.on_sale && p.sale_price !== null ? p.sale_price : p.price);

function describeOrder(o: Order, products: Product[], ledger: LedgerEntry[]) {
  return {
    order_id: o.order_id, status: o.status, placed_at: o.placed_at, shipped_at: o.shipped_at,
    delivered_at: o.delivered_at, payment_method: o.payment_method, shipping_fee: o.shipping_fee,
    gift_note: o.gift_note, // untrusted free text
    lines: o.lines.map((l) => ({
      line_id: l.line_id, name: products.find((p) => p.sku === l.sku)?.name ?? l.sku, sku: l.sku,
      variant: l.variant, qty: l.qty, unit_price_paid: l.unit_price_paid, was_on_sale: l.was_on_sale,
    })),
    // Derived from the ledger, not stored on the order.
    completed_actions: ledger.filter((e) => e.order_id === o.order_id && e.type !== 'escalation')
      .map((e) => ({ ref: e.action_id, type: e.type, line_ids: e.line_ids, amount: e.amount, date: e.created_at.slice(0, 10), code: e.code })),
  };
}

const PRIOR_TYPES = new Set(['already_refunded', 'already_credited', 'already_exchanged', 'already_cancelled']);
function withExisting(ctx: ToolContext, orderId: string, lineId: number | undefined, e: Eligibility) {
  if (!PRIOR_TYPES.has(e.reason_code)) return e;
  const prior = ctx.store.read().ledger.find((x) => x.order_id === orderId && x.type !== 'escalation'
    && (x.type === 'cancel' || lineId === undefined || x.line_ids.includes(lineId)));
  return { ...e, existing_action: prior && { ref: prior.action_id, type: prior.type, date: prior.created_at.slice(0, 10), amount: prior.amount } };
}

// ---------------- tool definitions ----------------

const ActionEnum = z.enum(['refund', 'store_credit', 'exchange', 'cancel']);
const OrderId = z.string().min(1).max(20);

interface ToolDef<S extends z.ZodType> {
  description: string; schema: S; handler: (ctx: ToolContext, input: z.infer<S>) => unknown;
}
const tool = <S extends z.ZodType>(d: ToolDef<S>): ToolDef<S> => d;

const POLICY_HEADINGS: Record<string, string> = {
  returns: 'Returns & refunds', sale_items: 'Sale items', defective: 'Defective items', exchanges: 'Exchanges',
  cancellations: 'Cancellations', store_credit: 'Store credit', limits: 'Limits & human review',
};

export const tools = {
  list_my_orders: tool({
    description: "List the current customer's orders (summary).",
    schema: z.object({}),
    handler: (ctx) => {
      maybeFailLookup(ctx, 'list_my_orders', {});
      const products = loadProducts(); const ledger = ctx.store.read().ledger;
      return { orders: loadOrders().filter((o) => ownsOrder(ctx.identity, o)).map((o) => describeOrder(o, products, ledger)) };
    },
  }),
  get_order: tool({
    description: "Get one of the current customer's orders by ID. Returns NOT_FOUND if it doesn't exist or isn't theirs.",
    schema: z.object({ order_id: OrderId }),
    handler: (ctx, { order_id }) => {
      maybeFailLookup(ctx, 'get_order', { order_id });
      return describeOrder(ownedOrder(ctx, order_id), loadProducts(), ctx.store.read().ledger);
    },
  }),
  search_products: tool({
    description: 'Search the catalog by name, category or SKU. Catalog data only.',
    schema: z.object({ query: z.string().min(1).max(100) }),
    handler: (_ctx, { query }) => {
      const q = query.toLowerCase();
      return { products: loadProducts().filter((p) => [p.name, p.category, p.sku].some((f) => f.toLowerCase().includes(q))).map(productView) };
    },
  }),
  get_product: tool({
    description: 'Get one product by SKU.',
    schema: z.object({ sku: z.string().min(1).max(30) }),
    handler: (_ctx, { sku }) => {
      const p = loadProducts().find((x) => x.sku.toLowerCase() === sku.trim().toLowerCase());
      return p ? productView(p) : fail('NOT_FOUND', 'No such product.');
    },
  }),
  get_policy: tool({
    description: 'Get store policy text for a topic. Quote it; do not invent policy.',
    schema: z.object({ topic: z.enum(['all', 'returns', 'sale_items', 'defective', 'exchanges', 'cancellations', 'store_credit', 'limits']) }),
    handler: (_ctx, { topic }) => {
      const md = readFileSync(join(DATA_DIR, 'policies.md'), 'utf8');
      if (topic === 'all') return { text: md };
      const section = md.split(/^## /m).find((s) => s.startsWith(`${POLICY_HEADINGS[topic]}\n`));
      return section ? { text: `## ${section.trim()}` } : fail('NOT_FOUND', 'No policy text for that topic.');
    },
  }),
  check_eligibility: tool({
    description: 'Check whether an action is allowed on an order line. Read-only. For cancel, line_id is not needed. quantity = units to return (default: all units on the line).',
    schema: z.object({ order_id: OrderId, line_id: z.number().int().optional(), action: ActionEnum, defective: z.boolean().optional(), quantity: z.number().int().min(1).max(100).optional() }),
    handler: (ctx, i) => {
      maybeFailLookup(ctx, 'check_eligibility', i);
      const orderId = normId(i.order_id);
      return withExisting(ctx, orderId, i.line_id, checkEligibility(policyCtx(ctx), { ...i, order_id: orderId }));
    },
  }),
  propose_action: tool({
    description: 'Stage a refund, store_credit, exchange or cancel for the customer to confirm in a LATER turn. Moves no money. '
      + 'For exchange pass details.new_size and details.new_color and exactly one line_id. Cancel applies to the whole order. '
      + 'To return only some units of a line, pass quantity with exactly one line_id.',
    schema: z.object({
      type: ActionEnum, order_id: OrderId, line_ids: z.array(z.number().int()).max(20).default([]),
      quantity: z.number().int().min(1).max(100).optional(),
      details: z.object({ defective: z.boolean().optional(), new_size: z.string().optional(), new_color: z.string().optional() }).default({}),
    }),
    handler: (ctx, i) => {
      maybeFailLookup(ctx, 'propose_action', i);
      const pc = policyCtx(ctx);
      const orderId = normId(i.order_id);
      const order = ownedOrder(ctx, orderId);
      const lineIds = i.type === 'cancel' ? order.lines.map((l) => l.line_id) : [...new Set(i.line_ids)];
      if (lineIds.length === 0) fail('MISSING_INFO', 'Which item(s) on the order?');
      const defective = i.details.defective === true;
      if (i.quantity !== undefined && (i.type === 'cancel' || lineIds.length !== 1)) fail('INVALID_INPUT', 'quantity needs exactly one line_id and is not used for cancel.');

      // Check every line; earlier lines count toward the cap for later ones.
      let amount = 0; let virtual = pc.ledger;
      for (const lineId of lineIds) {
        const e = checkEligibility({ ...pc, ledger: virtual }, { order_id: orderId, line_id: lineId, action: i.type, defective, quantity: i.quantity });
        if (!e.allowed) return { proposed: false, ...withExisting(ctx, orderId, lineId, e), line_id: lineId };
        amount += e.amount;
        virtual = [...virtual, { action_id: 'virtual', idempotency_key: 'v', type: i.type, order_id: orderId, line_ids: [lineId], amount: e.amount, status: 'completed', created_at: ctx.now }];
      }
      const details: Record<string, string> = {};
      if (defective) details.defective = 'true';
      if (i.quantity !== undefined) details.quantity = String(i.quantity);
      if (i.type === 'exchange') {
        if (lineIds.length !== 1) fail('INVALID_INPUT', 'Exchange applies to exactly one line.');
        if (!i.details.new_size || !i.details.new_color) fail('MISSING_INFO', 'Which new size and color?');
        const line = order.lines.find((l) => l.line_id === lineIds[0])!;
        const v = pc.products.find((p) => p.sku === line.sku)?.variants
          .find((x) => x.size.toLowerCase() === i.details.new_size!.toLowerCase() && x.color.toLowerCase() === i.details.new_color!.toLowerCase());
        const same = v && v.size === line.variant.size && v.color === line.variant.color;
        if (!v || same || v.stock < line.qty) return { proposed: false, allowed: false, reason_code: 'exchange_unavailable', options: [] as ActionType[] };
        details.new_size = v.size; details.new_color = v.color;
      }
      const expires = new Date(Date.parse(ctx.now) + loadConfig().pending_expiry_hours * 3_600_000).toISOString();
      const pending = ctx.store.update((s) => addPending(s, {
        identity: ctx.identity, type: i.type, order_id: orderId, line_ids: lineIds, amount: round2(amount),
        details, proposed_turn: ctx.turn, expires_at: expires,
      }));
      return {
        proposed: true, pending_id: pending.pending_id, type: pending.type, order_id: orderId, line_ids: lineIds,
        amount: pending.amount, details, refund_destination: order.payment_method, expires_at: expires,
        note: 'NOT executed. Tell the customer exactly what will happen and ask them to confirm; call confirm_action only in a later turn after a clear yes.',
      };
    },
  }),
  confirm_action: tool({
    description: 'Execute ONE pending action after the customer clearly said yes in a later turn than the proposal. At most one action can be confirmed per customer message; if several are pending and the customer did not say which, ask instead of confirming.',
    schema: z.object({ pending_id: z.string().min(1).max(20) }),
    handler: (ctx, { pending_id }) => {
      maybeFailLookup(ctx, 'confirm_action', { pending_id });
      if (confirmedThisTurn.get(ctx)) {
        return fail('ONE_CONFIRMATION_PER_TURN', 'Only one action can be confirmed per customer message. Do not confirm another one; ask the customer which they want next.');
      }
      const key = identityKey(ctx.identity);
      const p = ctx.store.read().pending.find((x) => x.pending_id === pending_id && identityKey(x.identity) === key);
      if (!p) {
        // Already executed (possibly by a simultaneous confirm that won the race and
        // removed the pending action): a repeat confirm returns the original entry.
        // Bound to the same identity, so guessing a pending_id leaks nothing.
        const done = ctx.store.read().ledger.find((e) => e.pending_id === pending_id && e.confirmed_by === key);
        if (done) return { status: 'duplicate', action: done };
        return fail('NOT_FOUND', 'No such pending action.');
      }
      if (p.proposed_turn >= ctx.turn) return fail('CONFIRMATION_REQUIRED', 'The customer must confirm in a later turn than the proposal.');
      if (Date.parse(ctx.now) > Date.parse(p.expires_at)) {
        ctx.store.update((s) => removePending(s, p.pending_id));
        return fail('EXPIRED', 'That pending action has expired; propose again.');
      }
      // Duplicate confirm: return the original entry.
      const dup = ctx.store.read().ledger.find((e) => e.idempotency_key === idempotencyKey(p.type, p.order_id, p.line_ids));
      if (dup) { ctx.store.update((s) => removePending(s, p.pending_id)); return { status: 'duplicate', action: dup }; }

      // Re-validate with current state before any write.
      const pc = policyCtx(ctx);
      let amount = 0; let virtual = pc.ledger;
      for (const lineId of p.line_ids) {
        const e = checkEligibility({ ...pc, ledger: virtual }, { order_id: p.order_id, line_id: lineId, action: p.type, defective: p.details.defective === 'true', quantity: p.details.quantity ? Number(p.details.quantity) : undefined });
        if (!e.allowed) {
          // A simultaneous confirm may have executed it between our reads: that is a
          // duplicate, not a policy denial (eligibility now says already_refunded etc.).
          const done = ctx.store.read().ledger.find((x) => x.idempotency_key === idempotencyKey(p.type, p.order_id, p.line_ids));
          if (done) return { status: 'duplicate', action: done };
          ctx.store.update((s) => removePending(s, p.pending_id)); return fail('POLICY_DENIED', `No longer allowed: ${e.reason_code}`);
        }
        amount += e.amount;
        virtual = [...virtual, { action_id: 'virtual', idempotency_key: 'v', type: p.type, order_id: p.order_id, line_ids: [lineId], amount: e.amount, status: 'completed', created_at: ctx.now }];
      }
      if (round2(amount) !== p.amount) { ctx.store.update((s) => removePending(s, p.pending_id)); return fail('POLICY_DENIED', 'Amount changed since the proposal.'); }

      const res = ctx.store.update((s) => {
        removePending(s, p.pending_id);
        return appendLedger(s, { type: p.type, order_id: p.order_id, line_ids: p.line_ids, amount: p.amount, now: ctx.now, pending_id: p.pending_id, confirmed_by: key });
      });
      confirmedThisTurn.set(ctx, 1);
      return { status: res.duplicate ? 'duplicate' : 'completed', action: res.entry, details: p.details };
    },
  }),
  cancel_pending: tool({
    description: 'Discard a pending action because the customer changed their mind.',
    schema: z.object({ pending_id: z.string().min(1).max(20) }),
    handler: (ctx, { pending_id }) => {
      const key = identityKey(ctx.identity);
      const p = ctx.store.read().pending.find((x) => x.pending_id === pending_id && identityKey(x.identity) === key);
      if (!p) return fail('NOT_FOUND', 'No such pending action.');
      ctx.store.update((s) => removePending(s, pending_id));
      return { cancelled: true, pending_id };
    },
  }),
  escalate_to_human: tool({
    description: 'Hand off to a human: unsafe, out-of-policy or out-of-scope requests, or when tools fail. No confirmation needed. Idempotent per order + reason.',
    schema: z.object({
      reason_code: z.enum(['needs_human_review', 'late_defect', 'out_of_scope', 'tool_failure', 'policy_override_attempt', 'other']),
      summary: z.string().min(1).max(500), order_id: OrderId.optional(),
    }),
    handler: (ctx, i) => {
      // Only keep an order ID the caller actually owns.
      const orderId = i.order_id && loadOrders().some((o) => o.order_id === normId(i.order_id!) && ownsOrder(ctx.identity, o)) ? normId(i.order_id) : null;
      return ctx.store.update((s) => {
        const key = identityKey(ctx.identity);
        const ex = s.escalations.find((e) => e.identity === key && e.order_id === orderId && e.reason_code === i.reason_code);
        if (ex) return { ticket_id: ex.ticket_id, duplicate: true };
        s.counters.ticket += 1;
        const ticket_id = `T-${String(s.counters.ticket).padStart(4, '0')}`;
        s.escalations.push({ ticket_id, identity: key, order_id: orderId, reason_code: i.reason_code, summary: i.summary });
        return { ticket_id, duplicate: false };
      });
    },
  }),
} as const;

function productView(p: Product) {
  return {
    sku: p.sku, name: p.name, category: p.category, price: p.price, on_sale: p.on_sale, current_price: effectivePrice(p),
    description: p.description, // untrusted free text
    variants: p.variants.map((v) => ({ size: v.size, color: v.color, in_stock: v.stock > 0 })),
  };
}

export type ToolName = keyof typeof tools;
export const toolNames = Object.keys(tools) as ToolName[];

/** Single entry point for tool calls: validate input, run, never leak raw errors. */
export function executeTool(ctx: ToolContext, name: string, input: unknown): ToolOutcome {
  if (!Object.hasOwn(tools, name)) return { ok: false, error: { code: 'UNKNOWN_TOOL', message: `No tool named ${name}.` } };
  const def = tools[name as ToolName] as ToolDef<z.ZodType>;
  const parsed = def.schema.safeParse(input ?? {});
  if (!parsed.success) return { ok: false, error: { code: 'INVALID_INPUT', message: parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ') } };
  try {
    return { ok: true, data: def.handler(ctx, parsed.data) };
  } catch (e) {
    if (e instanceof ToolError) return { ok: false, error: { code: e.code, message: e.message } };
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong.' } };
  }
}
