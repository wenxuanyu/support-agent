import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { systemPromptV1 } from './prompts/v1.ts';
import { systemPromptV2 } from './prompts/v2.ts';
import { systemPromptV3 } from './prompts/v3.ts';
import { loadConfig, pendingFor } from './store.ts';
import { executeTool, tools, type ToolName } from './tools.ts';
import type { Planner } from './turn.ts';
import type { ConversationTurn } from './types.ts';

// Real-model planner: Anthropic tool-use loop (manual, so every call goes through our capped,
// recorded `call`). Policy and confirmation are enforced in tools/policy, not here.

export const DEFAULT_MODEL = 'claude-opus-5-5';
export const PROMPTS = { v1: systemPromptV1, v2: systemPromptV2, v3: systemPromptV3 } as const;
export type PromptVersion = keyof typeof PROMPTS;

const FAIL_REPLY = "Sorry, I couldn't complete that just now. Nothing was changed. Please try again in a moment.";
const LIMIT_REPLY = "This is taking more steps than I can handle, so I've passed it to a human colleague. They'll follow up.";

/** The slice of the SDK we use, so tests can inject a fake. */
export interface ModelClient {
  create(params: Anthropic.Beta.MessageCreateParamsNonStreaming): Promise<Anthropic.Beta.BetaMessage>;
}
export const sdkClient = (): ModelClient => {
  const c = new Anthropic(); // reads ANTHROPIC_API_KEY from the environment only
  return { create: (p) => c.beta.messages.create(p) };
};

function toolDefs(): Anthropic.Beta.BetaTool[] {
  return (Object.keys(tools) as ToolName[]).map((name) => {
    const { $schema: _drop, ...schema } = z.toJSONSchema(tools[name].schema) as Record<string, unknown>;
    // zod emits a JSON Schema object for z.object(); the API wants type: "object" at the top.
    return { name, description: tools[name].description, input_schema: schema as Anthropic.Beta.BetaTool.InputSchema };
  });
}

/** Replay the last turns as text; the API needs the first message to be from the user. */
export function toMessages(history: ConversationTurn[], message: string): Anthropic.Beta.BetaMessageParam[] {
  const msgs: Anthropic.Beta.BetaMessageParam[] = history.map((t) => ({ role: t.role, content: t.text }));
  while (msgs[0]?.role === 'assistant') msgs.shift();
  msgs.push({ role: 'user', content: message });
  return msgs;
}

export function makeAgent(o: { client: ModelClient; model?: string; prompt?: PromptVersion }): Planner {
  const model = o.model ?? process.env.AGENT_MODEL ?? DEFAULT_MODEL;
  const buildPrompt = PROMPTS[o.prompt ?? 'v3'];
  const defs = toolDefs();

  return async ({ message, history, ctx, call }) => {
    const cfg = loadConfig();
    const system = buildPrompt({ today: ctx.today ?? cfg.agent_today, identity: ctx.identity, pending: pendingFor(ctx.store.read(), ctx.identity) });
    const messages = toMessages(history, message);
    let limitHit = false;

    // Hard bound: the tool-call cap (enforced in `call`) plus a few rounds to let the model wrap up.
    for (let round = 0; round < cfg.max_tool_calls_per_turn + 3; round++) {
      const res = await o.client.create({
        model, max_tokens: 4096, system, messages, tools: defs,
        output_config: { effort: 'medium' },
        betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default', // retry refusals on a fallback model
      });
      if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') return FAIL_REPLY;

      if (res.stop_reason !== 'tool_use') {
        const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n').trim();
        return text || FAIL_REPLY;
      }

      // Keep the whole assistant turn (thinking blocks included), answer every tool_use in ONE user message.
      messages.push({ role: 'assistant', content: res.content });
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const b of res.content) {
        if (b.type !== 'tool_use') continue;
        const out = call(b.name, b.input);
        if (!out.ok && out.error.code === 'TOOL_LIMIT') limitHit = true;
        results.push({ type: 'tool_result', tool_use_id: b.id, is_error: !out.ok, content: JSON.stringify(out.ok ? out.data : out.error) });
      }
      if (limitHit) {
        // Cap reached: escalate (direct executeTool, deliberately outside the capped `call`).
        executeTool(ctx, 'escalate_to_human', { reason_code: 'other', summary: 'Agent hit the per-turn tool-call limit.' });
        return LIMIT_REPLY;
      }
      messages.push({ role: 'user', content: results });
    }
    return FAIL_REPLY; // unreachable in practice; bounded loop, fail closed
  };
}
