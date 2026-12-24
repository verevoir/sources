// `path.win32` stands in for `node:path` and the disk is data, so these tests
// establish how the adapter applies Windows's path rules, not how Windows or its
// disks behave.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import {
  readFile,
  listFiles,
  getRepoTree,
  isFresh,
  writeFile,
  commitFiles,
} from '../../src/fs/index.js';
import type { SourceEnv } from '../../src/index.js';

/** A disk that compares names without regard to case and follows links wherever
 * the system would, so that a missing guard shows as an escape and not as a
 * missing file. */
const disk = vi.hoisted(() => {
  type Node = { kind: 'dir' } | { kind: 'file'; text: string } | { kind: 'link'; to: string };
  type Entry = { path: string; node: Node };

  const entries = new Map<string, Entry>();
  const calls: string[] = [];

  const put = (path: string, node: Node) => entries.set(path.toLowerCase(), { path, node });
  const names = (path: string) => path.split('\\').filter(Boolean);
  const under = (dir: string, name: string) =>
    dir.endsWith('\\') ? dir + name : `${dir}\\${name}`;

  function entry(path: string): Entry {
    const found = entries.get(path.toLowerCase());
    if (!found) throw Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });
    return found;
  }

  function real(path: string): string {
    const [drive, ...rest] = names(path);
    return rest.reduce(
      (at, name) => {
        const found = entry(under(at, name));
        return found.node.kind === 'link' ? real(found.node.to) : found.path;
      },
      entry(`${drive}\\`).path
    );
  }

  /** Where `path` itself would be, its folders followed and its leaf not. */
  function place(path: string): string {
    const all = names(path);
    const leaf = all.pop() as string;
    return all.length ? under(real(all.join('\\')), leaf) : `${leaf}\\`;
  }

  const kinds = (node: Node) => ({
    isDirectory: () => node.kind === 'dir',
    isFile: () => node.kind === 'file',
    isSymbolicLink: () => node.kind === 'link',
  });

  const promises = {
    async realpath(path: string) {
      calls.push('realpath');
      return real(path);
    },
    async lstat(path: string) {
      calls.push('lstat');
      return kinds(entry(place(path)).node);
    },
    async stat(path: string) {
      calls.push('stat');
      const { node } = entry(real(path));
      return { ...kinds(node), size: node.kind === 'file' ? node.text.length : 0 };
    },
    async readdir(path: string) {
      calls.push('readdir');
      const dir = real(path);
      return [...entries.values()]
        .filter((e) => names(e.path).length > 1 && under(dir, names(e.path).at(-1)!) === e.path)
        .map((e) => ({ name: names(e.path).at(-1)!, ...kinds(e.node) }));
    },
    async mkdir(path: string) {
      calls.push('mkdir');
      const [drive, ...rest] = names(path);
      rest.reduce((at, name) => {
        const next = under(at, name);
        if (!entries.has(next.toLowerCase())) put(next, { kind: 'dir' });
        return real(next);
      }, `${drive}\\`);
    },
    async open(path: string, flags: number) {
      calls.push('open');
      // O_WRONLY is 1.
      if (flags & 1 && !entries.has(place(path).toLowerCase())) {
        put(place(path), { kind: 'file', text: '' });
      }
      const node = entry(real(path)).node as { kind: 'file'; text: string };
      return {
        readFile: async () => Buffer.from(node.text),
        writeFile: async (text: string) => {
          node.text = text;
        },
        close: async () => {},
      };
    },
  };

  const dir = (path: string) => put(path, { kind: 'dir' });
  const file = (path: string, text: string) => put(path, { kind: 'file', text });
  const link = (path: string, to: string) => put(path, { kind: 'link', to });

  function reset() {
    entries.clear();
    calls.length = 0;
    dir('C:\\');
    file('C:\\a.ts', 'top');
    dir('C:\\repo');
    file('C:\\repo\\a.ts', 'a');
    dir('C:\\repo\\src');
    file('C:\\repo\\src\\a.ts', 'src a');
    dir('C:\\repo\\src\\deep');
    file('C:\\repo\\src\\deep\\b.ts', 'deep b');
    link('C:\\repo\\in', 'C:\\repo\\src');
    link('C:\\repo\\to-sibling', 'C:\\repo2');
    link('C:\\repo\\to-drive', 'D:\\other');
    link('C:\\repo\\to-top', 'C:\\');
    link('C:\\repo\\out-file.ts', 'C:\\repo2\\a.ts');
    link('C:\\to-d', 'D:\\');
    for (const outside of ['C:\\repo2', 'D:\\', 'D:\\other']) dir(outside);
    for (const outside of ['C:\\repo2', 'D:\\other']) {
      file(`${outside}\\a.ts`, 'outside');
      dir(`${outside}\\sub`);
    }
  }

  return {
    promises,
    calls,
    reset,
    dir,
    text: (path: string) => (entry(path).node as { text: string }).text,
    snapshot: () => JSON.stringify([...entries.values()]),
  };
});

vi.mock('node:path', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:path')>();
  return { ...original.win32, default: original.win32 };
});

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  const withoutFlag: Record<string, number> = { ...original.constants };
  delete withoutFlag.O_NOFOLLOW;
  return { promises: disk.promises, constants: withoutFlag };
});

const env: SourceEnv = { token: '', forkOrg: '' };
const ROOT = 'C:\\repo';

beforeEach(() => disk.reset());

const verbs = {
  readFile: (path: string) => readFile(env, ROOT, path),
  isFresh: (path: string) => isFresh(env, ROOT, path, 'x'),
  listFiles: (path: string) => listFiles(env, ROOT, path),
  writeFile: (path: string) => writeFile(env, ROOT, path, 'PROBE', 'b', 'm'),
  commitFiles: (path: string) => commitFiles(env, ROOT, 'b', [{ path, content: 'PROBE' }], 'm'),
};
type Verb = keyof typeof verbs;

const EVERY_VERB: Verb[] = ['readFile', 'isFresh', 'listFiles', 'writeFile', 'commitFiles'];
const FILE_VERBS: Verb[] = ['readFile', 'isFresh', 'writeFile', 'commitFiles'];

const cross = <A, B>(left: A[], right: B[]): [A, B][] =>
  left.flatMap((a) => right.map((b): [A, B] => [a, b]));

/** The refusal rows for a path that each file verb meets through a folder link. */
const through = (to: string, path: string) =>
  FILE_VERBS.map((verb): [Verb, string, string] => [verb, to, path]);

const WINDOWS_ONLY_PATHS = [
  'src\\a.ts',
  '..\\repo2\\a.ts',
  'C:/repo/src/a.ts',
  'D:/other/a.ts',
  'src/a.ts:hidden',
];
const WRITERS: Verb[] = ['writeFile', 'commitFiles'];
const REFUSED_WRITES = [
  '../repo2/new.ts',
  'to-sibling/new/b.ts',
  'out-file.ts',
  'new\\b.ts',
  'new/b.ts:hidden',
];

const pathsOf = async (entries: Promise<{ path: string }[]>) =>
  (await entries).map((e) => e.path).sort();

describe("answers under C:\\repo, by Windows's path rules", () => {
  it('readFile gives the text of src/a.ts', async () => {
    await expect(readFile(env, ROOT, 'src/a.ts')).resolves.toMatchObject({ content: 'src a' });
  });

  // Windows compares names without regard to case, so this path stays inside.
  it('readFile reads a path that comes back into the root in another letter case', async () => {
    await expect(readFile(env, ROOT, '../REPO/src/a.ts')).resolves.toMatchObject({
      content: 'src a',
    });
  });

  it("isFresh is true for the file's own hash", async () => {
    const hash = createHash('sha256').update('src a').digest('hex').slice(0, 40);

    await expect(isFresh(env, ROOT, 'src/a.ts', hash)).resolves.toBe(true);
  });

  it('writeFile puts the text at C:\\repo\\new\\b.ts', async () => {
    await writeFile(env, ROOT, 'new/b.ts', 'body', 'b', 'm');

    expect(disk.text('C:\\repo\\new\\b.ts')).toBe('body');
  });

  it('commitFiles writes every file in a folder that is not a git one', async () => {
    const files = [
      { path: 'new/b.ts', content: 'b' },
      { path: 'c.ts', content: 'c' },
    ];

    await commitFiles(env, ROOT, 'b', files, 'm');

    expect([disk.text('C:\\repo\\new\\b.ts'), disk.text('C:\\repo\\c.ts')]).toEqual(['b', 'c']);
  });

  it.each([
    ['src', ['src/a.ts', 'src/deep']],
    ['./src', ['src/a.ts', 'src/deep']],
    ['src/', ['src/a.ts', 'src/deep']],
    ['../REPO/src', ['src/a.ts', 'src/deep']],
    ['src/deep', ['src/deep/b.ts']],
    ['.', ['a.ts', 'in', 'out-file.ts', 'src', 'to-drive', 'to-sibling', 'to-top']],
    ['in', ['in/a.ts', 'in/deep']],
  ])("listFiles(%j) gives '/'-separated paths %j", async (prefix, expected) => {
    expect(await pathsOf(listFiles(env, ROOT, prefix))).toEqual(expected);
  });

  it("getRepoTree gives '/'-separated paths", async () => {
    const tree = await getRepoTree(env, ROOT);

    expect(tree.entries.map((e) => e.path).sort()).toEqual([
      'a.ts',
      'src',
      'src/a.ts',
      'src/deep',
      'src/deep/b.ts',
    ]);
  });
});

describe("refusals, by Windows's path rules", () => {
  it.each(EVERY_VERB)('%s refuses ../repo2/a.ts as leaving the root', async (verb) => {
    await expect(verbs[verb]('../repo2/a.ts')).rejects.toHaveProperty(
      'message',
      'Path escapes the root: ../repo2/a.ts'
    );
  });

  it('listFiles refuses .. as leaving the root', async () => {
    await expect(listFiles(env, ROOT, '..')).rejects.toHaveProperty(
      'message',
      'Path escapes the root: ..'
    );
  });

  it.each<[Verb, string, string]>([
    ...through('C:\\repo2', 'to-sibling/a.ts'),
    ...through('D:\\other', 'to-drive/a.ts'),
    ...through('C:\\', 'to-top/a.ts'),
    ['listFiles', 'C:\\repo2', 'to-sibling/sub'],
    ['listFiles', 'D:\\other', 'to-drive/sub'],
    ['listFiles', 'C:\\', 'to-top/repo2'],
  ])('%s refuses a path through a folder link that leads to %s', async (verb, _to, path) => {
    await expect(verbs[verb](path)).rejects.toHaveProperty(
      'message',
      `${verb}: ${path} escapes the root via a symlinked directory`
    );
  });

  // A change of letter case must not take a path past the walk for linked folders.
  it('readFile refuses a folder link reached through the root in another letter case', async () => {
    await expect(readFile(env, ROOT, '../REPO/to-sibling/a.ts')).rejects.toHaveProperty(
      'message',
      'readFile: ../REPO/to-sibling/a.ts escapes the root via a symlinked directory'
    );
  });

  it.each([
    ['C:\\repo2', 'to-sibling'],
    ['D:\\other', 'to-drive'],
    ['C:\\', 'to-top'],
  ])('listFiles refuses to list a link that leads to %s', async (_to, path) => {
    await expect(listFiles(env, ROOT, path)).rejects.toHaveProperty(
      'message',
      `listFiles: ${path} is a symlink pointing outside the root`
    );
  });

  it.each<[Verb, string]>([
    ['readFile', 'read'],
    ['isFresh', 'read'],
    ['writeFile', 'write'],
    ['commitFiles', 'write'],
  ])('%s refuses a link at the file', async (verb, action) => {
    await expect(verbs[verb]('out-file.ts')).rejects.toHaveProperty(
      'message',
      `${verb}: out-file.ts is a symlink — refusing to ${action} through it`
    );
  });

  it.each(cross(EVERY_VERB, WINDOWS_ONLY_PATHS))('%s refuses %s', async (verb, path) => {
    await expect(verbs[verb](path)).rejects.toMatchObject({
      kind: 'other',
      status: undefined,
      retryable: false,
      message: `${verb}: ${path} holds a '\\' or a ':', which a path may not on Windows — give it relative to the root, with '/' between names`,
    });
  });

  it.each(cross(WRITERS, REFUSED_WRITES))(
    '%s leaves the disk as it was when it refuses %s',
    async (verb, path) => {
      const before = disk.snapshot();

      await verbs[verb](path).catch(() => {});

      expect(disk.snapshot()).toBe(before);
    }
  );
});

describe("the order of refusals, by Windows's path rules", () => {
  it("a path holding '\\' is refused before the disk is looked at", async () => {
    await readFile(env, ROOT, 'src\\a.ts').catch(() => {});

    expect(disk.calls).toEqual([]);
  });

  it.each([
    ['readFile', () => readFile(env, ROOT, 'src\\a.ts', 'main')],
    ['isFresh', () => isFresh(env, ROOT, 'src\\a.ts', 'x', 'main')],
    ['listFiles', () => listFiles(env, ROOT, 'src\\deep', 'main')],
  ])('%s refuses a ref before it judges the path', async (_verb, call) => {
    await expect(call()).rejects.toThrow(/cannot read at ref/);
  });

  it('commitFiles refuses an unsafe branch before it judges the path', async () => {
    disk.dir('C:\\repo\\.git');

    await expect(
      commitFiles(env, ROOT, '-x', [{ path: 'src\\a.ts', content: 'PROBE' }], 'm')
    ).rejects.toThrow(/unsafe branch name/);
  });

  it('commitFiles leaves the files before a refused path written', async () => {
    const files = [
      { path: 'first.ts', content: 'first' },
      { path: 'new\\b.ts', content: 'PROBE' },
    ];

    await commitFiles(env, ROOT, 'b', files, 'm').catch(() => {});

    expect(disk.text('C:\\repo\\first.ts')).toBe('first');
  });
});

describe("roots, by Windows's path rules", () => {
  const answers = {
    readFile: async (root: string, below: string) =>
      readFile(env, root, `${below}src/a.ts`).then((r) => r.kind === 'found' && r.content),
    writeFile: async (root: string, below: string) => {
      await writeFile(env, root, `${below}src/new.ts`, 'new', 'b', 'm');
      return disk.text('C:\\repo\\src\\new.ts');
    },
    listFiles: async (root: string, below: string) =>
      pathsOf(listFiles(env, root, `${below}src/deep`)),
  };
  const expected = (below: string) => ({
    readFile: 'src a',
    writeFile: 'new',
    listFiles: [`${below}src/deep/b.ts`],
  });
  const asked: (keyof typeof answers)[] = ['readFile', 'writeFile', 'listFiles'];

  it.each(cross(asked, ['c:\\REPO', 'C:/repo', 'C:\\repo\\']))(
    '%s answers for the root %s',
    async (verb, root) => {
      expect(await answers[verb](root, '')).toEqual(expected('')[verb]);
    }
  );

  it.each(asked)('%s answers for C:\\ as the root', async (verb) => {
    expect(await answers[verb]('C:\\', 'repo/')).toEqual(expected('repo/')[verb]);
  });

  it('readFile refuses a link to D:\\ when the root is C:\\', async () => {
    await expect(readFile(env, 'C:\\', 'to-d/other/a.ts')).rejects.toHaveProperty(
      'message',
      'readFile: to-d/other/a.ts escapes the root via a symlinked directory'
    );
  });
});
