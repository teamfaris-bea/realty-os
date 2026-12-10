// @vitest-environment node
// Pull request 23 review, F6: an e2e spec runs the same way on every machine. A spec that swaps in a browser from a
// fixed path (executablePath) is not testing the pinned Chromium the suite is written for (CONVENTIONS §1), and one
// that creates a directory under /opt writes outside the repository on whoever runs it. Screenshots are optional:
// a spec writes them only into a directory an environment variable names (as e2e/stage-automation does with
// STAGE_SHOTS_DIR).
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const e2e = resolve(__dirname, '../../e2e');
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? filesUnder(p) : /\.tsx?$/.test(n) ? [p] : [];
  });
}
const sources = filesUnder(e2e).map((f) => ({ file: relative(e2e, f).split('\\').join('/'), text: readFileSync(f, 'utf8') }));

describe('e2e specs do not depend on one machine (F6)', () => {
  it('the check reads the specs', () => {
    expect(sources.length).toBeGreaterThan(50);
    expect(sources.some((s) => s.file === 'day-screens/day.spec.ts')).toBe(true);
  });

  it('no spec overrides the browser executable', () => {
    expect(sources.filter((s) => /\bexecutablePath\b/.test(s.text)).map((s) => s.file)).toEqual([]);
  });

  it('no spec names a path under /opt', () => {
    expect(sources.filter((s) => /['"`]\/opt\//.test(s.text)).map((s) => s.file)).toEqual([]);
  });

  it('the day-screens spec takes screenshots only when DAY_SHOTS_DIR names a directory', () => {
    const day = sources.find((s) => s.file === 'day-screens/day.spec.ts')!.text;
    expect(day).toContain("const SHOTS = process.env.DAY_SHOTS_DIR ?? '';");
    // the directory is made, and a screenshot is written, only behind that variable
    expect(day).toMatch(/if \(SHOTS\) mkdirSync\(SHOTS, \{ recursive: true \}\);/);
    expect([...day.matchAll(/mkdirSync\(/g)]).toHaveLength(1);
    expect(day).toMatch(/async function shot\(page: Page, name: string\) \{\n  if \(!SHOTS\) return;\n/);
    expect([...day.matchAll(/\.screenshot\(/g)]).toHaveLength(1);
  });

  it('a day-screens test title promises only what the test asserts: no "another team" without another team in the world', () => {
    const day = sources.find((s) => s.file === 'day-screens/day.spec.ts')!.text;
    const titles = [...day.matchAll(/^test\('([^']+)'/gm)].map((m) => m[1]!);
    expect(titles).toHaveLength(4);
    expect(titles.filter((t) => /another team/i.test(t))).toEqual([]);
  });
});
