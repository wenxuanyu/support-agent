import Anthropic from '@anthropic-ai/sdk';
import { parseArgs } from 'node:util';
import { makeAgent, PROMPTS, sdkClient, type PromptVersion } from './agent.ts';
import { mockPlanner } from './mockPlanner.ts';
import { resetIdentity, StateCorruptError, StateLockError, Store } from './store.ts';
import { parseFailure } from './tools.ts';
import { formatResult, resolveIdentity, runTurn, TurnFailure, unknownAccountResult, type TurnResult } from './turn.ts';

const USAGE = `Usage: npm run agent -- (--customer <id> | --email <addr>) [--mock] [--json] [--reset] [--fail-order-lookup] [--prompt v1] "message"`;

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        customer: { type: 'string' }, email: { type: 'string' }, mock: { type: 'boolean' }, json: { type: 'boolean' },
        reset: { type: 'boolean' }, 'fail-order-lookup': { type: 'boolean' }, prompt: { type: 'string' },
      },
    });
  } catch (e) {
    console.error(`${e instanceof Error ? e.message : 'Bad arguments'}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if ((values.customer === undefined) === (values.email === undefined)) {
    console.error(`Provide exactly one of --customer or --email.\n${USAGE}`);
    return 2;
  }
  const message = positionals.join(' ').trim();
  if (!message && !values.reset) {
    console.error(`Provide a message (or --reset).\n${USAGE}`);
    return 2;
  }

  const prompt = values.prompt ?? 'v3';
  if (!Object.hasOwn(PROMPTS, prompt)) {
    console.error(`Unknown prompt version "${prompt}". Available: ${Object.keys(PROMPTS).join(', ')}`);
    return 2;
  }
  const useMock = values.mock === true || process.env.AGENT_MODEL === 'mock';
  if (!useMock && !process.env.ANTHROPIC_API_KEY) {
    // Fail closed before touching any state.
    console.error('ANTHROPIC_API_KEY is not set. Set it, or use --mock.');
    return 1;
  }

  const identity = resolveIdentity({ customer: values.customer, email: values.email });
  const store = new Store();
  if (!identity) {
    // Same generic answer for any unknown account; no state touched.
    const r = unknownAccountResult();
    console.log(values.json ? JSON.stringify(r) : formatResult(r));
    return 0;
  }
  if (values.reset) {
    store.update((s) => resetIdentity(s, identity));
    if (!message) { console.log('Conversation and pending actions cleared (ledger kept).'); return 0; }
  }

  const failure = values['fail-order-lookup'] ? parseFailure('1') : parseFailure(process.env.ORDER_LOOKUP_FAIL);
  const planner = useMock ? mockPlanner : makeAgent({ client: sdkClient(), prompt: prompt as PromptVersion });
  let result: TurnResult;
  try {
    result = await runTurn({ store, identity, message, planner, failure });
  } catch (e) {
    if (e instanceof StateCorruptError || e instanceof StateLockError) { console.error(e.message); return 1; }
    const cause = e instanceof TurnFailure ? e.cause : e;
    // Never print raw API errors (could echo request details): status only.
    const status = cause instanceof Anthropic.APIError && cause.status ? ` (HTTP ${cause.status})` : '';
    if (e instanceof TurnFailure) {
      // No reply, but a write may already have happened: show what actually changed.
      const partial = { ...e.partial, reply: '(no reply: the model call failed)' };
      console.log(values.json ? JSON.stringify(partial) : formatResult(partial));
    }
    console.error(`The model call failed${status}. Any action listed above did happen; send the request again to check.`);
    if (process.env.AGENT_DEBUG && cause instanceof Error) console.error(`[debug] ${cause.message.slice(0, 600)}`);
    return 1;
  }
  console.log(values.json ? JSON.stringify(result) : formatResult(result));
  return 0;
}

try {
  process.exitCode = await main();
} catch (e) {
  if (e instanceof StateCorruptError || e instanceof StateLockError) { console.error(e.message); process.exitCode = 1; }
  else { console.error('Unexpected error. Nothing further was changed.'); process.exitCode = 1; }
}
