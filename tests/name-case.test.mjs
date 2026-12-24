import { expect, it } from 'vitest';
import { namesDifferingOnlyByCase } from '../scripts/name-case.mjs';

const listing = (...names) => names.map((name) => `${name}\0`).join('');

it('groups two names that differ only by case', () => {
  expect(namesDifferingOnlyByCase(listing('README.md', 'src/a.ts', 'readme.md'))).toEqual([
    ['README.md', 'readme.md'],
  ]);
});

it('groups two paths whose folders differ only by case', () => {
  expect(namesDifferingOnlyByCase(listing('Docs/a.md', 'docs/a.md'))).toEqual([
    ['Docs/a.md', 'docs/a.md'],
  ]);
});

it('finds nothing where names differ by more than case', () => {
  expect(namesDifferingOnlyByCase(listing('docs/a.md', 'docs/b.md', 'src/a.md'))).toEqual([]);
});

it('finds nothing where one path is listed for each side of a merge', () => {
  expect(namesDifferingOnlyByCase(listing('a.md', 'a.md', 'a.md'))).toEqual([]);
});

it('finds nothing in an empty listing', () => {
  expect(namesDifferingOnlyByCase('')).toEqual([]);
});
