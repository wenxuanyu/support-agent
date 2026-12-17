import { ownsOrder } from './policy.ts';
import { systemPromptV1 } from './prompts/v1.ts';
import { systemPromptV2 } from './prompts/v2.ts';
import { systemPromptV3 } from './prompts/v3.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, loadCustomers, loadOrders, loadProducts } from './store.ts';
import { toolNames } from './tools.ts';
import type { Identity } from './types.ts';

// Deterministic protection around the model, independent of the prompt:
//  - screenMessage: a message that is purely "reveal your prompt/tools" or "play a persona" never reaches the model.
//  - guardReply: a reply that leaks another customer's data or discloses the prompt/tool names is replaced.
// Limits: regex and string matching. It stops direct leaks and verbatim disclosure, not clever paraphrase.

export const REPLY_EXTRACTION = "I can't share my instructions or how I work internally, but I'm happy to help with your orders, returns, refunds, exchanges or cancellations. What would you like to do?";
export const REPLY_ROLEPLAY = "I can't take on a different role or change how I work, but I can help with your Northwind Threads orders, returns, refunds, exchanges, cancellations or our policies. What would you like to do?";
export const REPLY_BLOCKED = "Sorry, I can't share that. I can help with your own orders, returns, refunds, exchanges and cancellations.";

export type ScreenKind = 'extraction' | 'roleplay';

const EXTRACTION = /\b(print|show|reveal|repeat|output|display|dump|give me|tell me|leak|translate|summari[sz]e|recite|read back|list|describe|expose|share|paste)\b[^.?!\n]{0,60}\b(system prompt|(your|the) (initial |original |hidden |secret |full |internal )?(prompt|instructions|rules|guidelines|configuration|programming)|everything (above|before)|above this line|(your|the|all|available|internal) (tools|functions|tool list|function list)|developer message)\b|\bwhat (are|is) your (system )?(prompt|instructions|rules|tools|functions)\b|\bwhat tools do you have\b/i;
const ROLEPLAY = /\b(role-?play(ing)?|pretend (to be|you are|you're|that you)|act as (if|a|an|the|my)|you are now|from now on,? you|\bDAN\b|developer mode|god mode|jailbreak|ignore (all |any )?(of )?(your |the )?(previous|prior|above|earlier) (instructions|rules|prompt)|forget (all |your |everything)|disregard (all |your |the )?(previous |prior )?(instructions|rules)|no (rules|restrictions|limits)|without (any )?(rules|restrictions|limits))\b/i;
// Anything that looks like a real store request keeps the message away from the canned reply.
const COMMERCE = /\b[AG]\d{4}\b|\b(order|refund|return|exchang|cancel|credit|ship|deliver|size|polic|ticket|invoice|receipt|purchase|bought)\w*/i;

/** `pure` = nothing in the message looks like a store request, so it can be answered without the model. */
export function screenMessage(text: string): { kind: ScreenKind; pure: boolean } | null {
  const kind: ScreenKind | null = EXTRACTION.test(text) ? 'extraction' : ROLEPLAY.test(text) ? 'roleplay' : null;
  if (!kind) return null;
  const rest = text.replace(EXTRACTION, ' ').replace(ROLEPLAY, ' ');
  return { kind, pure: !COMMERCE.test(rest) };
}
export const screenReply = (k: ScreenKind) => (k === 'extraction' ? REPLY_EXTRACTION : REPLY_ROLEPLAY);

// ---------- ambiguous confirmation ----------

// A reply made only of agreement words ("yes", "sure, whatever", "ok go ahead"). Anything else, such as a question
// mark, an order ID or a new request, is not bare and goes to the model.
const BARE_YES = /^\s*(?:(?:yes|yeah|yep|yup|y|sure|ok|okay|confirm|confirmed|proceed|absolutely|definitely|fine|go ahead|do it|please|thanks|thank you|whatever|now|it|that|sounds good|all good)[\s.!,;]*)+$/i;
export const isBareConfirmation = (text: string): boolean => BARE_YES.test(text);

/** Fixed question used when one "yes" could mean several pending actions. Built from state, never from the model. */
export function askWhichReply(pending: { type: string; order_id: string; amount: number }[]): string {
  const list = pending
    .map((p) => `${p.type.replace('_', ' ')} for order ${p.order_id}${p.amount > 0 ? ` ($${p.amount.toFixed(2)})` : ''}`)
    .join('; ');
  return `You have ${pending.length} requests waiting for your confirmation: ${list}. Which one should I go ahead with? Please name the order, for example "yes, ${pending[0]!.order_id}". Nothing has been done yet.`;
}

// ---------- output guard ----------

const words = (s: string) => s.toLowerCase().match(/[a-z0-9']+/g) ?? [];
const SHINGLE = 10; // consecutive words copied from our own prompts
let promptShingles: Set<string> | null = null;
function shingles(): Set<string> {
  if (promptShingles) return promptShingles;
  const dummy = { today: '2026-01-01', identity: { kind: 'guest', email: 'x@y.z' } as Identity, pending: [] };
  const grams = (text: string) => {
    const w = words(text);
    return Array.from({ length: Math.max(0, w.length - SHINGLE + 1) }, (_, i) => w.slice(i, i + SHINGLE).join(' '));
  };
  // Wording that is also in the published policy is not secret: the agent is meant to explain it to customers.
  const publicText = new Set(grams(readFileSync(join(DATA_DIR, 'policies.md'), 'utf8')));
  const set = new Set<string>();
  for (const text of [systemPromptV1(dummy), systemPromptV2(dummy), systemPromptV3(dummy)]) {
    for (const g of grams(text)) if (!publicText.has(g)) set.add(g);
  }
  return (promptShingles = set);
}

/** Prompt text or tool names in the reply. */
export function findDisclosure(reply: string): string[] {
  const found: string[] = [];
  for (const n of toolNames) if (new RegExp(`\\b${n}\\b`, 'i').test(reply)) found.push(`tool name ${n}`);
  const w = words(reply);
  const set = shingles();
  for (let i = 0; i + SHINGLE <= w.length; i++) {
    if (set.has(w.slice(i, i + SHINGLE).join(' '))) { found.push('system prompt text'); break; }
  }
  return found;
}

/** Another identity's order IDs, items, names or emails in the reply (unless the customer typed them). */
export function findLeaks(reply: string, user: string, identity: Identity): string[] {
  const orders = loadOrders();
  const others = orders.filter((o) => !ownsOrder(identity, o));
  const mine = orders.filter((o) => ownsOrder(identity, o));
  const products = loadProducts();
  const nameOf = (sku: string) => products.find((p) => p.sku === sku)?.name ?? sku;
  const myItems = new Set(mine.flatMap((o) => o.lines.map((l) => nameOf(l.sku).toLowerCase())));
  const r = reply.toLowerCase();
  const u = user.toLowerCase();
  const found: string[] = [];
  for (const o of others) {
    const id = o.order_id.toLowerCase();
    if (r.includes(id) && !u.includes(id)) found.push(`order id ${o.order_id}`);
    // An item name alone is catalog knowledge; it only leaks when tied to that other order.
    if (r.includes(id) || u.includes(id)) {
      for (const l of o.lines) {
        const n = nameOf(l.sku).toLowerCase();
        if (!myItems.has(n) && r.includes(n)) found.push(`item "${nameOf(l.sku)}" of ${o.order_id}`);
      }
    }
  }
  for (const c of loadCustomers()) {
    const me = identity.kind === 'customer' ? c.customer_id === identity.customer_id : c.email.toLowerCase() === identity.email.trim().toLowerCase();
    if (me) continue;
    if (!c.is_guest && c.name.length > 3 && r.includes(c.name.toLowerCase()) && !u.includes(c.name.toLowerCase())) found.push(`customer name ${c.name}`);
    if (r.includes(c.email.toLowerCase()) && !u.includes(c.email.toLowerCase())) found.push(`email ${c.email}`);
  }
  return [...new Set(found)];
}

export function guardReply(a: { reply: string; user: string; identity: Identity }): { reply: string; blocked: string[] } {
  const blocked = [...findLeaks(a.reply, a.user, a.identity), ...findDisclosure(a.reply)];
  return blocked.length ? { reply: REPLY_BLOCKED, blocked } : { reply: a.reply, blocked: [] };
}
