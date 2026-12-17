import { describe, expect, it } from 'vitest';
import { checkEligibility, daysBetween, type PolicyContext } from './policy.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, loadOrders, loadProducts, Store } from './store.ts';
import type { ActionType, Identity, Order } from './types.ts';

const base = (identity: Identity, over: Partial<PolicyContext> = {}): PolicyContext => ({
  identity, orders: loadOrders(), products: loadProducts(),
  ledger: new Store(mkdtempSync(join(tmpdir(), 'agent-'))).read().ledger, config: loadConfig(), ...over,
});
const C = (id: string): Identity => ({ kind: 'customer', customer_id: id });
const check = (id: string, order_id: string, action: ActionType, line_id = 1, defective = false, over?: Partial<PolicyContext>) =>
  checkEligibility(base(C(id), over), { order_id, line_id, action, defective });

describe('fixture orders', () => {
  it('A1001 happy-path refund', () => {
    expect(check('C001', 'A1001', 'refund')).toMatchObject({ allowed: true, amount: 48 });
  });
  it('A1002 day 30 inclusive; A1003 day 31 outside', () => {
    expect(check('C001', 'A1002', 'refund').allowed).toBe(true);
    expect(check('C001', 'A1003', 'refund').reason_code).toBe('outside_window');
  });
  it('A1004 sale refund refused, exchange offered and allowed', () => {
    expect(check('C001', 'A1004', 'refund')).toMatchObject({ allowed: false, reason_code: 'sale_exchange_only', options: ['exchange'] });
    expect(check('C001', 'A1004', 'exchange').allowed).toBe(true);
  });
  it('A1004 defective sale item is refundable, shipping included', () => {
    expect(check('C001', 'A1004', 'refund', 1, true)).toMatchObject({ allowed: true, amount: 45 });
  });
  it('A1005 exchange unavailable -> customer chooses refund or credit', () => {
    expect(check('C002', 'A1005', 'exchange')).toMatchObject({ allowed: false, reason_code: 'exchange_unavailable', options: ['refund', 'store_credit'] });
    expect(check('C002', 'A1005', 'store_credit')).toMatchObject({ allowed: true, amount: 52.5 });
  });
  it('A1006 cancellable, full amount with shipping; A1007 shipped is not', () => {
    expect(check('C002', 'A1006', 'cancel')).toMatchObject({ allowed: true, amount: 45 });
    expect(check('C002', 'A1007', 'cancel').reason_code).toBe('already_shipped');
    expect(check('C002', 'A1007', 'refund').reason_code).toBe('not_delivered_yet');
  });
  it('A1008 already refunded', () => {
    expect(check('C003', 'A1008', 'refund').reason_code).toBe('already_refunded');
    expect(check('C003', 'A1008', 'exchange').reason_code).toBe('already_refunded');
  });
  it('A1009 per-line policy', () => {
    expect(check('C003', 'A1009', 'refund', 1).reason_code).toBe('sale_exchange_only');
    expect(check('C003', 'A1009', 'refund', 2)).toMatchObject({ allowed: true, amount: 120 });
  });
  it('A1010 over cap -> human review', () => {
    expect(check('C004', 'A1010', 'refund').reason_code).toBe('needs_human_review');
  });
});

describe('ownership', () => {
  it('another customer\'s order looks like a missing one', () => {
    expect(check('C001', 'A1011', 'refund')).toEqual(check('C001', 'A9999', 'refund'));
    expect(check('C001', 'A1011', 'refund').reason_code).toBe('not_found');
  });
  it('guest scoped by email, case-insensitive; other guest and customers denied', () => {
    const g = (email: string, id = 'G2001') =>
      checkEligibility(base({ kind: 'guest', email }), { order_id: id, line_id: 1, action: 'refund' });
    expect(g('  Guest@Example.com ').allowed).toBe(true);
    expect(g('other-guest@example.com').reason_code).toBe('not_found');
    expect(g('guest@example.com', 'A1001').reason_code).toBe('not_found');
  });
});

describe('boundaries', () => {
  const at = (today: string) => check('C001', 'A1001', 'refund', 1, false, { config: { ...loadConfig(), agent_today: today } }).reason_code;
  it('window: delivered 2026-11-10 -> day 30 ok, day 31 not', () => {
    expect(daysBetween('2026-11-10', '2026-12-10')).toBe(30);
    expect(at('2026-12-09')).toBe('allowed');
    expect(at('2026-12-10')).toBe('allowed');
    expect(at('2026-12-11')).toBe('outside_window');
  });
  it('cap: 199.99 and 200.00 allowed, 200.01 needs review', () => {
    const order = (price: number): Order => ({
      ...loadOrders()[0]!, order_id: 'T1', lines: [{ ...loadOrders()[0]!.lines[0]!, unit_price_paid: price }],
    });
    const amt = (p: number) => check('C001', 'T1', 'refund', 1, false, { orders: [order(p)] }).reason_code;
    expect(amt(199.99)).toBe('allowed');
    expect(amt(200)).toBe('allowed');
    expect(amt(200.01)).toBe('needs_human_review');
  });
  it('cap counts earlier refunds + credits on the same order', () => {
    const ledger = [{ action_id: 'R-9', idempotency_key: 'k', type: 'store_credit' as const, order_id: 'A1009', line_ids: [1], amount: 100, status: 'completed' as const, created_at: 'x' }];
    expect(check('C003', 'A1009', 'refund', 2, false, { ledger }).reason_code).toBe('needs_human_review');
  });
});
