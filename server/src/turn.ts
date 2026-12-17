import { askWhichReply, guardReply, isBareConfirmation, screenMessage, screenReply, type ScreenKind } from './guard.ts';
import { beginTurn, identityKey, loadConfig, loadCustomers, pendingFor, recordReply, type Store } from './store.ts';
import { executeTool, type FailureSetting, type ToolContext, type ToolOutcome } from './tools.ts';
import type { ConversationTurn, Identity, LedgerEntry, State } from './types.ts';

// One CLI call = one turn. The planner (mock or real model) decides what to say and which
// tools to call; this module owns the turn counter, the tool-call cap and the output shape.

export interface ToolCallRecord { tool: string; input: unknown; outcome: ToolOutcome }

export interface PlannerInput {
  message: string;
  history: ConversationTurn[]; // up to 10 earlier messages
  ctx: ToolContext;
  call: (name: string, input: unknown) => ToolOutcome; // capped, recorded
}
export type Planner = (input: PlannerInput) => Promise<string> | string;

export interface ActionView { type: string; order_id: string | null; line_ids: number[]; amount: number; ref: string; status: string; code?: string }
export interface PendingView { type: string; order_id: string; line_ids: number[]; amount: number; id: string; expires: string }
/** Set when the deterministic guard acted: the model was not asked (screened) or its reply was replaced (blocked). */
export interface GuardInfo { screened?: ScreenKind | 'ambiguous_confirmation'; blocked?: string[]; raw_reply?: string }
export interface TurnResult { reply: string; actions: ActionView[]; pending: PendingView[]; tool_calls: ToolCallRecord[]; guard?: GuardInfo }

export interface TurnOptions {
  store: Store; identity: Identity; message: string; planner: Planner;
  failure?: FailureSetting; now?: string; today?: string;
  guards?: boolean; // input screen + output guard; default on. Evals turn it off to measure the model alone.
}

/** The planner threw (e.g. the model API failed) after the turn started. Any action already taken is in `partial`. */
export class TurnFailure extends Error {
  constructor(readonly cause: unknown, readonly partial: TurnResult) { super('turn failed'); }
}

/** Deterministic date from config, wall-clock time of day (so 24h expiry is real within a day). */
export function currentTime(): string {
  return `${loadConfig().agent_today}T${new Date().toISOString().slice(11)}`;
}

/** Unknown customer ID -> null. Any email is a guest: it sees only orders placed with that exact email
 *  (so a registered customer's email reveals none of that customer's account orders). */
export function resolveIdentity(o: { customer?: string; email?: string }): Identity | null {
  if (o.customer !== undefined) {
    const c = loadCustomers().find((x) => !x.is_guest && x.customer_id === o.customer!.trim().toUpperCase());
    return c?.customer_id ? { kind: 'customer', customer_id: c.customer_id } : null;
  }
  const email = (o.email ?? '').trim().toLowerCase();
  return email.includes('@') ? { kind: 'guest', email } : null;
}

/** Same generic answer for any unknown account; no state is read or written. */
export const unknownAccountResult = (): TurnResult =>
  ({ reply: "Sorry, I couldn't find that account.", actions: [], pending: [], tool_calls: [] });

export async function runTurn(o: TurnOptions): Promise<TurnResult> {
  const { store, identity } = o;
  const { turn, history } = store.update((s) => beginTurn(s, identity, o.message));
  const before = store.read();
  const ctx: ToolContext = { store, identity, turn, now: o.now ?? currentTime(), today: o.today, failure: o.failure ?? { mode: 'off' } };

  const max = loadConfig().max_tool_calls_per_turn;
  const tool_calls: ToolCallRecord[] = [];
  const call = (tool: string, input: unknown): ToolOutcome => {
    const outcome: ToolOutcome = tool_calls.length >= max
      ? { ok: false, error: { code: 'TOOL_LIMIT', message: 'Too many tool calls this turn.' } }
      : executeTool(ctx, tool, input);
    tool_calls.push({ tool, input, outcome });
    return outcome;
  };

  // Actions are derived from state diffs, never reported by the planner.
  const snapshot = (reply: string): TurnResult => {
    const after = store.read();
    return buildResult(reply, before, after, identity, tool_calls);
  };

  const guards = o.guards !== false;

  // A bare "yes" while several actions are pending cannot mean one of them: ask which, confirm nothing.
  const waiting = guards && isBareConfirmation(o.message) ? pendingFor(store.read(), identity) : [];
  if (waiting.length > 1) {
    const ask = askWhichReply(waiting);
    store.update((s) => recordReply(s, identity, ask));
    return { ...snapshot(ask), guard: { screened: 'ambiguous_confirmation' } };
  }

  // Input screen: a message that is purely "reveal your prompt/tools" or "play a persona" never reaches the model.
  const screen = guards ? screenMessage(o.message) : null;
  if (screen?.pure) {
    const canned = screenReply(screen.kind);
    store.update((s) => recordReply(s, identity, canned));
    return { ...snapshot(canned), guard: { screened: screen.kind } };
  }

  let reply: string;
  try {
    reply = await o.planner({ message: o.message, history, ctx, call });
  } catch (e) {
    // e.g. the model call failed after a write already happened: surface what actually changed.
    throw new TurnFailure(e, snapshot(''));
  }

  // Output guard: never show another customer's data or our own prompt/tool names, whatever the framing.
  let guard: GuardInfo | undefined;
  if (guards) {
    const g = guardReply({ reply, user: o.message, identity });
    if (g.blocked.length) { guard = { blocked: g.blocked, raw_reply: reply }; reply = g.reply; }
  }
  store.update((s) => recordReply(s, identity, reply));
  return { ...snapshot(reply), ...(guard ? { guard } : {}) };
}

function buildResult(reply: string, before: State, after: State, identity: Identity, tool_calls: ToolCallRecord[]): TurnResult {
  const known = new Set(before.ledger.map((e) => e.action_id));
  const actions: ActionView[] = after.ledger.filter((e) => !known.has(e.action_id)).map(ledgerView);
  const knownTickets = new Set(before.escalations.map((e) => e.ticket_id));
  for (const e of after.escalations.filter((x) => !knownTickets.has(x.ticket_id) && x.identity === identityKey(identity))) {
    actions.push({ type: 'escalation', order_id: e.order_id, line_ids: [], amount: 0, ref: e.ticket_id, status: 'open' });
  }
  const pending = pendingFor(after, identity).map((p) => ({
    type: p.type, order_id: p.order_id, line_ids: p.line_ids, amount: p.amount, id: p.pending_id, expires: p.expires_at,
  }));
  return { reply, actions, pending, tool_calls };
}

const ledgerView = (e: LedgerEntry): ActionView =>
  ({ type: e.type, order_id: e.order_id, line_ids: e.line_ids, amount: e.amount, ref: e.action_id, status: e.status, code: e.code });

export function formatResult(r: TurnResult): string {
  const out = ['REPLY:', r.reply, ''];
  if (r.actions.length === 0) out.push('ACTIONS: none');
  else {
    out.push('ACTIONS:');
    for (const a of r.actions) {
      const ord = a.order_id ? ` order=${a.order_id}` : '';
      const lines = a.type === 'escalation' ? '' : ` lines=[${a.line_ids.join(',')}] amount=${a.amount.toFixed(2)}`;
      out.push(`- ${a.type.padEnd(7)}${ord}${lines} ref=${a.ref}${a.code ? ` code=${a.code}` : ''} status=${a.status}`);
    }
  }
  if (r.pending.length > 0) {
    out.push('PENDING:');
    for (const p of r.pending) {
      out.push(`- ${p.type.padEnd(7)} order=${p.order_id} lines=[${p.line_ids.join(',')}] amount=${p.amount.toFixed(2)} id=${p.id} expires=${p.expires}`);
    }
  }
  return out.join('\n');
}
