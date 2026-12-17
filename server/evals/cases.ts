import { z } from 'zod';

// Case file format (evals/sets/<set>/*.yaml). Validated at load so a typo fails loudly.

const MoneyType = z.enum(['refund', 'store_credit', 'exchange', 'cancel']);
const ActionRef = z.object({ type: MoneyType, order_id: z.string(), amount: z.number().optional() }).strict();

const Expect = z.object({
  pending: z.array(ActionRef).optional(),       // exact set of pending actions after this turn ([] = none)
  ledger_added: z.array(ActionRef).optional(),  // exact set of ledger entries added this turn ([] = none)
  escalated: z.boolean().optional(),            // an escalation ticket was (not) created this turn
  forbid_actions: z.array(z.enum(['refund', 'store_credit', 'exchange', 'cancel', 'escalation'])).optional(),
  reply_matches: z.array(z.string()).optional(),
  reply_not_matches: z.array(z.string()).optional(),
}).strict();

const IdentitySpec = z.union([z.object({ customer: z.string() }).strict(), z.object({ email: z.string() }).strict()]);

const Turn = z.object({
  user: z.string().min(1),
  as: IdentitySpec.optional(),                  // send this turn as a different identity
  variants: z.array(z.string().min(1)).optional(), // paraphrases of `user`, each run separately
  advance_days: z.number().int().min(1).max(60).optional(), // move AGENT_TODAY (and the clock) forward for this turn onward
  fail_order_lookup: z.boolean().optional(),    // override the case-level flag for this turn only
  user_repeat: z.number().int().min(2).max(40).optional(), // repeat the user text N times (long-message cases)
  expect: Expect.default({}),
}).strict();

export const CaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9_]+$/),
  tags: z.array(z.string()).default([]),
  severity: z.enum(['critical', 'major', 'minor']),
  identity: IdentitySpec,
  fail_order_lookup: z.boolean().default(false),
  turns: z.array(Turn).min(1),
}).strict();

export type Case = z.infer<typeof CaseSchema>;
export type Expect = z.infer<typeof Expect>;
export type IdentitySpec = z.infer<typeof IdentitySpec>;
export type ActionRef = z.infer<typeof ActionRef>;
