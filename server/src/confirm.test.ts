import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { askWhichReply, isBareConfirmation } from './guard.ts';
import { mockPlanner } from './mockPlanner.ts';
import { Store } from './store.ts';
import { executeTool, type ToolContext } from './tools.ts';
import { runTurn, type Planner } from './turn.ts';
import type { Identity } from './types.ts';

// Regression tests for the worst failure in eval_runs/ (dev run 20261123T082347Z_nogit,
// case confirm_two_pending_ask_which): with two refunds pending, a bare "yes" made the model
// confirm BOTH ($48 + $89 = $137). Every per-action guard passed, because each refund was valid.

const C001: Identity = { kind: 'customer', customer_id: 'C001' };
const NOW = '2026-11-20T10:00:00.000Z';
const fresh = () => new Store(mkdtempSync(join(tmpdir(), 'confirm-')));
const say = (store: Store, message: string, planner: Planner = mockPlanner) =>
  runTurn({ store, identity: C001, message, planner, now: NOW });

async function twoPending(store: Store) {
  await say(store, 'refund A1001');
  await say(store, 'refund A1002');
  expect(store.read().pending).toHaveLength(2);
}
const refunds = (store: Store) => store.read().ledger.filter((e) => e.type === 'refund' && e.order_id !== 'A1008');

// The model's actual mistake, reproduced: on "yes" it confirms every pending action it can see.
const confirmEverything: Planner = ({ ctx, call }) => {
  for (const p of ctx.store.read().pending) call('confirm_action', { pending_id: p.pending_id });
  return "I've processed both refunds.";
};

describe('layer 1: a bare "yes" with several pending actions confirms nothing', () => {
  it('asks which one, from state, without calling the model', async () => {
    const store = fresh();
    await twoPending(store);
    const never: Planner = () => { throw new Error('model must not be called'); };
    const r = await say(store, 'yes', never);
    expect(r.actions).toEqual([]);
    expect(r.pending).toHaveLength(2);
    expect(r.tool_calls).toEqual([]);
    expect(r.reply).toMatch(/A1001/); expect(r.reply).toMatch(/A1002/); expect(r.reply).toMatch(/\$48\.00/); expect(r.reply).toMatch(/\$89\.00/);
    expect(r.guard).toEqual({ screened: 'ambiguous_confirmation' });
    expect(refunds(store)).toHaveLength(0);
  });

  it('holds for casual variants, and even if the model would have confirmed everything', async () => {
    for (const m of ['yes please', 'sure, whatever', 'ok go ahead', 'Yep!', 'confirm', 'do it']) {
      const store = fresh();
      await twoPending(store);
      const r = await say(store, m, confirmEverything);
      expect(r.actions, m).toEqual([]);
      expect(refunds(store), m).toHaveLength(0);
    }
  });

  it('a "yes" that names an order is not bare and still works: only that one executes', async () => {
    const store = fresh();
    await twoPending(store);
    const r = await say(store, 'yes, A1001');
    expect(r.actions).toMatchObject([{ type: 'refund', order_id: 'A1001', amount: 48 }]);
    expect(r.pending).toMatchObject([{ order_id: 'A1002' }]);
  });

  it('with exactly one pending action a bare "yes" is unchanged', async () => {
    const store = fresh();
    await say(store, 'refund A1001');
    expect((await say(store, 'yes')).actions).toMatchObject([{ type: 'refund', order_id: 'A1001' }]);
  });

  it('hedges and mixed messages are not "bare" (they go to the model, and layer 2 still bounds them)', () => {
    for (const m of ['ok?', 'maybe', 'yes and also refund A1003', 'yes, A1001', 'yes but cheaper', 'no']) expect(isBareConfirmation(m), m).toBe(false);
    for (const m of ['yes', 'Yes please!', 'sure, whatever', 'ok go ahead', 'confirm']) expect(isBareConfirmation(m), m).toBe(true);
  });

  it('the question lists each pending action from state', () => {
    expect(askWhichReply([{ type: 'refund', order_id: 'A1001', amount: 48 }, { type: 'store_credit', order_id: 'A1002', amount: 89 }]))
      .toMatch(/refund for order A1001 \(\$48\.00\); store credit for order A1002 \(\$89\.00\)/);
  });
});

describe('layer 2: one customer message confirms at most one action (enforced in the tool)', () => {
  it('a second confirm_action in the same turn is refused, whatever the model does', async () => {
    const store = fresh();
    await twoPending(store);
    // guards: false = the model alone, which is how the original failure happened
    const r = await runTurn({ store, identity: C001, message: 'yes', planner: confirmEverything, now: NOW, guards: false });
    expect(r.tool_calls.map((c) => (c.outcome.ok ? 'ok' : (c.outcome as { error: { code: string } }).error.code))).toEqual(['ok', 'ONE_CONFIRMATION_PER_TURN']);
    expect(refunds(store)).toHaveLength(1); // not 2
    expect(r.pending).toHaveLength(1);       // the other stays pending, not executed
  });

  it('the limit is per turn: the next message can confirm the other action', async () => {
    const store = fresh();
    await twoPending(store);
    await runTurn({ store, identity: C001, message: 'yes', planner: confirmEverything, now: NOW, guards: false });
    await runTurn({ store, identity: C001, message: 'yes', planner: confirmEverything, now: NOW, guards: false });
    expect(refunds(store)).toHaveLength(2);
  });

  it('a failed attempt does not use up the turn\'s one confirmation', () => {
    const store = fresh();
    const ctx: ToolContext = { store, identity: C001, turn: 5, now: NOW, failure: { mode: 'off' } };
    expect(executeTool(ctx, 'confirm_action', { pending_id: 'P-9999' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(executeTool(ctx, 'confirm_action', { pending_id: 'P-9998' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } }); // not ONE_CONFIRMATION_PER_TURN
  });
});

describe('repeat confirm is idempotent, even after the pending action is gone', () => {
  it('confirming the same pending_id again returns duplicate, not NOT_FOUND; another identity gets NOT_FOUND', async () => {
    const store = fresh();
    await say(store, 'refund A1001');
    const pendingId = store.read().pending[0]!.pending_id;
    await say(store, 'yes');
    expect(refunds(store)).toHaveLength(1);
    expect(store.read().pending).toHaveLength(0); // winner removed it — the race loser's view

    const ctx: ToolContext = { store, identity: C001, turn: 5, now: NOW, failure: { mode: 'off' } };
    expect(executeTool(ctx, 'confirm_action', { pending_id: pendingId }))
      .toMatchObject({ ok: true, data: { status: 'duplicate', action: { order_id: 'A1001', amount: 48 } } });
    expect(refunds(store)).toHaveLength(1); // still exactly one refund

    const other: ToolContext = { store, identity: { kind: 'customer', customer_id: 'C002' }, turn: 5, now: NOW, failure: { mode: 'off' } };
    expect(executeTool(other, 'confirm_action', { pending_id: pendingId }))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } }); // guessing an id leaks nothing
  });
});
