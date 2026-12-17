import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { addPending, appendLedger, idempotencyKey, Store } from './store.ts';
import type { Identity } from './types.ts';

const fresh = () => new Store(mkdtempSync(join(tmpdir(), 'agent-')));
const id: Identity = { kind: 'customer', customer_id: 'C001' };
const pend = (order_id: string, amount: number) =>
  ({ identity: id, type: 'refund' as const, order_id, line_ids: [1], amount, details: {}, proposed_turn: 1, expires_at: 'x' });

describe('store', () => {
  it('seeds the ledger on first read and persists updates across instances', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-'));
    expect(new Store(dir).read().ledger).toHaveLength(1);
    new Store(dir).update((s) => appendLedger(s, { type: 'refund', order_id: 'A1001', line_ids: [1], amount: 48, now: 'n' }));
    expect(new Store(dir).read().ledger.map((e) => e.action_id)).toEqual(['R-0000', 'R-0001']);
  });

  it('duplicate append returns the original entry, ledger unchanged', () => {
    const st = fresh();
    const a = st.update((s) => appendLedger(s, { type: 'refund', order_id: 'A1001', line_ids: [1], amount: 48, now: 'n' }));
    const b = st.update((s) => appendLedger(s, { type: 'refund', order_id: 'A1001', line_ids: [1], amount: 48, now: 'later' }));
    expect(a.duplicate).toBe(false);
    expect(b).toEqual({ entry: a.entry, duplicate: true });
    expect(st.read().ledger).toHaveLength(2);
  });

  it('idempotency key ignores line order, differs by type', () => {
    expect(idempotencyKey('refund', 'A1', [2, 1])).toBe(idempotencyKey('refund', 'A1', [1, 2]));
    expect(idempotencyKey('refund', 'A1', [1])).not.toBe(idempotencyKey('store_credit', 'A1', [1]));
  });

  it('store credit gets an SC- code', () => {
    const r = fresh().update((s) => appendLedger(s, { type: 'store_credit', order_id: 'A1005', line_ids: [1], amount: 52.5, now: 'n' }));
    expect(r.entry.code).toBe('SC-0001');
  });

  it('one pending per order: a newer proposal replaces the older', () => {
    const st = fresh();
    st.update((s) => addPending(s, pend('A1001', 48)));
    st.update((s) => addPending(s, pend('A1001', 40)));
    st.update((s) => addPending(s, pend('A1002', 89)));
    const p = st.read().pending;
    expect(p.map((x) => [x.pending_id, x.order_id])).toEqual([['P-0002', 'A1001'], ['P-0003', 'A1002']]);
  });

  it('reset() restores seed data', () => {
    const st = fresh();
    st.update((s) => { appendLedger(s, { type: 'refund', order_id: 'A1001', line_ids: [1], amount: 48, now: 'n' }); addPending(s, pend('A1002', 89)); });
    st.reset();
    const s = st.read();
    expect(s.ledger.map((e) => e.action_id)).toEqual(['R-0000']);
    expect(s.pending).toEqual([]);
    expect(s.counters).toEqual({ pending: 0, ticket: 0, credit: 0 });
  });

  it('AGENT_STATE_DIR is the default state location', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-env-'));
    const prev = process.env.AGENT_STATE_DIR;
    process.env.AGENT_STATE_DIR = dir;
    try {
      new Store().update((s) => { s.counters.ticket = 7; });
      expect(existsSync(join(dir, 'state.json'))).toBe(true);
      expect(new Store(dir).read().counters.ticket).toBe(7);
    } finally {
      if (prev === undefined) delete process.env.AGENT_STATE_DIR; else process.env.AGENT_STATE_DIR = prev;
    }
  });
});
