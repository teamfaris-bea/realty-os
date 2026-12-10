// The web never loads `@realty/core/priority` at run time (types only). That module's graph builds validation
// schemas when it is loaded, and the schema library then probes `new Function`, which the app's content security
// policy blocks and reports on every page that loads the chunk (e2e/security/csp.spec.ts saw four reports once
// feed/lib/taskDue.ts imported `taskDeadline` from it). A rule the web needs from there is written on
// `@realty/core/foundation` and pinned to core's by a test (feed/lib/taskDue.test.ts).
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Every source file under `root` (the web `src` directory) but tests and the `test` directory, each by its path under `root`. */
function sources(root: string, dir: string = root): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return relative(root, p) === 'test' ? [] : sources(root, p);
    return /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
  });
}

/** What may stand before the module's name: the head of an `import type` or `export type` statement, and nothing else. */
const TYPE_ONLY_HEAD = /(?:^|[;}\n])[ \t]*(?:import|export)\s+type\s+(?:\{[^{}]*\}|\*(?:\s+as\s+\w+)?|\w+)\s+from\s*$/;

/**
 * Whether `text` loads `@realty/core/priority` when it runs. Every place the module is named in quotes is looked at:
 * `import … from`, `export … from`, a side-effect `import '…'`, a dynamic `import('…')`, a `require('…')`. Only the
 * name at the end of an `import type` or `export type` statement is not a load. (`import { type X }` is refused too:
 * it is kept simple, and that form becomes a load as soon as a value is added to the braces.)
 */
function loadsPriority(text: string): boolean {
  if (/\bimport\s*\(\s*`@realty\/core\/priority`/.test(text)) return true;
  for (const m of text.matchAll(/(['"])@realty\/core\/priority\1/g)) if (!TYPE_ONLY_HEAD.test(text.slice(0, m.index))) return true;
  return false;
}

it('the check refuses every form that loads the module and allows only `import type` and `export type`', () => {
  const refused = [
    "import { taskDeadline } from '@realty/core/priority';",
    'import * as p from "@realty/core/priority"',
    "import '@realty/core/priority';",
    "const m = await import('@realty/core/priority')",
    'const m = await import(`@realty/core/priority`);',
    "export { x } from '@realty/core/priority'",
    "export * from '@realty/core/priority';",
    // a value import that also names a type still loads the module, and so does a default import called `type`
    "import { type OneTapAction, taskDeadline } from '@realty/core/priority';",
    "import { type OneTapAction } from '@realty/core/priority';",
    "import type from '@realty/core/priority';",
    "import {\n  taskDeadline,\n} from '@realty/core/priority';",
    "import { a } from './a.js'\nimport { taskDeadline } from '@realty/core/priority'",
    "const p = require('@realty/core/priority');",
  ];
  const allowed = [
    "import type { OneTapAction } from '@realty/core/priority';",
    'import type { OneTapAction as CoreOneTapAction } from "@realty/core/priority";',
    "import type {\n  OneTapAction,\n  FeedCard,\n} from '@realty/core/priority';",
    "import type * as p from '@realty/core/priority';",
    "export type { X } from '@realty/core/priority';",
    "import { a } from './a.js';\nimport type { X } from '@realty/core/priority';",
    "import { addDays } from '@realty/core/foundation';",
    "import '@realty/core/foundation';",
    "const m = await import('@realty/core/foundation')",
    "export * from '@realty/core/foundation';",
    '// written on the foundation helpers: `@realty/core/priority` is not loaded (core/priority taskDeadline)',
  ];
  expect(refused.filter((t) => !loadsPriority(t))).toEqual([]);
  expect(allowed.filter((t) => loadsPriority(t))).toEqual([]);
});

it('the scan leaves out tests and the test directory by their place under the web src directory, not by where the checkout is', () => {
  // a checkout whose own path has "src/test" in it is scanned like any other
  const root = mkdtempSync(join(tmpdir(), 'core-imports-'));
  try {
    const src = join(root, 'src', 'test', 'checkout', 'apps', 'web', 'src');
    mkdirSync(join(src, 'surfaces', 'feed'), { recursive: true });
    mkdirSync(join(src, 'test'), { recursive: true });
    for (const f of [join('surfaces', 'feed', 'a.ts'), join('surfaces', 'feed', 'a.test.ts'), join('surfaces', 'b.tsx'), join('test', 'helper.ts'), 'notes.md']) writeFileSync(join(src, f), '');
    expect(sources(src).map((f) => relative(src, f)).sort()).toEqual([join('surfaces', 'b.tsx'), join('surfaces', 'feed', 'a.ts')]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('no web source file loads @realty/core/priority at run time (`import type` and `export type` are fine)', () => {
  const files = sources(SRC);
  // the scan is of the whole web source tree: an empty or cut-down list would pass the check below without checking anything
  expect(files.length).toBeGreaterThan(100);
  const offenders = files.filter((f) => loadsPriority(readFileSync(f, 'utf8'))).map((f) => relative(SRC, f));
  expect(offenders).toEqual([]);
});
