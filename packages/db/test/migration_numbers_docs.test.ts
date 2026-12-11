// b19 second review, F6: what comments and docs say about free migration numbers must match the runner. migrate()
// refuses a pending migration that sorts before an applied one (src/migrate.ts; migrate.test.ts "an out-of-order
// pending one"), so once the highest migration is applied no lower number can ever be used. A comment that says a
// lower range "stays open" or is "left for" another lane sends that lane to a number the runner will refuse.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const dir = resolve(repo, 'packages/db/migrations');
const files = readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const highest = Number(files.at(-1)!.slice(0, 4));

/** Lines that call a range of four-digit migration numbers, all below the highest migration, open or left for later. */
function openRangeClaims(name: string, text: string, only: (line: string) => boolean): string[] {
  const re = /\b(0\d{3})\s*(?:-|–|through|to)\s*(0\d{3})\b[^.\n]*?\b(?:stays? open|(?:are|is) left for|left open)\b/;
  return text.split('\n').filter(only).filter((line) => {
    const m = re.exec(line);
    return m !== null && Number(m[1]) < highest && Number(m[2]) < highest;
  }).map((line) => `${name}: ${line.trim().slice(0, 160)}`);
}

describe('migration numbers in comments and docs (b19 second review, F6)', () => {
  it('no migration comment and no ARCHITECTURE line says a range of numbers below the highest migration stays open: a later migration takes a number above the highest applied one', () => {
    const inMigrations = files.flatMap((f) => openRangeClaims(f, readFileSync(resolve(dir, f), 'utf8'), (line) => line.trimStart().startsWith('--')));
    const inArchitecture = openRangeClaims('docs/ARCHITECTURE.md', readFileSync(resolve(repo, 'docs/ARCHITECTURE.md'), 'utf8'), (line) => /migration/i.test(line));
    expect([...inMigrations, ...inArchitecture]).toEqual([]);
  });
});
