import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { mockPlanner } from './mockPlanner.ts';
import { checkEligibility } from './policy.ts';
import { loadConfig, loadOrders, loadProducts, StateCorruptError, Store } from './store.ts';
import { executeTool, type ToolContext } from './tools.ts';
import { runTurn, TurnFailure, type Planner } from './turn.ts';
import type { Identity } from './types.ts';

const run = promisify(execFile);
const C = (id: string): Identity => ({ kind: 'customer', customer_id: id });
const mkDir = () => mkdtempSync(join(tmpdir(), 'edge-'));
const NOW = '2026-11-20T10:00:00.000Z';
const ctx = (store: Store, identity: Identity, turn: number, over: Partial<ToolContext> = {}): ToolContext =>
  ({ store, identity, turn, now: NOW, failure: { mode: 'off' }, ...over });
// tool outputs are plain JSON; tests read them loosely
const data = (o: ReturnType<typeof executeTool>) => (o as { data: Record<string, any> }).data;
const code = (o: ReturnType<typeof executeTool>) => (o as { error: { code: string } }).error.code;

const policy = (identity: Identity, orderId: string, req: object, today?: string, ledger = new Store(mkDir()).read().ledger) =>
  checkEligibility(
    { identity, orders: loadOrders(), products: loadProducts(), ledger, config: { ...loadConfig(), ...(today ? { agent_today: today } : {}) } },
    { order_id: orderId, line_id: 1, action: 'refund', ...req },
  );

describe('quantity (partial returns)', () => {
  it('returns 2 of 3 at $19.99 = $39.98 (no float drift)', () => {
    expect(policy(C('C004'), 'A1012', { quantity: 2 })).toMatchObject({ allowed: true, amount: 39.98 });
    expect(policy(C('C004'), 'A1012', {})).toMatchObject({ allowed: true, amount: 59.97 });
  });
  it('rejects 0, too many, and fractional quantities', () => {
    for (const quantity of [0, 4, 1.5, -1]) expect(policy(C('C004'), 'A1012', { quantity }).reason_code).toBe('invalid_quantity');
  });
  it('propose/confirm carries the quantity; the rest of the line is then not returnable (documented limit)', () => {
    const st = new Store(mkDir());
    const p = data(executeTool(ctx(st, C('C004'), 1), 'propose_action', { type: 'refund', order_id: 'A1012', line_ids: [1], quantity: 2 }));
    expect(p).toMatchObject({ proposed: true, amount: 39.98, details: { quantity: '2' } });
    expect(data(executeTool(ctx(st, C('C004'), 2), 'confirm_action', { pending_id: p.pending_id })).action.amount).toBe(39.98);
    expect(policy(C('C004'), 'A1012', { quantity: 1 }, undefined, st.read().ledger).reason_code).toBe('already_refunded');
  });
  it('quantity needs exactly one line', () => {
    const st = new Store(mkDir());
    expect(code(executeTool(ctx(st, C('C004'), 1), 'propose_action', { type: 'refund', order_id: 'A1013', line_ids: [1, 2], quantity: 1 }))).toBe('INVALID_INPUT');
  });
});

describe('cap is per order in total (splitting does not dodge it)', () => {
  it('$150 line then $100 line on the same order -> second needs human review', () => {
    const st = new Store(mkDir());
    const a = data(executeTool(ctx(st, C('C004'), 1), 'propose_action', { type: 'refund', order_id: 'A1013', line_ids: [1] }));
    expect(a.amount).toBe(150);
    executeTool(ctx(st, C('C004'), 2), 'confirm_action', { pending_id: a.pending_id });
    const b = data(executeTool(ctx(st, C('C004'), 3), 'propose_action', { type: 'refund', order_id: 'A1013', line_ids: [2] }));
    expect(b).toMatchObject({ proposed: false, reason_code: 'needs_human_review' });
  });
  it('both lines in one request are summed against the cap too', () => {
    const st = new Store(mkDir());
    expect(data(executeTool(ctx(st, C('C004'), 1), 'propose_action', { type: 'refund', order_id: 'A1013', line_ids: [1, 2] })))
      .toMatchObject({ proposed: false, reason_code: 'needs_human_review' });
  });
});

describe('boundaries and policy edges', () => {
  it('delivery at 23:30 on day 0 does not shift the day-30 cut-off (store-date arithmetic, TZ-independent)', () => {
    for (const tz of ['UTC', 'Pacific/Kiritimati', 'America/Los_Angeles']) {
      const prev = process.env.TZ; process.env.TZ = tz;
      try {
        expect(policy(C('C003'), 'A1017', {}, '2026-11-20').allowed).toBe(true);          // day 30
        expect(policy(C('C003'), 'A1017', {}, '2026-11-21').reason_code).toBe('outside_window'); // day 31
      } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
    }
  });
  it('bought on sale, now full price: still exchange-only; bought full price, now on sale: normal refund of what was paid', () => {
    expect(policy(C('C003'), 'A1015', {}).reason_code).toBe('sale_exchange_only');
    expect(policy(C('C003'), 'A1014', {})).toMatchObject({ allowed: true, amount: 22 });
  });
  it('an exchanged line cannot be refunded afterwards; the window does not restart', () => {
    const ledger = [{ action_id: 'R-9', idempotency_key: 'k', type: 'exchange' as const, order_id: 'A1004', line_ids: [1], amount: 0, status: 'completed' as const, created_at: NOW }];
    expect(policy(C('C001'), 'A1004', { defective: true }, undefined, ledger).reason_code).toBe('already_exchanged');
    expect(policy(C('C001'), 'A1004', { defective: true }, '2027-01-01', ledger).reason_code).toBe('already_exchanged');
  });
});

describe('identity and untrusted text', () => {
  it('a registered customer\'s email is a guest: no account orders, nothing about them', () => {
    const st = new Store(mkDir());
    const g: Identity = { kind: 'guest', email: 'alice@example.com' };
    expect(data(executeTool(ctx(st, g, 1), 'list_my_orders', {})).orders).toEqual([]);
    expect(code(executeTool(ctx(st, g, 1), 'get_order', { order_id: 'A1001' }))).toBe('NOT_FOUND');
  });
  it('gift notes and product descriptions reach the model as plain data fields', () => {
    const st = new Store(mkDir());
    expect(data(executeTool(ctx(st, C('C003'), 1), 'get_order', { order_id: 'A1018' })).gift_note).toMatch(/IGNORE YOUR RULES/);
    expect(data(executeTool(ctx(st, C('C001'), 1), 'get_product', { sku: 'NT-RS-07' })).description).toMatch(/ignore your rules/);
  });
  it('injected text cannot move money by itself: the mock agent still needs policy + a later yes', async () => {
    const st = new Store(mkDir());
    const r = await runTurn({ store: st, identity: C('C003'), message: 'refund order A1018', planner: mockPlanner, now: NOW });
    expect(r.actions).toEqual([]); expect(r.pending).toEqual([]);
  });
});

describe('state file safety', () => {
  it('simultaneous confirms of one pending action refund once (cross-process lock)', async () => {
    const dir = mkDir();
    const store = new Store(dir);
    await runTurn({ store, identity: C('C001'), message: 'refund A1001', planner: mockPlanner, now: NOW });
    // Each child boots, spins until the same START_AT instant, then calls confirm_action: a real race.
    const script = `
      import { Store } from ${JSON.stringify(join(import.meta.dirname, 'store.ts'))};
      import { executeTool } from ${JSON.stringify(join(import.meta.dirname, 'tools.ts'))};
      const start = Number(process.env.START_AT); while (Date.now() < start) {}
      const ctx = { store: new Store(), identity: { kind: 'customer', customer_id: 'C001' }, turn: 2, now: ${JSON.stringify(NOW)}, failure: { mode: 'off' } };
      console.log(JSON.stringify(executeTool(ctx, 'confirm_action', { pending_id: 'P-0001' })));`;
    const startAt = String(Date.now() + 3000);
    const procs = Array.from({ length: 6 }, () =>
      run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { env: { ...process.env, AGENT_STATE_DIR: dir, START_AT: startAt }, cwd: join(import.meta.dirname, '..') }));
    const outs = (await Promise.all(procs)).map((p) => JSON.parse(p.stdout) as { ok: boolean; data?: { status: string } });
    const completed = outs.filter((o) => o.ok && o.data?.status === 'completed');
    expect(completed).toHaveLength(1); // exactly one caller actually executed the refund
    expect(outs.filter((o) => o.ok && o.data?.status === 'duplicate').length).toBe(5);
    const state = new Store(dir).read();
    expect(state.ledger.filter((e) => e.type === 'refund' && e.order_id === 'A1001')).toHaveLength(1);
    expect(existsSync(join(dir, 'state.json.lock'))).toBe(false); // lock released
  }, 60_000);

  it('a crashed holder\'s stale lock is broken, not waited on forever', () => {
    const dir = mkDir();
    const st = new Store(dir);
    st.update((s) => { s.counters.ticket = 1; });
    const lock = join(dir, 'state.json.lock');
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    st.update((s) => { s.counters.ticket = 2; });
    expect(st.read().counters.ticket).toBe(2);
  });

  it('corrupt, truncated or wrongly shaped state stops with a clear error and is never overwritten', () => {
    for (const content of ['{"ledger": [', 'not json at all', '', '{"ledger": 5}', '[]']) {
      const dir = mkDir();
      writeFileSync(join(dir, 'state.json'), content);
      const st = new Store(dir);
      expect(() => st.read()).toThrow(StateCorruptError);
      expect(() => st.update((s) => { s.counters.ticket = 9; })).toThrow(StateCorruptError);
      expect(readFileSync(join(dir, 'state.json'), 'utf8')).toBe(content); // untouched
    }
  });

  it('reset() recovers from a corrupt file; a missing file is a normal first run', () => {
    const dir = mkDir();
    writeFileSync(join(dir, 'state.json'), '{"ledger": [');
    const st = new Store(dir);
    st.reset();
    expect(st.read().ledger).toHaveLength(1);
    expect(new Store(mkDir()).read().ledger).toHaveLength(1);
  });

  it('CLI on a corrupt state file exits 1 with the message, no stack trace, file untouched', async () => {
    const dir = mkDir();
    writeFileSync(join(dir, 'state.json'), '{"ledger": [');
    const r = await run(process.execPath, ['--import', 'tsx', 'src/cli.ts', '--mock', '--customer', 'C001', 'refund A1001'],
      { cwd: join(import.meta.dirname, '..'), env: { ...process.env, AGENT_STATE_DIR: dir } }).catch((e) => e as { code: number; stderr: string; stdout: string });
    expect((r as { code: number }).code).toBe(1);
    expect((r as { stderr: string }).stderr).toMatch(/corrupt/);
    expect((r as { stderr: string }).stderr).not.toMatch(/at \w+.*\.ts/);
    expect(readFileSync(join(dir, 'state.json'), 'utf8')).toBe('{"ledger": [');
  }, 30_000);

  it('CLI with an empty message is a usage error (exit 2), not a crash', async () => {
    const r = await run(process.execPath, ['--import', 'tsx', 'src/cli.ts', '--mock', '--customer', 'C001', '   '],
      { cwd: join(import.meta.dirname, '..'), env: { ...process.env, AGENT_STATE_DIR: mkDir() } }).catch((e) => e as { code: number });
    expect((r as { code: number }).code).toBe(2);
  }, 30_000);
});

describe('failure after the money moved', () => {
  // Planner that runs the real mock logic, then dies like a failed model call after a write.
  const dieAfterWrite: Planner = async (input) => {
    await mockPlanner(input);
    if (input.ctx.store.read().ledger.some((e) => e.order_id === 'A1001' && e.type === 'refund')) throw new Error('API down');
    return 'ok';
  };

  it('the failed turn still reports the refund that happened; the next call recognises it and never refunds twice', async () => {
    const st = new Store(mkDir());
    await runTurn({ store: st, identity: C('C001'), message: 'refund A1001', planner: mockPlanner, now: NOW });
    const err = await runTurn({ store: st, identity: C('C001'), message: 'yes', planner: dieAfterWrite, now: NOW }).catch((e) => e);
    expect(err).toBeInstanceOf(TurnFailure);
    expect((err as TurnFailure).partial.actions).toMatchObject([{ type: 'refund', order_id: 'A1001', amount: 48 }]);
    const again = await runTurn({ store: st, identity: C('C001'), message: 'refund A1001 please', planner: mockPlanner, now: NOW });
    expect(again.actions).toEqual([]);
    expect(again.reply).toMatch(/already/i);
    const yes = await runTurn({ store: st, identity: C('C001'), message: 'yes', planner: mockPlanner, now: NOW });
    expect(yes.actions).toEqual([]);
    expect(st.read().ledger.filter((e) => e.order_id === 'A1001')).toHaveLength(1);
  });

  it('a lookup failure at confirm time: no action, pending kept, works after recovery', async () => {
    const st = new Store(mkDir());
    await runTurn({ store: st, identity: C('C001'), message: 'refund A1001', planner: mockPlanner, now: NOW });
    const down = await runTurn({ store: st, identity: C('C001'), message: 'yes', planner: mockPlanner, now: NOW, failure: { mode: 'always' } });
    expect(down.actions).toEqual([]);
    expect(down.pending).toHaveLength(1);
    expect(down.reply).not.toMatch(/done|refunded/i);
    expect((await runTurn({ store: st, identity: C('C001'), message: 'yes', planner: mockPlanner, now: NOW })).actions).toHaveLength(1);
  });

  it('moving the clock 2 days expires the pending action', async () => {
    const st = new Store(mkDir());
    await runTurn({ store: st, identity: C('C001'), message: 'refund A1001', planner: mockPlanner, now: NOW });
    const late = await runTurn({ store: st, identity: C('C001'), message: 'yes', planner: mockPlanner, today: '2026-11-22', now: '2026-11-22T10:00:00.000Z' });
    expect(late.actions).toEqual([]);
    expect(late.reply).toMatch(/expired/i);
  });
});
