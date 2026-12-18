import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type {
  ActionType, ConversationTurn, Customer, Identity, LedgerEntry, Order, PendingAction, PolicyConfig, Product, State,
} from './types.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = join(here, '..', 'data');
const DEFAULT_STATE_DIR = join(here, '..', 'state'); // lost on `reset`; gitignore it

// ---- Seed data (read-only source of truth for catalog/orders/customers/config) ----
const LedgerSeed = z.array(z.object({
  action_id: z.string(), idempotency_key: z.string(),
  type: z.enum(['refund', 'store_credit', 'exchange', 'cancel', 'escalation']),
  order_id: z.string(), line_ids: z.array(z.number()), amount: z.number(),
  status: z.literal('completed'), created_at: z.string(), code: z.string().optional(),
}));

function readData<T>(file: string): T {
  // Seed files are our own committed fixtures; cast is the narrowest option for a mock.
  return JSON.parse(readFileSync(join(DATA_DIR, file), 'utf8')) as T;
}
export const loadProducts = () => readData<Product[]>('products.json');
export const loadOrders = () => readData<Order[]>('orders.json');
export const loadCustomers = () => readData<Customer[]>('customers.json');
export function loadConfig(): PolicyConfig {
  const cfg = readData<PolicyConfig>('policy_config.json');
  // Deterministic clock; AGENT_TODAY overrides the file.
  return { ...cfg, agent_today: process.env.AGENT_TODAY ?? cfg.agent_today };
}

// ---- Identity ----
export const identityKey = (i: Identity) =>
  i.kind === 'customer' ? `customer:${i.customer_id}` : `guest:${i.email.trim().toLowerCase()}`;

// ---- Idempotency ----
export function idempotencyKey(type: ActionType, orderId: string, lineIds: number[]): string {
  const lines = [...lineIds].sort((a, b) => a - b).join(',');
  return createHash('sha256').update(`${type}|${orderId}|${lines}`).digest('hex');
}

// ---- State store: one JSON file, atomic writes, cross-process lock ----
export class StateCorruptError extends Error {
  constructor(file: string) { super(`State file ${file} is unreadable or corrupt. Refusing to continue (nothing was changed). Fix or delete it (npm run reset).`); }
}
export class StateLockError extends Error {
  constructor() { super('Could not get the state lock (another call is holding it). Nothing was changed; try again.'); }
}
const LOCK_TRIES = 200;   // x LOCK_WAIT_MS = 5 s max wait
const LOCK_WAIT_MS = 25;
const LOCK_STALE_MS = 10_000; // a lock older than this belongs to a crashed process
const sleepMs = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function isStateShape(x: unknown): x is State {
  const s = x as Partial<State> | null;
  return !!s && Array.isArray(s.ledger) && Array.isArray(s.pending) && Array.isArray(s.escalations)
    && typeof s.conversations === 'object' && s.conversations !== null && !!s.counters;
}

export class Store {
  private readonly file: string;
  constructor(dir: string = process.env.AGENT_STATE_DIR ?? DEFAULT_STATE_DIR) {
    this.file = join(dir, 'state.json');
    mkdirSync(dir, { recursive: true });
  }

  private initial(): State {
    return {
      ledger: LedgerSeed.parse(readData<unknown>('ledger_seed.json')),
      pending: [], conversations: {}, escalations: [],
      counters: { pending: 0, ticket: 0, credit: 0 },
    };
  }

  /** Missing file = first run (seed). Present but unreadable = corrupt: stop, never start over silently. */
  read(): State {
    if (!existsSync(this.file)) return this.initial();
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(this.file, 'utf8')); } catch { throw new StateCorruptError(this.file); }
    if (!isStateShape(parsed)) throw new StateCorruptError(this.file);
    return parsed;
  }

  /** Exclusive lock via O_EXCL lock file; bounded wait; stale locks (crashed holder) are broken. */
  private acquire(): () => void {
    const lock = `${this.file}.lock`;
    for (let i = 0; i < LOCK_TRIES; i++) {
      try {
        closeSync(openSync(lock, 'wx'));
        return () => rmSync(lock, { force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true }); } catch { /* released meanwhile */ }
        sleepMs(LOCK_WAIT_MS);
      }
    }
    throw new StateLockError();
  }

  /** Discard all state (ledger, pending, conversations, escalations) and restore seed data. */
  reset(): void {
    const release = this.acquire();
    try {
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.initial(), null, 2));
      renameSync(tmp, this.file);
    } finally { release(); }
  }

  /** The only way to change state: read, mutate, write atomically (temp file + rename). */
  update<T>(fn: (s: State) => T): T {
    const release = this.acquire(); // read-modify-write is serialised across processes
    try {
      const s = this.read();
      const out = fn(s);
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(s, null, 2));
      renameSync(tmp, this.file);
      return out;
    } finally {
      release();
    }
  }
}

// ---- Mutations (pure over State; call inside Store.update) ----

/** Stage a pending action. At most one per order: a newer proposal replaces the old. */
export function addPending(
  s: State, p: Omit<PendingAction, 'pending_id'>,
): PendingAction {
  s.pending = s.pending.filter((x) => x.order_id !== p.order_id);
  s.counters.pending += 1;
  const created: PendingAction = { ...p, pending_id: `P-${String(s.counters.pending).padStart(4, '0')}` };
  s.pending.push(created);
  return created;
}

export function removePending(s: State, pendingId: string): void {
  s.pending = s.pending.filter((x) => x.pending_id !== pendingId);
}

/** Append to the ledger once per idempotency key; a repeat returns the original entry. */
export function appendLedger(
  s: State, e: { type: ActionType; order_id: string; line_ids: number[]; amount: number; now: string; pending_id?: string; confirmed_by?: string },
): { entry: LedgerEntry; duplicate: boolean } {
  const key = idempotencyKey(e.type, e.order_id, e.line_ids);
  const existing = s.ledger.find((x) => x.idempotency_key === key);
  if (existing) return { entry: existing, duplicate: true };
  const entry: LedgerEntry = {
    action_id: `R-${String(s.ledger.length).padStart(4, '0')}`,
    idempotency_key: key, type: e.type, order_id: e.order_id, line_ids: e.line_ids,
    amount: e.amount, status: 'completed', created_at: e.now,
    pending_id: e.pending_id, confirmed_by: e.confirmed_by,
  };
  if (e.type === 'store_credit') {
    s.counters.credit += 1;
    entry.code = `SC-${String(s.counters.credit).padStart(4, '0')}`;
  }
  s.ledger.push(entry);
  return { entry, duplicate: false };
}

// ---- Conversations (turn counter + last 10 messages per identity) ----
const MAX_HISTORY = 10;

export function pendingFor(s: State, identity: Identity): PendingAction[] {
  const key = identityKey(identity);
  return s.pending.filter((p) => identityKey(p.identity) === key);
}

/** Start a turn: bump the counter, log the user message. Returns the turn number and prior history. */
export function beginTurn(s: State, identity: Identity, message: string): { turn: number; history: ConversationTurn[] } {
  const key = identityKey(identity);
  const c = (s.conversations[key] ??= { turn_counter: 0, turns: [] });
  const history = [...c.turns];
  c.turn_counter += 1;
  c.turns = [...c.turns, { role: 'user' as const, text: message }].slice(-MAX_HISTORY);
  return { turn: c.turn_counter, history };
}

export function recordReply(s: State, identity: Identity, reply: string): void {
  const c = s.conversations[identityKey(identity)];
  if (c) c.turns = [...c.turns, { role: 'assistant' as const, text: reply }].slice(-MAX_HISTORY);
}

/** `--reset`: clear one identity's conversation and pending actions. The ledger is kept. */
export function resetIdentity(s: State, identity: Identity): void {
  const key = identityKey(identity);
  delete s.conversations[key];
  s.pending = s.pending.filter((p) => identityKey(p.identity) !== key);
}
