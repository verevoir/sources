// Real files and links, on a system made to look as if it had no O_NOFOLLOW.

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { constants, promises as fsPromises } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readFile, isFresh, writeFile } from '../../src/fs/index.js';
import type { SourceEnv } from '../../src/index.js';

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  const withoutFlag: Record<string, number> = { ...original.constants };
  delete withoutFlag.O_NOFOLLOW;
  return { ...original, constants: withoutFlag };
});

const env: SourceEnv = { token: '', forkOrg: '' };

let tmp: string;
let root: string;

beforeAll(() => {
  if (constants.O_NOFOLLOW !== undefined) throw new Error('O_NOFOLLOW was not taken away');
});

beforeEach(async () => {
  tmp = await fsPromises.mkdtemp(join(tmpdir(), 'fs-no-flag-'));
  root = join(tmp, 'repo');
  await fsPromises.mkdir(root);
  await fsPromises.writeFile(join(tmp, 'outside.txt'), 'OUTSIDE');
  await fsPromises.writeFile(join(root, 'inside.txt'), 'INSIDE');
});

afterEach(async () => {
  await fsPromises.rm(tmp, { recursive: true, force: true });
});

const link = (target: string) => fsPromises.symlink(join(tmp, target), join(root, 'link.txt'));

const reads = {
  readFile: () => readFile(env, root, 'link.txt'),
  isFresh: () => isFresh(env, root, 'link.txt', 'x'),
};

describe('a link at the file, with no no-follow flag', () => {
  it.each([
    ['readFile', 'outside the root', 'outside.txt'],
    ['readFile', 'inside the root', 'repo/inside.txt'],
    ['readFile', 'nowhere', 'repo/nothing.txt'],
    ['isFresh', 'outside the root', 'outside.txt'],
    ['isFresh', 'inside the root', 'repo/inside.txt'],
    ['isFresh', 'nowhere', 'repo/nothing.txt'],
  ] as const)('%s refuses a link that leads %s', async (verb, _where, target) => {
    await link(target);

    await expect(reads[verb]()).rejects.toHaveProperty(
      'message',
      `${verb}: link.txt is a symlink — refusing to read through it`
    );
  });

  it('writeFile refuses a link at the file', async () => {
    await link('outside.txt');

    await expect(writeFile(env, root, 'link.txt', 'PROBE', 'b', 'm')).rejects.toHaveProperty(
      'message',
      'writeFile: link.txt is a symlink — refusing to write through it'
    );
  });

  it("writeFile leaves a link's target unchanged when it refuses", async () => {
    await link('outside.txt');

    await writeFile(env, root, 'link.txt', 'PROBE', 'b', 'm').catch(() => {});

    expect(await fsPromises.readFile(join(tmp, 'outside.txt'), 'utf8')).toBe('OUTSIDE');
  });
});

describe('ordinary and missing files, with no no-follow flag', () => {
  it('readFile reads an ordinary file', async () => {
    await expect(readFile(env, root, 'inside.txt')).resolves.toMatchObject({ content: 'INSIDE' });
  });

  it('writeFile writes an ordinary file', async () => {
    await writeFile(env, root, 'new.txt', 'body', 'b', 'm');

    expect(await fsPromises.readFile(join(root, 'new.txt'), 'utf8')).toBe('body');
  });

  it('readFile gives not_found for a missing file', async () => {
    await expect(readFile(env, root, 'missing.txt')).rejects.toMatchObject({
      message: 'not_found',
      status: 404,
    });
  });

  it('isFresh is false for a missing file', async () => {
    await expect(isFresh(env, root, 'missing.txt', 'x')).resolves.toBe(false);
  });

  it('readFile wraps a failed look, naming the path and the code', async () => {
    await expect(readFile(env, root, 'inside.txt/b')).rejects.toHaveProperty(
      'message',
      'readFile: inside.txt/b could not be opened for reading (ENOTDIR)'
    );
  });
});
