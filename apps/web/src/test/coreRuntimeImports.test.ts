// The web never loads `@realty/core/priority` at run time (types only). That module's graph builds validation
// schemas when it is loaded, and the schema library then probes `new Function`, which the app's content security
// policy blocks and reports on every page that loads the chunk (e2e/security/csp.spec.ts saw four reports once
// feed/lib/taskDue.ts imported `taskDeadline` from it). A rule the web needs from there is written on
// `@realty/core/foundation` and pinned to core's by a test (feed/lib/taskDue.test.ts).
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n) && !p.includes(`${join('src', 'test')}`) ? [p] : [];
  });
}

it('no web source file imports a value from @realty/core/priority (type-only imports are fine)', () => {
  const runtime = /^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+['"]@realty\/core\/priority['"]/m;
  const offenders = sources(SRC).filter((f) => runtime.test(readFileSync(f, 'utf8'))).map((f) => relative(SRC, f));
  expect(offenders).toEqual([]);
});
