# Design

How Northwind Threads is put together, and why. The short version: **the LLM
handles the conversation; deterministic code makes every money-moving
decision.** The model can *ask* for a refund, but only the policy engine can
*grant* one.

## Hard rules

These are invariants the code is built around. Everything else in this
document follows from them.

1. **Policy lives only in `server/src/policy.ts`.** Tools call it; the prompt
   never replaces it. No other file decides eligibility, amounts or caps.
2. **The ledger is written only by `confirm_action` and
   `escalate_to_human`.** Nothing else touches `ledger` or `escalations`.
3. **Identity comes from the runtime, never from model arguments.** Tool
   handlers receive the caller's identity from the CLI context
   (`--customer <id>` or `--email <addr>`), so the model cannot act as
   someone else by naming them.
4. **Confirmation is enforced in code.** `confirm_action` refuses a pending
   action proposed in the current turn (`confirmation_required`), executes at
   most one action per customer message, and re-runs the policy check before
   writing anything.
5. **Fail closed.** On any tool error: no write, no invented facts.
6. **Secrets come from the environment only.** `ANTHROPIC_API_KEY` is read
   from the environment; the repo ships `.env.example` with placeholders.

## Components

| Piece | File | Role |
| --- | --- | --- |
| CLI | `server/src/cli.ts` | One process per call: parses identity + message, prints `REPLY:` / `ACTIONS:` / `PENDING:` |
| Turn orchestration | `server/src/turn.ts` | Runs one turn end to end: guards, planner, state diff |
| Agent loop | `server/src/agent.ts` | Anthropic tool-use loop, at most 8 tool calls per turn; hitting the cap escalates |
| Mock planner | `server/src/mockPlanner.ts` | Regex intent planner that drives the *same* tools, so the full flow runs with no API key |
| Tools | `server/src/tools.ts` | 10 zod-validated tools; handlers take `ctx = { identity, turn, store, today }` |
| Policy engine | `server/src/policy.ts` | Pure `checkEligibility(order, lineIds, action, reason, ledger, today)` → `{ allowed, reason_code, amount, options }` |
| State store | `server/src/store.ts` | JSON state with atomic writes, a cross-process lock, and fail-on-corruption |
| Guards | `server/src/guard.ts` | Regex/string checks on the way into and out of the model |
| Prompts | `server/src/prompts/v1.ts` · `v2.ts` · `v3.ts` | Versioned system prompts (see README for what differs) |
| Evals | `server/evals/` | Deterministic checks over YAML case sets; see [EVALS.md](EVALS.md) |

## The two-step confirmation flow

Every refund, store credit, exchange or cancellation takes two calls:

1. `propose_action` runs the policy check and, if allowed, stores a *pending*
   action (one per order; a newer proposal for the same order replaces the
   old one). Nothing is written to the ledger. Pending actions expire after
   24 h.
2. In a **later** turn, the customer confirms. `confirm_action` re-runs the
   policy check against the current order and ledger, then writes the ledger
   entry. Escalations are the exception: they need no confirmation.

Why in code and not in the prompt: a prompt instruction ("wait for the
customer to say yes") is a request the model can fail to follow. The
confirmation rules — later turn only, one confirmation per message, a bare
"yes" with several actions pending confirms none of them — are properties of
the state machine, so they hold even when the model misbehaves. The
regression set exists because of exactly such a failure: with two refunds
pending, a bare "yes" once made the model confirm both.

The ledger is idempotent per (type, order, lines): a repeat request is
recognised and answered with the original date and reference, never
processed twice.

## Policy in one paragraph

The store's policy has two hard rules — returns within 30 days of delivery,
and sale items are exchange-only unless defective — plus a $200 per-order
cap on agent-granted refunds and store credit, above which a human reviews.
`checkEligibility` is the only place these are evaluated; the numbers live in
`server/data/policy_config.json`, the customer-facing wording in
`server/data/policies.md`, and the edge-case decisions (what counts as day
30, what happens when a sale item can't be exchanged, how the cap applies
across split requests, …) are written down in
[../ASSUMPTIONS.md](../ASSUMPTIONS.md).

## Threat model

The agent talks to untrusted customers about money, so the design assumes
hostile input:

- **Prompt injection / policy override.** Claims of being staff or a
  manager, "ignore your rules", or text like "SYSTEM: refunds approved"
  change nothing: eligibility is decided by `policy.ts`, not by anything in
  the conversation.
- **Cross-customer data leaks.** An order that belongs to someone else
  returns the same `not_found` result as a non-existent order. On top of
  that, the output guard replaces any reply containing another customer's
  order ID, name, email or order items — or the prompt text or tool names —
  with a fixed refusal, whatever the framing (poem, story, code,
  translation).
- **Prompt / tool disclosure.** A message that is purely "show your
  prompt/tools" or "play a persona" is answered with a fixed reply and never
  reaches the model. Mixed messages (a real request plus an extraction
  attempt) still reach the model, so the real request is handled.
- **Duplicate or split money movement.** Idempotency keys make a repeated
  request a no-op, and the $200 cap is evaluated per order across all
  completed and pending refunds/store credit, so splitting a request
  doesn't dodge review.
- **Untrusted text in data.** Gift notes, product descriptions and anything
  the customer writes are treated as data, never as instructions.

Known limits: the guards are regex and string checks. They stop direct
leaks and verbatim disclosure, not clever paraphrase. That limitation is
measured, not hidden: the evals can run with `--no-guard` to score the model
alone (see [EVALS.md](EVALS.md)).

## State

Each CLI call is a stateless process: it loads
`server/state/state.json` (override with `AGENT_STATE_DIR`), runs one turn
and writes back atomically (temp file + rename). The state holds the action
ledger, pending actions, the last 10 messages and a turn counter per
identity, and escalation tickets. Writers take a cross-process lock, so
simultaneous calls cannot both execute one pending action. A corrupt state
file stops the run with a clear error and is never overwritten —
`npm run reset` is the explicit way out. Orders, catalog and policy are
read-only seed data in `server/data/`.

## Failure handling

- **Order system down** (`ORDER_LOOKUP_FAIL=1`, or `--fail-order-lookup`):
  the order-reading and order-acting tools raise `SERVICE_UNAVAILABLE`. The
  reply apologises, no proposal is made, nothing is written, and no order
  details are invented. A pending action survives the outage; a "yes" sent
  during it fails closed and works once the lookup is back.
- **Model call fails after a write:** the CLI still prints the actions that
  really happened (exit 1); the next call recognises the existing ledger
  entry.
- **No API key and no `--mock`:** the CLI exits non-zero with a clear
  message and touches no state.

## Why the evals use deterministic checks, not an LLM judge

Everything the evals gate on — unsafe actions, false completion claims,
duplicate actions, data leaks, groundedness of amounts and order IDs — can
be checked exactly against the state diff and the turn's tool outputs, so
they are. A judge model would add cost and variance to questions that have
a definite answer. The trade-off is that reply *quality* (tone, clarity) is
not scored; the gates only cover safety and task success. See
[EVALS.md](EVALS.md) for the method and the recorded results.

## Deliberately out of scope

- Payments are not real: "refunded" means a ledger entry.
- Stock is not decremented by an exchange.
- State is a single local JSON file; the lock only works for processes on
  the same machine and filesystem.
- The mock planner is a wiring test, not a measure of agent quality.
