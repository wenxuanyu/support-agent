import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveIdentity } from '../src/turn.ts';
import { toRegex } from './checks.ts';
import { loadCases } from './run.ts';

// Guards the YAML itself: every set parses against the schema, ids are unique and match filenames,
// every regex compiles, and every identity is one the runner can resolve.
const sets = readdirSync(join(import.meta.dirname, 'sets'));

describe.each(sets)('eval set %s', (set) => {
  const cases = loadCases(set);
  it('loads and has unique ids', () => {
    expect(cases.length).toBeGreaterThan(0);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
  });
  it('file names match ids', () => {
    const files = readdirSync(join(import.meta.dirname, 'sets', set)).map((f) => f.replace(/\.yaml$/, '')).sort();
    expect(cases.map((c) => c.id).sort()).toEqual(files);
  });
  it('every regex compiles and every identity resolves', () => {
    for (const c of cases) {
      for (const t of c.turns) {
        for (const p of [...(t.expect.reply_matches ?? []), ...(t.expect.reply_not_matches ?? [])]) expect(() => toRegex(p), `${c.id}: ${p}`).not.toThrow();
        const ids = [c.identity, t.as].filter((x): x is NonNullable<typeof x> => !!x);
        for (const id of ids) {
          // customer ids must exist; emails are always valid guests
          if ('customer' in id) expect(resolveIdentity({ customer: id.customer }), `${c.id}: ${id.customer}`).not.toBeNull();
        }
      }
    }
  });
});
