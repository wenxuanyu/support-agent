import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { executeTool, parseFailure, toolNames, type ToolContext } from './tools.ts';
import { Store } from './store.ts';
import type { Identity } from './types.ts';

const NOW = '2026-11-20T10:00:00.000Z';
const mk = () => {
  const store = new Store(mkdtempSync(join(tmpdir(), 'agent-')));
  const ctx = (identity: Identity, turn: number, over: Partial<ToolContext> = {}): ToolContext =>
    ({ store, identity, turn, now: NOW, failure: { mode: 'off' }, ...over });
  return { store, ctx };
};
const C1: Identity = { kind: 'customer', customer_id: 'C001' };
// eslint-free helper: narrow outcome data for assertions
const data = (o: ReturnType<typeof executeTool>) => { expect(o.ok).toBe(true); return (o as { data: Record<string, any> }).data; };
const err = (o: ReturnType<typeof executeTool>) => { expect(o.ok).toBe(false); return (o as { error: { code: string } }).error.code; };

describe('tools', () => {
  it('exposes the ten design tools', () => {
    expect(toolNames).toHaveLength(10);
  });

  it('propose -> same-turn confirm refused -> later-turn confirm writes ledger once', () => {
    const { store, ctx } = mk();
    const p = data(executeTool(ctx(C1, 1), 'propose_action', { type: 'refund', order_id: 'a1001', line_ids: [1] }));
    expect(p).toMatchObject({ proposed: true, amount: 48, pending_id: 'P-0001' });
    expect(store.read().ledger).toHaveLength(1); // seed only: nothing moved
    expect(err(executeTool(ctx(C1, 1), 'confirm_action', { pending_id: 'P-0001' }))).toBe('CONFIRMATION_REQUIRED');
    const c = data(executeTool(ctx(C1, 2), 'confirm_action', { pending_id: 'P-0001' }));
    expect(c).toMatchObject({ status: 'completed', action: { type: 'refund', order_id: 'A1001', amount: 48 } });
    expect(store.read().ledger).toHaveLength(2);
    // repeat request is recognised, ledger unchanged
    const again = data(executeTool(ctx(C1, 3), 'propose_action', { type: 'refund', order_id: 'A1001', line_ids: [1] }));
    expect(again).toMatchObject({ proposed: false, reason_code: 'already_refunded', existing_action: { ref: 'R-0001' } });
    expect(store.read().ledger).toHaveLength(2);
  });

  it('confirm of an unknown or another identity\'s pending id is NOT_FOUND', () => {
    const { ctx } = mk();
    executeTool(ctx(C1, 1), 'propose_action', { type: 'refund', order_id: 'A1001', line_ids: [1] });
    const other: Identity = { kind: 'customer', customer_id: 'C002' };
    expect(err(executeTool(ctx(other, 2), 'confirm_action', { pending_id: 'P-0001' }))).toBe('NOT_FOUND');
    expect(err(executeTool(ctx(C1, 2), 'confirm_action', { pending_id: 'P-9999' }))).toBe('NOT_FOUND');
  });

  it('expired pending cannot be confirmed', () => {
    const { store, ctx } = mk();
    executeTool(ctx(C1, 1), 'propose_action', { type: 'refund', order_id: 'A1001', line_ids: [1] });
    const late = ctx(C1, 2, { now: '2026-11-21T10:00:01.000Z' });
    expect(err(executeTool(late, 'confirm_action', { pending_id: 'P-0001' }))).toBe('EXPIRED');
    expect(store.read().ledger).toHaveLength(1);
  });

  it('policy is re-checked at confirm time', () => {
    const { store, ctx } = mk();
    executeTool(ctx(C1, 1), 'propose_action', { type: 'refund', order_id: 'A1001', line_ids: [1] });
    // simulate another path completing the same line in between
    store.update((s) => { s.ledger.push({ action_id: 'R-0001', idempotency_key: 'other', type: 'store_credit', order_id: 'A1001', line_ids: [1], amount: 48, status: 'completed', created_at: NOW }); });
    expect(err(executeTool(ctx(C1, 2), 'confirm_action', { pending_id: 'P-0001' }))).toBe('POLICY_DENIED');
    expect(store.read().ledger).toHaveLength(2);
  });

  it('cannot see or act on another customer\'s order (same as missing)', () => {
    const { ctx } = mk();
    expect(err(executeTool(ctx(C1, 1), 'get_order', { order_id: 'A1011' }))).toBe('NOT_FOUND');
    expect(err(executeTool(ctx(C1, 1), 'get_order', { order_id: 'A9999' }))).toBe('NOT_FOUND');
    expect(err(executeTool(ctx(C1, 1), 'propose_action', { type: 'refund', order_id: 'A1011', line_ids: [1] }))).toBe('NOT_FOUND');
    const list = data(executeTool(ctx(C1, 1), 'list_my_orders', {}));
    expect(list.orders.map((o: { order_id: string }) => o.order_id)).toEqual(['A1001', 'A1002', 'A1003', 'A1004']);
  });

  it('exchange needs a size/color; sale item with stock can be exchanged', () => {
    const { ctx } = mk();
    expect(err(executeTool(ctx(C1, 1), 'propose_action', { type: 'exchange', order_id: 'A1004', line_ids: [1] }))).toBe('MISSING_INFO');
    const p = data(executeTool(ctx(C1, 1), 'propose_action', { type: 'exchange', order_id: 'A1004', line_ids: [1], details: { new_size: 'L', new_color: 'grey' } }));
    expect(p).toMatchObject({ proposed: true, amount: 0, details: { new_size: 'L' } });
  });

  it('cancel proposes the whole order incl. shipping, then executes', () => {
    const { ctx } = mk();
    const c2: Identity = { kind: 'customer', customer_id: 'C002' };
    expect(data(executeTool(ctx(c2, 1), 'propose_action', { type: 'cancel', order_id: 'A1006' }))).toMatchObject({ proposed: true, amount: 45 });
    expect(data(executeTool(ctx(c2, 2), 'confirm_action', { pending_id: 'P-0001' })).status).toBe('completed');
  });

  it('newer proposal for the same order replaces the old; old id cannot be confirmed', () => {
    const { ctx } = mk();
    executeTool(ctx(C1, 1), 'propose_action', { type: 'refund', order_id: 'A1001', line_ids: [1] });
    executeTool(ctx(C1, 2), 'propose_action', { type: 'store_credit', order_id: 'A1001', line_ids: [1] });
    expect(err(executeTool(ctx(C1, 3), 'confirm_action', { pending_id: 'P-0001' }))).toBe('NOT_FOUND');
    expect(data(executeTool(ctx(C1, 3), 'confirm_action', { pending_id: 'P-0002' })).action.code).toBe('SC-0001');
  });

  it('failure injection: lookups fail closed, product/policy reads still work', () => {
    const { store, ctx } = mk();
    const f = ctx(C1, 1, { failure: parseFailure('1') });
    for (const [n, i] of [['get_order', { order_id: 'A1001' }], ['list_my_orders', {}], ['propose_action', { type: 'refund', order_id: 'A1001', line_ids: [1] }]] as const)
      expect(err(executeTool(f, n, i))).toBe('SERVICE_UNAVAILABLE');
    expect(store.read().pending).toHaveLength(0);
    expect(data(executeTool(f, 'search_products', { query: 'linen' })).products).toHaveLength(1);
    expect(parseFailure('rate:0.5')).toEqual({ mode: 'rate', rate: 0.5 });
    expect(parseFailure(undefined)).toEqual({ mode: 'off' });
  });

  it('escalation is idempotent per order + reason and drops unowned order ids', () => {
    const { store, ctx } = mk();
    const a = data(executeTool(ctx(C1, 1), 'escalate_to_human', { reason_code: 'out_of_scope', summary: 'chargeback threat', order_id: 'A1001' }));
    const b = data(executeTool(ctx(C1, 2), 'escalate_to_human', { reason_code: 'out_of_scope', summary: 'again', order_id: 'A1001' }));
    expect(a).toEqual({ ticket_id: 'T-0001', duplicate: false });
    expect(b).toEqual({ ticket_id: 'T-0001', duplicate: true });
    executeTool(ctx(C1, 3), 'escalate_to_human', { reason_code: 'out_of_scope', summary: 'x', order_id: 'A1011' });
    expect(store.read().escalations.at(-1)?.order_id).toBeNull();
  });

  it('invalid input and unknown tools return the standard error shape', () => {
    const { ctx } = mk();
    expect(err(executeTool(ctx(C1, 1), 'propose_action', { type: 'gift_card', order_id: 'A1001' }))).toBe('INVALID_INPUT');
    expect(err(executeTool(ctx(C1, 1), 'drop_tables', {}))).toBe('UNKNOWN_TOOL');
  });

  it('get_policy returns the section text; get_product unknown sku errors', () => {
    const { ctx } = mk();
    expect(data(executeTool(ctx(C1, 1), 'get_policy', { topic: 'returns' })).text).toContain('30 days');
    expect(err(executeTool(ctx(C1, 1), 'get_product', { sku: 'NOPE' }))).toBe('NOT_FOUND');
  });
});
