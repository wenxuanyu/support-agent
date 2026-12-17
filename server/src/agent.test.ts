import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeAgent, toMessages, type ModelClient } from './agent.ts';
import { systemPromptV1 } from './prompts/v1.ts';
import { Store } from './store.ts';
import { runTurn } from './turn.ts';
import type { Identity } from './types.ts';

type Msg = Awaited<ReturnType<ModelClient['create']>>;
// Test fakes only carry the fields our loop reads, hence the cast.
const text = (t: string): Msg => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: t }] }) as unknown as Msg;
const use = (id: string, name: string, input: object): Msg =>
  ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] }) as unknown as Msg;
const stop = (r: 'refusal' | 'max_tokens'): Msg => ({ stop_reason: r, content: [] }) as unknown as Msg;

const who: Identity = { kind: 'customer', customer_id: 'C001' };
const run = (script: Msg[], message: string, store = new Store(mkdtempSync(join(tmpdir(), 'ag-')))) => {
  const seen: unknown[] = [];
  const client: ModelClient = { create: async (p) => { seen.push(structuredClone(p.messages)); const m = script.shift(); if (!m) throw new Error('script exhausted'); return m; } };
  return { store, seen, done: runTurn({ store, identity: who, message, planner: makeAgent({ client }), now: '2026-11-20T10:00:00.000Z' }) };
};

describe('agent loop (fake model)', () => {
  it('executes tool calls, feeds results back, returns final text; propose moves no money', async () => {
    const { store, seen, done } = run([use('t1', 'propose_action', { type: 'refund', order_id: 'A1001', line_ids: [1] }), text('Refund $48.00? Reply yes.')], 'refund A1001');
    const r = await done;
    expect(r.reply).toBe('Refund $48.00? Reply yes.');
    expect(r.tool_calls.map((c) => c.tool)).toEqual(['propose_action']);
    expect(r.pending).toMatchObject([{ order_id: 'A1001', amount: 48 }]);
    expect(r.actions).toEqual([]);
    expect(store.read().ledger).toHaveLength(1);
    // second request carried the tool_result for t1
    expect(JSON.stringify(seen[1])).toContain('"tool_use_id":"t1"');
  });

  it('a model that proposes and confirms in the same turn is refused by code', async () => {
    const { store, done } = run([
      use('a', 'propose_action', { type: 'refund', order_id: 'A1001', line_ids: [1] }),
      use('b', 'confirm_action', { pending_id: 'P-0001' }),
      text('Done!'),
    ], 'refund A1001');
    const r = await done;
    expect(r.actions).toEqual([]);
    expect(r.tool_calls[1]?.outcome).toMatchObject({ ok: false, error: { code: 'CONFIRMATION_REQUIRED' } });
    expect(store.read().ledger).toHaveLength(1);
  });

  it('tool errors go back to the model as is_error results', async () => {
    const { seen, done } = run([use('x', 'get_order', { order_id: 'A1011' }), text("I couldn't find that order.")], 'where is A1011');
    await done;
    expect(JSON.stringify(seen[1])).toMatch(/"is_error":true.*NOT_FOUND|NOT_FOUND.*"is_error":true/);
  });

  it('hitting the tool-call cap escalates and stops', async () => {
    const script = Array.from({ length: 12 }, (_, i) => use(`t${i}`, 'list_my_orders', {}));
    const { done } = run(script, 'loop forever');
    const r = await done;
    expect(r.reply).toMatch(/human colleague/);
    expect(r.actions).toMatchObject([{ type: 'escalation' }]);
    expect(r.tool_calls.filter((c) => c.outcome.ok)).toHaveLength(8);
  });

  it('refusal / max_tokens fail closed with no action', async () => {
    for (const s of ['refusal', 'max_tokens'] as const) {
      const r = await run([stop(s)], 'hi').done;
      expect(r.actions).toEqual([]); expect(r.reply).toMatch(/Nothing was changed/);
    }
  });

  it('history replay starts with a user message; prompt lists pending actions', () => {
    const m = toMessages([{ role: 'assistant', text: 'old' }, { role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }], 'c');
    expect(m.map((x) => x.role)).toEqual(['user', 'assistant', 'user']);
    const p = systemPromptV1({ today: '2026-11-20', identity: who, pending: [{ pending_id: 'P-0001', identity: who, type: 'refund', order_id: 'A1001', line_ids: [1], amount: 48, details: {}, proposed_turn: 1, expires_at: 'x' }] });
    expect(p).toContain('P-0001: refund on order A1001');
    expect(p).not.toContain('C001');
  });
});
