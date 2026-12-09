import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { SourceApiError, type SourceFailureKind } from '../src/index.js';

const ofKind = (kind: SourceFailureKind) => new SourceApiError('x', undefined, undefined, { kind });

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');

/** The members of `SourceFailureKind`, read from its declaration: a type leaves
 * nothing at run time to enumerate. */
function declaredKinds(): SourceFailureKind[] {
  const union = read('src/index.ts').match(/export type SourceFailureKind =([^;]+);/)![1];
  return [...union.matchAll(/'([a-z-]+)'/g)].map((m) => m[1] as SourceFailureKind);
}

describe('SourceApiError', () => {
  it('is kind other and not retryable when built without a kind', () => {
    const err = new SourceApiError('x', 501);
    expect({ kind: err.kind, retryable: err.retryable }).toEqual({
      kind: 'other',
      retryable: false,
    });
  });

  it.each<[SourceFailureKind, boolean]>([
    ['unreachable', true],
    ['timed-out', true],
    ['rate-limited', true],
    ['unavailable', true],
    ['refused', false],
    ['not-found', false],
    ['rejected', false],
    ['malformed-reply', false],
    ['wrong-type', false],
    ['too-large', false],
    ['invalid-input', false],
    ['not-allowed', false],
    ['other', false],
  ])('kind %s is retryable: %s', (kind, retryable) => {
    expect(ofKind(kind).retryable).toBe(retryable);
  });

  it('keeps the given cause as Error.cause', () => {
    const cause = new TypeError('fetch failed');
    const err = new SourceApiError('x', undefined, undefined, { cause });
    expect(err.cause).toBe(cause);
  });

  it('keeps status and detail in place when a kind is given', () => {
    const err = new SourceApiError('x', 503, 'body', { kind: 'unavailable' });
    expect({ status: err.status, detail: err.detail }).toEqual({ status: 503, detail: 'body' });
  });
});

describe('the documented listings of SourceFailureKind', () => {
  it.each<[string, RegExp]>([
    ['README.md', /^\|\s*`([a-z-]+)`\s*\|\s*(yes|no)\s*\|/gm],
    ['llms.txt', /^- `([a-z-]+)` \(retry: (yes|no)\)/gm],
  ])('%s lists exactly the declared kinds, each with its retryability', (file, row) => {
    const listed = [...read(file).matchAll(row)].map((m) => `${m[1]} ${m[2]}`);
    const declared = declaredKinds().map((k) => `${k} ${ofKind(k).retryable ? 'yes' : 'no'}`);
    expect(listed.sort()).toEqual(declared.sort());
  });
});
