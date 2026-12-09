import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { SourceApiError, type SourceEnv } from '../../src/index.js';
import {
  getDefaultBranch,
  readFile,
  listFiles,
  isFresh,
  ensureBranch,
  writeFile,
  ensureFork,
  openPullRequest,
  parseGithubRepoUrl,
  commitFiles,
  getRepoTree,
} from '../../src/github/index.js';

const env: SourceEnv = { token: 'test-token', forkOrg: 'verevoir' };
const originalFetch = globalThis.fetch;

interface FetchCall {
  url: string;
  init: RequestInit;
}

let calls: FetchCall[] = [];

function scriptFetch(
  scripts: Array<{
    matchPath?: RegExp;
    matchMethod?: string;
    status: number;
    body?: unknown;
    text?: string;
    headers?: Record<string, string>;
  }>
) {
  let i = 0;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const script = scripts[i++];
    if (!script) {
      throw new Error(`scriptFetch: ran out of scripts at call ${i} for ${url}`);
    }
    if (
      script.matchMethod &&
      (init?.method ?? 'GET').toUpperCase() !== script.matchMethod.toUpperCase()
    ) {
      throw new Error(
        `scriptFetch[${i - 1}]: method ${init?.method} does not match ${script.matchMethod}`
      );
    }
    if (script.matchPath && !script.matchPath.test(url)) {
      throw new Error(`scriptFetch[${i - 1}]: url ${url} does not match ${script.matchPath}`);
    }
    const responseBody = script.text ?? (script.body ? JSON.stringify(script.body) : '');
    return new Response(responseBody, { status: script.status, headers: script.headers });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  calls = [];
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  const open = servers;
  servers = [];
  await Promise.all(
    open.map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        })
    )
  );
});

interface Recorded {
  owner: string;
  path: string;
  authorization: string | undefined;
}

let servers: Server[] = [];

/** Starts a server on 127.0.0.1. One that is `tracked` is closed after the test
 * that started it; the run-wide stand-in is not, and is stopped by its owner. */
async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  tracked: boolean
) {
  const server = createServer(handler);
  if (tracked) servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const stop = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return { baseUrl: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}`, stop };
}

/** A stand-in GitHub for any owner of the repository `repo`: it answers 200 with
 * the JSON a route holds (a string is sent as is), keyed by the path below
 * /api/v3/repos/<owner>/repo/, 404 for anything else, and records each request. */
function githubHandler(routes: Record<string, unknown>, requests: Recorded[]) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const path = req.url ?? '';
    const m = /^\/api\/v3\/repos\/([^/]+)\/repo\/(.*)$/.exec(path);
    requests.push({ owner: m?.[1] ?? '', path, authorization: req.headers.authorization });
    const hit = m ? routes[m[2]] : undefined;
    if (hit === undefined) {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(typeof hit === 'string' ? hit : JSON.stringify(hit));
  };
}

/** What a call settles to: the kind it failed with and the requests made so far. */
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => ({ kind: 'resolved', requests: calls.length }),
    (e: unknown) => ({ kind: (e as SourceApiError).kind, requests: calls.length })
  );

describe('github adapter — baseUrl, against a stand-in GitHub', () => {
  const FILE = {
    type: 'file',
    content: Buffer.from('from the stand-in\n', 'utf8').toString('base64'),
    sha: 'file-sha',
  };
  const routes = {
    'contents/README.md?ref=main': FILE,
    'contents/broken.md?ref=main': '<html>',
    'branches/main': { commit: { commit: { tree: { sha: 'tree1' } } } },
    'git/trees/tree1?recursive=1': {
      tree: [
        { path: 'src', type: 'tree', sha: 't1' },
        { path: 'src/a.ts', type: 'blob', size: 3, sha: 'b1' },
        { path: 'README.md', type: 'blob', size: 5, sha: 'b2' },
      ],
      truncated: false,
    },
  };
  // One stand-in for the run; each test names its own owner and reads only the
  // requests that carry it.
  const seen: Recorded[] = [];
  let shared: Awaited<ReturnType<typeof listen>>;
  let ownerCount = 0;
  const nextOwner = () => `team-${++ownerCount}`;
  const requestsOf = (owner: string) => seen.filter((r) => r.owner === owner);
  const rows = [
    { label: 'its full URL', full: true },
    { label: 'the owner/repo shorthand', full: false },
  ];
  const named = (base: string, owner: string, full: boolean) =>
    full ? `${base}/${owner}/repo` : `${owner}/repo`;

  beforeAll(async () => {
    shared = await listen(githubHandler(routes, seen), false);
  });

  afterAll(async () => {
    await shared.stop();
  });

  it.each(rows)('reads the file content from the stand-in by $label', async ({ full }) => {
    const result = await readFile(
      { ...env, baseUrl: shared.baseUrl },
      named(shared.baseUrl, nextOwner(), full),
      'README.md',
      'main'
    );
    expect(result).toEqual({ kind: 'found', content: 'from the stand-in\n', sha: 'file-sha' });
  });

  it.each(rows)('lists every path of the tree from the stand-in by $label', async ({ full }) => {
    const tree = await getRepoTree(
      { ...env, baseUrl: shared.baseUrl },
      named(shared.baseUrl, nextOwner(), full),
      'main'
    );
    expect(tree.entries.map((e) => e.path)).toEqual(['src', 'src/a.ts', 'README.md']);
  });

  it('sends every request of a tree read to its path under /api/v3', async () => {
    const owner = nextOwner();
    await getRepoTree({ ...env, baseUrl: shared.baseUrl }, `${owner}/repo`, 'main');
    expect(requestsOf(owner).map((r) => r.path)).toEqual([
      `/api/v3/repos/${owner}/repo/branches/main`,
      `/api/v3/repos/${owner}/repo/git/trees/tree1?recursive=1`,
    ]);
  });

  it.each([
    {
      label: 'readFile by full URL',
      count: 1,
      run: (e: SourceEnv, r: string) => readFile(e, r, 'README.md', 'main'),
      full: true,
    },
    {
      label: 'readFile by shorthand',
      count: 1,
      run: (e: SourceEnv, r: string) => readFile(e, r, 'README.md', 'main'),
      full: false,
    },
    {
      label: 'getRepoTree by full URL',
      count: 2,
      run: (e: SourceEnv, r: string) => getRepoTree(e, r, 'main'),
      full: true,
    },
    {
      label: 'getRepoTree by shorthand',
      count: 2,
      run: (e: SourceEnv, r: string) => getRepoTree(e, r, 'main'),
      full: false,
    },
  ])('sends the token on every request of $label', async ({ count, run, full }) => {
    const owner = nextOwner();
    await run({ ...env, baseUrl: shared.baseUrl }, named(shared.baseUrl, owner, full));
    expect(requestsOf(owner).map((r) => r.authorization)).toEqual(
      Array(count).fill('Bearer test-token')
    );
  });

  it('gives unreachable and retryable for a baseUrl on this machine where nothing listens', async () => {
    const closed = await listen(githubHandler({}, []), true);
    await closed.stop();
    const err = await readFile(
      { ...env, baseUrl: closed.baseUrl },
      `${nextOwner()}/repo`,
      'README.md',
      'main'
    ).catch((e: unknown) => e as SourceApiError);
    expect({ kind: err.kind, retryable: err.retryable }).toEqual({
      kind: 'unreachable',
      retryable: true,
    });
  });

  it("names the API's host, not api.github.com, when a reply is not JSON", async () => {
    const err = await readFile(
      { ...env, baseUrl: shared.baseUrl },
      `${nextOwner()}/repo`,
      'broken.md',
      'main'
    ).catch((e: unknown) => e as SourceApiError);
    expect(err.message).toContain(`check no proxy is answering for ${shared.host}`);
  });

  it('does not carry the token through a redirect off the API’s origin', async () => {
    const targetSeen: Recorded[] = [];
    const target = await listen(githubHandler(routes, targetSeen), true);
    const forge = await listen((req, res) => {
      res.writeHead(302, { location: `${target.baseUrl}${req.url}` }).end();
    }, true);
    await readFile(
      { ...env, baseUrl: forge.baseUrl },
      `${nextOwner()}/repo`,
      'README.md',
      'main'
    ).catch(() => undefined);
    expect(targetSeen.map((r) => r.authorization)).toEqual([undefined]);
  });
});

describe('github adapter — the API base for a baseUrl', () => {
  it.each([
    { label: 'unset', baseUrl: undefined, api: 'https://api.github.com' },
    { label: 'empty', baseUrl: '', api: 'https://api.github.com' },
    {
      label: 'https://github.com',
      baseUrl: 'https://github.com',
      api: 'https://api.github.com',
    },
    {
      label: 'https://github.com with a trailing slash',
      baseUrl: 'https://github.com/',
      api: 'https://api.github.com',
    },
    {
      label: 'an Enterprise Server address',
      baseUrl: 'https://ghe.example.com',
      api: 'https://ghe.example.com/api/v3',
    },
    {
      label: 'an address with a path',
      baseUrl: 'https://ghe.example.com/git',
      api: 'https://ghe.example.com/git/api/v3',
    },
    {
      label: 'github.com with a path',
      baseUrl: 'https://github.com/gh',
      api: 'https://github.com/gh/api/v3',
    },
    {
      label: 'www.github.com',
      baseUrl: 'https://www.github.com',
      api: 'https://www.github.com/api/v3',
    },
  ])('sends to $api when baseUrl is $label', async ({ baseUrl, api }) => {
    scriptFetch([{ status: 200, body: { default_branch: 'trunk' } }]);
    await getDefaultBranch({ ...env, baseUrl }, 'foo/bar');
    expect(calls.map((c) => c.url)).toEqual([`${api}/repos/foo/bar`]);
  });
});

describe('github adapter — baseUrl, judged before any request', () => {
  const GHE = 'https://ghe.example.com/git';
  const withBase = (baseUrl: string): SourceEnv => ({ ...env, baseUrl });

  it.each([
    { label: 'on another host', url: 'https://other.example.org/git/t/r', base: GHE },
    { label: 'on another port', url: 'https://ghe.example.com:8443/git/t/r', base: GHE },
    { label: 'on another scheme', url: 'http://ghe.example.com/git/t/r', base: GHE },
    { label: 'outside baseUrl’s path', url: 'https://ghe.example.com/other/t/r', base: GHE },
    {
      label: 'sharing only a prefix of baseUrl’s path',
      url: 'https://ghe.example.com/gitx/t/r',
      base: GHE,
    },
    { label: 'on github.com with baseUrl elsewhere', url: 'https://github.com/t/r', base: GHE },
    {
      label: 'on http with baseUrl https://github.com',
      url: 'http://github.com/t/r',
      base: 'https://github.com',
    },
    {
      label: 'as an ssh:// URL with baseUrl https://github.com',
      url: 'ssh://git@github.com/t/r',
      base: 'https://github.com',
    },
  ])(
    'refuses as not-allowed, before any request, a repository URL $label',
    async ({ url, base }) => {
      scriptFetch([]);
      expect(await outcome(readFile(withBase(base), url, 'a', 'main'))).toEqual({
        kind: 'not-allowed',
        requests: 0,
      });
    }
  );

  it('reads an ssh address on github.com when baseUrl is https://github.com', async () => {
    scriptFetch([{ status: 200, body: { default_branch: 'trunk' } }]);
    await getDefaultBranch(withBase('https://github.com'), 'git@github.com:foo/bar');
    expect(calls.map((c) => c.url)).toEqual(['https://api.github.com/repos/foo/bar']);
  });

  it.each([
    { label: 'an Enterprise address', base: GHE, ssh: 'git@ghe.example.com:t/r' },
    {
      label: 'an Enterprise address, naming github.com',
      base: GHE,
      ssh: 'git@github.com:t/r',
    },
    {
      label: 'github.com with a path',
      base: 'https://github.com/gh',
      ssh: 'git@github.com:t/r',
    },
  ])(
    'refuses an ssh address as invalid-input, with no request, when baseUrl is $label',
    async ({ base, ssh }) => {
      scriptFetch([]);
      expect(await outcome(readFile(withBase(base), ssh, 'a', 'main'))).toEqual({
        kind: 'invalid-input',
        requests: 0,
      });
    }
  );

  it.each([
    { label: 'does not parse', base: 'forge.example.org' },
    { label: 'has a user part', base: 'https://user:pw@forge.example.org' },
    { label: 'has a password only', base: 'https://:pw@forge.example.org' },
    { label: 'has a query', base: 'https://forge.example.org?x=1' },
    { label: 'has a bare ?', base: 'https://forge.example.org/gl?' },
    { label: 'has a fragment', base: 'https://forge.example.org#a' },
  ])('refuses a baseUrl that $label as invalid-input, before any request', async ({ base }) => {
    scriptFetch([]);
    expect(await outcome(readFile(withBase(base), 'foo/bar', 'a', 'main'))).toEqual({
      kind: 'invalid-input',
      requests: 0,
    });
  });

  it.each([
    { label: 'is ftp:', base: 'ftp://forge.example.org' },
    { label: 'is file:', base: 'file:///srv/git' },
    { label: 'is http to example.com', base: 'http://example.com' },
    { label: 'is http to localhost.example', base: 'http://localhost.example' },
    { label: 'is http to 127.0.0.2', base: 'http://127.0.0.2' },
  ])('refuses a baseUrl that $label as not-allowed, before any request', async ({ base }) => {
    scriptFetch([]);
    expect(await outcome(readFile(withBase(base), 'foo/bar', 'a', 'main'))).toEqual({
      kind: 'not-allowed',
      requests: 0,
    });
  });

  it.each<{ label: string; kind: string; run: () => Promise<unknown> }>([
    {
      label: 'empty files with an ftp baseUrl',
      kind: 'invalid-input',
      run: () => commitFiles(withBase('ftp://h.example'), 'o/r', 'main', [], 'm'),
    },
    {
      label: 'an ftp baseUrl with a URL that does not parse',
      kind: 'not-allowed',
      run: () => readFile(withBase('ftp://h.example'), 'not a url at all', 'a'),
    },
  ])('checks in order with baseUrl set: $label gives $kind, with no request', async (row) => {
    scriptFetch([]);
    expect(await outcome(row.run())).toEqual({ kind: row.kind, requests: 0 });
  });

  it('refuses a URL that does not parse under a valid baseUrl as invalid-input, with no request', async () => {
    scriptFetch([]);
    expect(await outcome(readFile(withBase(GHE), 'not a url at all', 'a'))).toEqual({
      kind: 'invalid-input',
      requests: 0,
    });
  });

  it.each([
    { fn: 'getDefaultBranch', run: (e: SourceEnv, u: string) => getDefaultBranch(e, u) },
    { fn: 'readFile', run: (e: SourceEnv, u: string) => readFile(e, u, 'a', 'main') },
    { fn: 'listFiles', run: (e: SourceEnv, u: string) => listFiles(e, u, 'a', 'main') },
    { fn: 'getRepoTree', run: (e: SourceEnv, u: string) => getRepoTree(e, u, 'main') },
    { fn: 'isFresh', run: (e: SourceEnv, u: string) => isFresh(e, u, 'a', 'v', 'main') },
    { fn: 'ensureBranch', run: (e: SourceEnv, u: string) => ensureBranch(e, u, 'b') },
    { fn: 'writeFile', run: (e: SourceEnv, u: string) => writeFile(e, u, 'a', 'c', 'b', 'm') },
    { fn: 'ensureFork', run: (e: SourceEnv, u: string) => ensureFork(e, u) },
    {
      fn: 'openPullRequest',
      run: (e: SourceEnv, u: string) => openPullRequest(e, u, 'h', 'main', 't', 'b'),
    },
    {
      fn: 'commitFiles',
      run: (e: SourceEnv, u: string) => commitFiles(e, u, 'b', [{ path: 'a', content: 'c' }], 'm'),
    },
  ])(
    'refuses as not-allowed, before any request, a repository not under baseUrl given to $fn',
    async ({ run }) => {
      scriptFetch([]);
      expect(await outcome(run(withBase(GHE), 'https://github.com/t/r'))).toEqual({
        kind: 'not-allowed',
        requests: 0,
      });
    }
  );
});

describe('parseGithubRepoUrl', () => {
  it('parses https URLs with .git suffix', () => {
    expect(parseGithubRepoUrl('https://github.com/foo/bar.git')).toEqual({
      owner: 'foo',
      repo: 'bar',
    });
  });
  it('parses ssh URLs', () => {
    expect(parseGithubRepoUrl('git@github.com:foo/bar')).toEqual({
      owner: 'foo',
      repo: 'bar',
    });
  });
  it('parses owner/repo shorthand', () => {
    expect(parseGithubRepoUrl('foo/bar')).toEqual({ owner: 'foo', repo: 'bar' });
  });
  it('returns null for nonsense', () => {
    expect(parseGithubRepoUrl('not a url at all')).toBeNull();
  });

  const GHE = 'https://ghe.example.com';
  const TR = { owner: 't', repo: 'r' };

  it.each([
    { label: 'a full URL', input: `${GHE}/t/r`, base: GHE, expected: TR },
    { label: 'a full URL with .git', input: `${GHE}/t/r.git`, base: GHE, expected: TR },
    { label: 'a full URL with a trailing /', input: `${GHE}/t/r/`, base: GHE, expected: TR },
    {
      label: 'a full URL under a base with a trailing /',
      input: `${GHE}/t/r`,
      base: `${GHE}/`,
      expected: TR,
    },
    { label: 'the shorthand', input: 't/r', base: GHE, expected: TR },
    {
      label: 'a full URL under a base with a path',
      input: `${GHE}/git/t/r`,
      base: `${GHE}/git`,
      expected: TR,
    },
    {
      label: 'an ssh address with the github.com base',
      input: 'git@github.com:t/r',
      base: 'https://github.com',
      expected: TR,
    },
    {
      label: 'a full URL under the http stand-in',
      input: 'http://127.0.0.1:8080/t/r',
      base: 'http://127.0.0.1:8080',
      expected: TR,
    },
  ])('reads $label as owner t, repo r given a baseUrl', ({ input, base }) => {
    expect(parseGithubRepoUrl(input, base)).toEqual(TR);
  });

  it('treats an empty baseUrl as unset, reading a github.com URL', () => {
    expect(parseGithubRepoUrl('https://github.com/t/r', '')).toEqual(TR);
  });

  it.each([
    { label: 'one segment under the base', input: `${GHE}/t`, base: GHE },
    { label: 'a UI path below the repository', input: `${GHE}/t/r/tree/main`, base: GHE },
    {
      label: 'a UI path below the repository under the github.com base',
      input: 'https://github.com/t/r/tree/main',
      base: 'https://github.com',
    },
    { label: 'text that is no repository', input: 'not a url at all', base: GHE },
  ])('names no repository for $label given a baseUrl', ({ input, base }) => {
    expect(parseGithubRepoUrl(input, base)).toBeNull();
  });

  it.each([
    { label: 'the unset path', input: 'https://github.com/t/r.git/', base: undefined },
    { label: 'a full URL under a ghe baseUrl', input: `${GHE}/t/r.git/`, base: GHE },
    {
      label: 'a full URL under the github.com baseUrl',
      input: 'https://github.com/t/r.git/',
      base: 'https://github.com',
    },
    { label: 'the shorthand under a baseUrl', input: 't/r.git/', base: GHE },
    {
      label: 'an ssh address under the github.com baseUrl',
      input: 'git@github.com:t/r.git/',
      base: 'https://github.com',
    },
  ])('keeps .git in the repo name when a / follows it: $label', ({ input, base }) => {
    expect(parseGithubRepoUrl(input, base)).toEqual({ owner: 't', repo: 'r.git' });
  });

  it('throws not-allowed for a URL not under baseUrl', () => {
    expect(() => parseGithubRepoUrl('https://other.example.org/t/r', GHE)).toThrow(
      expect.objectContaining({ kind: 'not-allowed' })
    );
  });

  it('throws invalid-input for an ssh address under a baseUrl other than github.com', () => {
    expect(() => parseGithubRepoUrl('git@ghe.example.com:t/r', GHE)).toThrow(
      expect.objectContaining({ kind: 'invalid-input' })
    );
  });

  it.each([
    { label: 'a user part', base: 'https://u:p@ghe.example.com', kind: 'invalid-input' },
    { label: 'an ftp scheme', base: 'ftp://ghe.example.com', kind: 'not-allowed' },
  ])('throws $kind for a baseUrl with $label, as parseBaseUrl does', ({ base, kind }) => {
    expect(() => parseGithubRepoUrl('t/r', base)).toThrow(expect.objectContaining({ kind }));
  });

  it.each([
    {
      label: 'a URL not under baseUrl',
      input: 'https://other.example.org/t/r',
      remedy: /use a repository URL under baseUrl, or set baseUrl to the GitHub it is on/,
    },
    {
      label: 'an ssh address under another baseUrl',
      input: 'git@ghe.example.com:t/r',
      remedy: /give <baseUrl>\/<owner>\/<repo> or <owner>\/<repo>/,
    },
  ])('names the remedy when it refuses $label', ({ input, remedy }) => {
    expect(() => parseGithubRepoUrl(input, GHE)).toThrow(remedy);
  });

  it('names the remedy when a URL under baseUrl names no repository', async () => {
    scriptFetch([]);
    await expect(
      readFile({ ...env, baseUrl: GHE }, `${GHE}/t/r/tree/main`, 'a', 'main')
    ).rejects.toThrow(/give <baseUrl>\/<owner>\/<repo> or <owner>\/<repo>/);
  });
});

describe('getDefaultBranch', () => {
  it('returns the default_branch from the repo metadata', async () => {
    scriptFetch([{ status: 200, body: { default_branch: 'develop' } }]);
    const result = await getDefaultBranch(env, 'https://github.com/foo/bar');
    expect(result).toBe('develop');
    expect(calls[0].url).toBe('https://api.github.com/repos/foo/bar');
    expect(calls[0].init.method).toBe('GET');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-token');
  });

  it("falls back to 'main' when default_branch is missing", async () => {
    scriptFetch([{ status: 200, body: {} }]);
    expect(await getDefaultBranch(env, 'foo/bar')).toBe('main');
  });

  it('throws SourceApiError on 404', async () => {
    scriptFetch([{ status: 404, text: 'not found' }]);
    await expect(getDefaultBranch(env, 'foo/bar')).rejects.toBeInstanceOf(SourceApiError);
  });
});

describe('readFile', () => {
  it('decodes base64 content and returns the sha', async () => {
    scriptFetch([
      {
        status: 200,
        body: {
          type: 'file',
          content: Buffer.from('hello world\n', 'utf8').toString('base64'),
          sha: 'abc123',
        },
      },
    ]);
    const result = await readFile(env, 'foo/bar', 'README.md', 'feature-branch');
    if (result.kind !== 'found') throw new Error(`expected 'found', got ${result.kind}`);
    expect(result.content).toBe('hello world\n');
    expect(result.sha).toBe('abc123');
    expect(calls[0].url).toBe(
      'https://api.github.com/repos/foo/bar/contents/README.md?ref=feature-branch'
    );
  });

  it('throws when the path is a directory', async () => {
    scriptFetch([{ status: 200, body: [] }]);
    await expect(readFile(env, 'foo/bar', 'src')).rejects.toBeInstanceOf(SourceApiError);
  });

  it('throws SourceApiError with status=404 on missing file', async () => {
    scriptFetch([{ status: 404, text: 'not found' }]);
    try {
      await readFile(env, 'foo/bar', 'missing.txt');
      throw new Error('expected to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(SourceApiError);
      expect((err as SourceApiError).status).toBe(404);
    }
  });

  it("gives kind 'binary' with mediaType image/png, the right size and identical bytes, for a PNG fixture", async () => {
    const png = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52,
    ]);
    scriptFetch([
      {
        status: 200,
        body: { type: 'file', content: png.toString('base64'), sha: 'png-sha' },
      },
    ]);
    const result = await readFile(env, 'foo/bar', 'pic.png');
    if (result.kind !== 'binary') throw new Error(`expected 'binary', got ${result.kind}`);
    expect(result.mediaType).toBe('image/png');
    expect(result.size).toBe(png.length);
    expect(Buffer.from(result.bytes)).toEqual(png);
  });

  it("gives kind 'binary' with mediaType application/octet-stream for a NUL-containing non-image file", async () => {
    const data = Buffer.concat([
      Buffer.from('not an image'),
      Buffer.from([0x00]),
      Buffer.from('more'),
    ]);
    scriptFetch([
      {
        status: 200,
        body: { type: 'file', content: data.toString('base64'), sha: 'blob-sha' },
      },
    ]);
    const result = await readFile(env, 'foo/bar', 'blob.dat');
    if (result.kind !== 'binary') throw new Error(`expected 'binary', got ${result.kind}`);
    expect(result.mediaType).toBe('application/octet-stream');
    expect(result.size).toBe(data.length);
    expect(Buffer.from(result.bytes)).toEqual(data);
  });

  it('strips a UTF-8 BOM and returns the decoded text, not the BOM bytes', async () => {
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hello', 'utf8')]);
    scriptFetch([
      {
        status: 200,
        body: { type: 'file', content: withBom.toString('base64'), sha: 'bom-sha' },
      },
    ]);
    const result = await readFile(env, 'foo/bar', 'bom.txt');
    if (result.kind !== 'found') throw new Error(`expected 'found', got ${result.kind}`);
    expect(result.content).toBe('hello');
  });

  it('decodes UTF-16LE with a BOM as text, even though the bytes are full of NUL', async () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello', 'utf16le')]);
    scriptFetch([
      {
        status: 200,
        body: { type: 'file', content: utf16.toString('base64'), sha: 'u16-sha' },
      },
    ]);
    const result = await readFile(env, 'foo/bar', 'utf16.txt');
    if (result.kind !== 'found') throw new Error(`expected 'found', got ${result.kind}`);
    expect(result.content).toBe('hello');
  });

  it('gives binary octet-stream for invalid UTF-8 with no recognised signature and no NUL byte', async () => {
    const invalid = Buffer.concat([
      Buffer.from('plain text start, no signature here: '),
      Buffer.from([0xc3, 0x28]),
      Buffer.from(' more text after the bad byte'),
    ]);
    expect(invalid.includes(0x00)).toBe(false);
    scriptFetch([
      {
        status: 200,
        body: { type: 'file', content: invalid.toString('base64'), sha: 'inv-sha' },
      },
    ]);
    const result = await readFile(env, 'foo/bar', 'invalid.dat');
    if (result.kind !== 'binary') throw new Error(`expected 'binary', got ${result.kind}`);
    expect(result.mediaType).toBe('application/octet-stream');
  });

  it('reads ordinary text starting with a WEAK signature prefix ("BM") as text, unchanged', async () => {
    const text = 'BMW notes on the quarterly report.\n';
    scriptFetch([
      {
        status: 200,
        body: {
          type: 'file',
          content: Buffer.from(text, 'utf8').toString('base64'),
          sha: 'weak-sha',
        },
      },
    ]);
    const result = await readFile(env, 'foo/bar', 'weak.txt');
    if (result.kind !== 'found') throw new Error(`expected 'found', got ${result.kind}`);
    expect(result.content).toBe(text);
  });

  it('a WEAK signature match ("BM") whose content also fails the text floor (invalid UTF-8, no NUL) is binary, not text', async () => {
    const fixture = Buffer.concat([
      Buffer.from('BM', 'ascii'),
      Buffer.from([0xc3, 0x28]),
      Buffer.from('padding so this is not a tiny buffer', 'ascii'),
    ]);
    expect(fixture.includes(0x00)).toBe(false);
    scriptFetch([
      {
        status: 200,
        body: { type: 'file', content: fixture.toString('base64'), sha: 'weak-invalid-sha' },
      },
    ]);
    const result = await readFile(env, 'foo/bar', 'weak-invalid.dat');
    if (result.kind !== 'binary') throw new Error(`expected 'binary', got ${result.kind}`);
    expect(result.mediaType).toBe('image/bmp');
  });

  it('reads non-ASCII UTF-8 text byte-for-byte unchanged (binary detection does not touch real text)', async () => {
    const text = 'héllo wörld — 日本語\n';
    scriptFetch([
      {
        status: 200,
        body: {
          type: 'file',
          content: Buffer.from(text, 'utf8').toString('base64'),
          sha: 'intl-sha',
        },
      },
    ]);
    const result = await readFile(env, 'foo/bar', 'intl.md');
    if (result.kind !== 'found') throw new Error(`expected 'found', got ${result.kind}`);
    expect(result.content).toBe(text);
  });
});

describe('isFresh', () => {
  it('returns true when current blob sha matches the cached version', async () => {
    scriptFetch([
      {
        status: 200,
        body: {
          type: 'file',
          content: Buffer.from('payload', 'utf8').toString('base64'),
          sha: 'cached-sha',
        },
      },
    ]);
    await expect(isFresh(env, 'foo/bar', 'README.md', 'cached-sha', 'main')).resolves.toBe(true);
  });

  it('returns false when the blob sha has moved', async () => {
    scriptFetch([
      {
        status: 200,
        body: {
          type: 'file',
          content: Buffer.from('payload', 'utf8').toString('base64'),
          sha: 'newer-sha',
        },
      },
    ]);
    await expect(isFresh(env, 'foo/bar', 'README.md', 'older-sha', 'main')).resolves.toBe(false);
  });

  it('returns false when the path no longer resolves (404)', async () => {
    scriptFetch([{ status: 404, text: 'not found' }]);
    await expect(isFresh(env, 'foo/bar', 'gone.md', 'whatever', 'main')).resolves.toBe(false);
  });

  it('propagates non-404 errors', async () => {
    scriptFetch([{ status: 500, text: 'boom' }]);
    await expect(isFresh(env, 'foo/bar', 'README.md', 'sha', 'main')).rejects.toBeInstanceOf(
      SourceApiError
    );
  });
});

describe('isFresh — BOM and binary content behave like any other file', () => {
  it('BOM file: true for the recorded sha, false once GitHub reports it has moved', async () => {
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hello', 'utf8')]);
    scriptFetch([
      {
        status: 200,
        body: { type: 'file', content: withBom.toString('base64'), sha: 'bom-sha-1' },
      },
    ]);
    await expect(isFresh(env, 'foo/bar', 'bom.txt', 'bom-sha-1', 'main')).resolves.toBe(true);
    scriptFetch([
      {
        status: 200,
        body: { type: 'file', content: withBom.toString('base64'), sha: 'bom-sha-2' },
      },
    ]);
    await expect(isFresh(env, 'foo/bar', 'bom.txt', 'bom-sha-1', 'main')).resolves.toBe(false);
  });

  it('binary file: true for the recorded sha, false once GitHub reports it has moved', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    scriptFetch([
      {
        status: 200,
        body: { type: 'file', content: png.toString('base64'), sha: 'png-sha-1' },
      },
    ]);
    await expect(isFresh(env, 'foo/bar', 'pic.png', 'png-sha-1', 'main')).resolves.toBe(true);
    scriptFetch([
      {
        status: 200,
        body: { type: 'file', content: png.toString('base64'), sha: 'png-sha-2' },
      },
    ]);
    await expect(isFresh(env, 'foo/bar', 'pic.png', 'png-sha-1', 'main')).resolves.toBe(false);
  });
});

describe('listFiles', () => {
  it('maps the directory entries into a clean shape', async () => {
    scriptFetch([
      {
        status: 200,
        body: [
          { name: 'README.md', type: 'file', path: 'README.md', sha: 'a' },
          { name: 'src', type: 'dir', path: 'src', sha: 'b' },
          { name: 'symlinkto', type: 'symlink', path: 'symlinkto', sha: 'c' },
        ],
      },
    ]);
    const entries = await listFiles(env, 'foo/bar', '', 'main');
    expect(entries).toEqual([
      { name: 'README.md', type: 'file', path: 'README.md', sha: 'a' },
      { name: 'src', type: 'dir', path: 'src', sha: 'b' },
      { name: 'symlinkto', type: 'symlink', path: 'symlinkto', sha: 'c' },
    ]);
  });

  it('throws when the path is a file (single object response)', async () => {
    scriptFetch([
      {
        status: 200,
        body: { type: 'file', name: 'README.md', sha: 'a', content: '' },
      },
    ]);
    await expect(listFiles(env, 'foo/bar', 'README.md')).rejects.toThrow(/not a directory/);
  });
});

describe('ensureBranch', () => {
  it('does nothing when the branch already exists', async () => {
    scriptFetch([{ status: 200, body: { object: { sha: 'abc' } } }]);
    await ensureBranch(env, 'foo/bar', 'aigency/TP-5');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.github.com/repos/foo/bar/git/refs/heads/aigency/TP-5');
  });

  it("creates the branch off the repo's default when missing", async () => {
    scriptFetch([
      { status: 404, text: '' },
      { status: 200, body: { default_branch: 'main' } },
      { status: 200, body: { object: { sha: 'main-sha' } } },
      { status: 201, body: {} },
    ]);
    await ensureBranch(env, 'foo/bar', 'aigency/TP-5');
    expect(calls).toHaveLength(4);
    const post = calls[3];
    expect(post.init.method).toBe('POST');
    expect(post.url).toBe('https://api.github.com/repos/foo/bar/git/refs');
    expect(JSON.parse(post.init.body as string)).toEqual({
      ref: 'refs/heads/aigency/TP-5',
      sha: 'main-sha',
    });
  });
});

describe('writeFile', () => {
  it('updates an existing file with prior sha', async () => {
    scriptFetch([
      { status: 200, body: { object: { sha: 'x' } } },
      {
        status: 200,
        body: {
          type: 'file',
          content: Buffer.from('old', 'utf8').toString('base64'),
          sha: 'prior-sha',
        },
      },
      { status: 200, body: {} },
    ]);
    await writeFile(env, 'foo/bar', 'src/x.ts', 'new content', 'aigency/TP-5', 'Update x.ts');
    const put = calls[2];
    expect(put.init.method).toBe('PUT');
    expect(put.url).toBe('https://api.github.com/repos/foo/bar/contents/src/x.ts');
    const body = JSON.parse(put.init.body as string);
    expect(body.message).toBe('Update x.ts');
    expect(body.branch).toBe('aigency/TP-5');
    expect(body.sha).toBe('prior-sha');
    expect(Buffer.from(body.content, 'base64').toString('utf8')).toBe('new content');
  });

  it('creates a new file when the path does not exist (no prior sha)', async () => {
    scriptFetch([
      { status: 200, body: { object: { sha: 'x' } } },
      { status: 404, text: '' },
      { status: 201, body: {} },
    ]);
    await writeFile(env, 'foo/bar', 'src/new.ts', 'hello', 'aigency/TP-5', 'Create new.ts');
    const put = calls[2];
    const body = JSON.parse(put.init.body as string);
    expect(body.sha).toBeUndefined();
  });
});

describe('ensureFork', () => {
  it('POSTs to /repos/{owner}/{repo}/forks with the org and returns the fork clone_url', async () => {
    scriptFetch([
      {
        status: 202,
        body: { clone_url: 'https://github.com/verevoir/bar.git' },
      },
    ]);
    const url = await ensureFork(env, 'foo/bar');
    expect(url).toBe('https://github.com/verevoir/bar.git');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      organization: 'verevoir',
    });
  });
});

describe('openPullRequest', () => {
  it('POSTs the PR with title/body/head/base and returns html_url', async () => {
    scriptFetch([
      {
        status: 201,
        body: { html_url: 'https://github.com/foo/bar/pull/42' },
      },
    ]);
    const url = await openPullRequest(
      env,
      'foo/bar',
      'verevoir:aigency/TP-5',
      'main',
      'Add x',
      'Body'
    );
    expect(url).toBe('https://github.com/foo/bar/pull/42');
    const body = JSON.parse(calls[0].init.body as string);
    expect(body).toEqual({
      title: 'Add x',
      body: 'Body',
      head: 'verevoir:aigency/TP-5',
      base: 'main',
    });
  });
});

describe('commitFiles (atomic multi-file via the Git Data API)', () => {
  it('throws on an empty files array', async () => {
    await expect(commitFiles(env, 'https://github.com/o/r', 'main', [], 'msg')).rejects.toThrow(
      /must not be empty/
    );
  });

  it('creates blobs, a tree on the base, a commit on the tip, and moves the ref', async () => {
    scriptFetch([
      {
        matchMethod: 'GET',
        matchPath: /git\/refs\/heads\/main$/,
        status: 200,
        body: { object: { sha: 'tip' } },
      },
      {
        matchMethod: 'GET',
        matchPath: /git\/refs\/heads\/main$/,
        status: 200,
        body: { object: { sha: 'tip' } },
      },
      {
        matchMethod: 'GET',
        matchPath: /git\/commits\/tip$/,
        status: 200,
        body: { tree: { sha: 'basetree' } },
      },
      { matchMethod: 'POST', matchPath: /git\/blobs$/, status: 201, body: { sha: 'blobA' } },
      { matchMethod: 'POST', matchPath: /git\/blobs$/, status: 201, body: { sha: 'blobB' } },
      { matchMethod: 'POST', matchPath: /git\/trees$/, status: 201, body: { sha: 'newtree' } },
      { matchMethod: 'POST', matchPath: /git\/commits$/, status: 201, body: { sha: 'newcommit' } },
      { matchMethod: 'PATCH', matchPath: /git\/refs\/heads\/main$/, status: 200, body: {} },
    ]);

    await commitFiles(
      env,
      'https://github.com/o/r',
      'main',
      [
        { path: 'a.txt', content: 'AAA' },
        { path: 'dir/b.txt', content: 'BBB' },
      ],
      'atomic commit'
    );

    const treeCall = calls.find((c) => /git\/trees$/.test(c.url))!;
    const treeBody = JSON.parse(treeCall.init.body as string);
    expect(treeBody.base_tree).toBe('basetree');
    expect(treeBody.tree).toEqual([
      { path: 'a.txt', mode: '100644', type: 'blob', sha: 'blobA' },
      { path: 'dir/b.txt', mode: '100644', type: 'blob', sha: 'blobB' },
    ]);

    const commitCall = calls.find(
      (c) => /git\/commits$/.test(c.url) && (c.init.method ?? '').toUpperCase() === 'POST'
    )!;
    expect(JSON.parse(commitCall.init.body as string)).toMatchObject({
      message: 'atomic commit',
      tree: 'newtree',
      parents: ['tip'],
    });

    const patchCall = calls.find((c) => (c.init.method ?? '').toUpperCase() === 'PATCH')!;
    expect(JSON.parse(patchCall.init.body as string)).toEqual({ sha: 'newcommit' });
  });
});

// getRepoTree had no coverage at all, which is how it came to resolve `ref`
// differently from readFile and listFiles beside it.
describe('getRepoTree resolves the ref the same way its neighbours do', () => {
  const treeBody = {
    tree: [{ path: 'src/a.ts', type: 'blob', size: 10, sha: 'blob1' }],
    truncated: false,
  };
  const branchBody = { commit: { commit: { tree: { sha: 'tree1' } } } };

  it('treats an EMPTY-STRING ref as omitted, and resolves the default branch', async () => {
    // THE ONE THAT COVERS THE FIX. Reverting to `??` fails this test and only
    // this test — the other three pass a truthy ref or none, where `||` and
    // `??` agree. Verified by re-applying the defect and watching it go red.
    scriptFetch([
      { status: 200, body: { default_branch: 'main' } },
      { status: 200, body: branchBody },
      { status: 200, body: treeBody },
    ]);

    const tree = await getRepoTree(env, 'foo/bar', '');

    expect(tree.entries).toHaveLength(1);
    expect(calls[1].url, 'it asked for a branch with no name').toBe(
      'https://api.github.com/repos/foo/bar/branches/main'
    );
  });

  it('treats an omitted ref the same way', async () => {
    scriptFetch([
      { status: 200, body: { default_branch: 'main' } },
      { status: 200, body: branchBody },
      { status: 200, body: treeBody },
    ]);

    await getRepoTree(env, 'foo/bar');

    expect(calls[1].url).toBe('https://api.github.com/repos/foo/bar/branches/main');
  });

  it('uses an explicit ref as given, without asking for the default branch', async () => {
    scriptFetch([
      { status: 200, body: branchBody },
      { status: 200, body: treeBody },
    ]);

    await getRepoTree(env, 'foo/bar', 'feature-branch');

    expect(calls[0].url).toBe('https://api.github.com/repos/foo/bar/branches/feature-branch');
  });

  it('throws rather than returning an empty tree when no tree sha resolves', async () => {
    // NOT coverage of the ref fix — it passes a truthy ref, where `||` and `??`
    // behave identically, so reverting the fix leaves this green. It covers
    // pre-existing behaviour that had no test: an empty entry list and "the
    // branch did not resolve" are different answers, and this pins that the
    // second is raised rather than returned as the first.
    scriptFetch([{ status: 200, body: { commit: {} } }]);

    await expect(getRepoTree(env, 'foo/bar', 'main')).rejects.toBeInstanceOf(SourceApiError);
  });
});

describe('github adapter — failure kinds', () => {
  type Scripts = Parameters<typeof scriptFetch>[0];

  /** The error a call rejects with; a call that succeeds fails the test. */
  const failure = (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error('expected a failure');
      },
      (e: unknown) => e as SourceApiError
    );

  const stubThrow = (error: unknown) => {
    globalThis.fetch = vi.fn(async () => {
      throw error;
    }) as unknown as typeof fetch;
  };

  const stubReply = (reply: () => Response) => {
    globalThis.fetch = vi.fn(async () => reply()) as unknown as typeof fetch;
  };

  const read = (e: SourceEnv = env) => readFile(e, 'o/r', 'a');
  const ONE_FILE = [{ path: 'a.txt', content: 'A' }];
  const commit = () => commitFiles(env, 'o/r', 'main', ONE_FILE, 'm');

  it.each<[number, string, string, boolean, Record<string, string>]>([
    [401, '', 'refused', false, {}],
    [403, '', 'refused', false, {}],
    [403, ' with x-ratelimit-remaining: 5', 'refused', false, { 'x-ratelimit-remaining': '5' }],
    [403, ' with x-ratelimit-remaining: 0', 'rate-limited', true, { 'x-ratelimit-remaining': '0' }],
    [403, ' with retry-after', 'rate-limited', true, { 'retry-after': '60' }],
    [409, '', 'rejected', false, {}],
    [422, '', 'rejected', false, {}],
    [429, '', 'rate-limited', true, {}],
    [500, '', 'unavailable', true, {}],
    [503, ' with retry-after', 'unavailable', true, { 'retry-after': '60' }],
  ])(
    'maps HTTP %i%s to %s, retryable: %s, keeping status and the body as detail',
    async (status, _with, kind, retryable, headers) => {
      scriptFetch([{ status, headers, text: 'boom' }]);
      const err = await failure(read());
      expect(err).toMatchObject({ kind, retryable, status, detail: 'boom' });
    }
  );

  it('maps HTTP 404 to not-found, not retryable, with no detail', async () => {
    scriptFetch([{ status: 404, text: 'boom' }]);
    const err = await failure(read());
    expect({
      kind: err.kind,
      retryable: err.retryable,
      status: err.status,
      detail: err.detail,
    }).toEqual({ kind: 'not-found', retryable: false, status: 404, detail: undefined });
  });

  it('cuts the body kept as detail to 300 characters', async () => {
    scriptFetch([{ status: 422, text: 'y'.repeat(400) }]);
    const err = await failure(read());
    expect(err.detail).toBe('y'.repeat(300));
  });

  it('reports a request with no answer as unreachable and retryable, with the platform error as cause', async () => {
    const refused = new TypeError('fetch failed');
    stubThrow(refused);
    const err = await failure(read());
    expect({ kind: err.kind, retryable: err.retryable, keptCause: err.cause === refused }).toEqual({
      kind: 'unreachable',
      retryable: true,
      keptCause: true,
    });
  });

  it("keeps the platform error's text out of the message", async () => {
    stubThrow(new TypeError('fetch failed'));
    const err = await failure(read());
    expect(err.message).not.toContain('fetch failed');
  });

  it('gives unreachable, keeping status, when the body breaks off', async () => {
    stubReply(
      () =>
        new Response(new ReadableStream({ start: (c) => c.error(new TypeError('terminated')) }), {
          status: 200,
        })
    );
    const err = await failure(read());
    expect(err).toMatchObject({ kind: 'unreachable', status: 200 });
  });

  it('gives malformed-reply for a 2xx body that is not JSON, keeping status, no detail, the parse error as cause', async () => {
    scriptFetch([{ status: 200, text: '<html>' }]);
    const err = await failure(read());
    expect({
      kind: err.kind,
      status: err.status,
      detail: err.detail,
      cause: (err.cause as Error).name,
    }).toEqual({ kind: 'malformed-reply', status: 200, detail: undefined, cause: 'SyntaxError' });
  });

  it('keeps the body that is not JSON out of the message', async () => {
    scriptFetch([{ status: 200, text: '<html>' }]);
    const err = await failure(read());
    expect(err.message).not.toContain('<html>');
  });

  const ok = (body: unknown) => ({ status: 200, body });
  const ref = ok({ object: { sha: 'tip' } });
  const baseCommit = ok({ tree: { sha: 'basetree' } });

  it.each<[string, Scripts, () => Promise<unknown>]>([
    ['any reply (a null body)', [{ status: 200, text: 'null' }], () => read()],
    [
      'the branch reply of getRepoTree',
      [ok({ commit: {} })],
      () => getRepoTree(env, 'o/r', 'main'),
    ],
    [
      'the default ref of ensureBranch',
      [{ status: 404 }, ok({ default_branch: 'main' }), ok({ object: {} })],
      () => ensureBranch(env, 'o/r', 'feat'),
    ],
    ['the fork reply', [ok({})], () => ensureFork(env, 'o/r')],
    ['the PR reply', [ok({})], () => openPullRequest(env, 'o/r', 'h', 'main', 'T', 'B')],
    ['the branch tip of commitFiles', [ref, ok({ object: {} })], commit],
    ['the tip commit of commitFiles', [ref, ref, ok({})], commit],
    ['the blob reply of commitFiles', [ref, ref, baseCommit, ok({})], commit],
    ['the tree reply of commitFiles', [ref, ref, baseCommit, ok({ sha: 'blob' }), ok({})], commit],
    [
      'the commit reply of commitFiles',
      [ref, ref, baseCommit, ok({ sha: 'blob' }), ok({ sha: 'tree' }), ok({})],
      commit,
    ],
  ])('gives malformed-reply when %s lacks what it needs', async (_reply, scripts, call) => {
    scriptFetch(scripts);
    const err = await failure(call());
    expect({ kind: err.kind, requests: calls.length }).toEqual({
      kind: 'malformed-reply',
      requests: scripts.length,
    });
  });

  it.each<[string, Scripts, () => Promise<unknown>]>([
    ['readFile meets a directory', [ok([])], () => read()],
    ['readFile meets a submodule', [ok({ type: 'submodule' })], () => read()],
    ['readFile meets a reply with no type', [ok({})], () => read()],
    ['isFresh meets a directory', [ok([])], () => isFresh(env, 'o/r', 'src', 'v')],
    ['isFresh meets a submodule', [ok({ type: 'submodule' })], () => isFresh(env, 'o/r', 'm', 'v')],
    ['listFiles meets a file', [ok({ type: 'file' })], () => listFiles(env, 'o/r', 'a')],
  ])('gives wrong-type when %s', async (_case, scripts, call) => {
    scriptFetch(scripts);
    const err = await failure(call());
    expect(err.kind).toBe('wrong-type');
  });

  it.each<[string, () => Promise<unknown>]>([
    ['the URL does not parse', () => readFile(env, 'not a url at all', 'a')],
    ['files is empty', () => commitFiles(env, 'o/r', 'main', [], 'm')],
  ])('refuses as invalid-input, before any request, when %s', async (_case, call) => {
    scriptFetch([]);
    const err = await failure(call());
    expect({ kind: err.kind, requests: calls.length }).toEqual({
      kind: 'invalid-input',
      requests: 0,
    });
  });

  it.each<[string, () => void, RegExp]>([
    [
      'no answer comes',
      () => stubThrow(new TypeError('fetch failed')),
      /check the network, then retry/,
    ],
    [
      'the reply is not JSON',
      () => scriptFetch([{ status: 200, text: '<html>' }]),
      /check no proxy is answering/,
    ],
    ['GitHub rate-limits', () => scriptFetch([{ status: 429 }]), /wait before trying again/],
  ])('names what to do in the message when %s', async (_case, arrange, remedy) => {
    arrange();
    const err = await failure(read());
    expect(err.message).toMatch(remedy);
  });

  /** A value only GitHub's replies hold. */
  const FORGE = 'forge-sentinel';
  const forgeDefault = ok({ default_branch: FORGE });
  const forgeTip = ok({ object: { sha: FORGE } });

  it.each<[string, string, Scripts, () => Promise<unknown>]>([
    ['readFile meets a non-file', 'wrong-type', [ok({ type: FORGE })], () => read()],
    [
      'isFresh meets a non-file',
      'wrong-type',
      [ok({ type: FORGE })],
      () => isFresh(env, 'o/r', 'a', 'v'),
    ],
    [
      'the default branch cannot be fetched',
      'unavailable',
      [forgeDefault, { status: 500 }],
      () => getRepoTree(env, 'o/r'),
    ],
    [
      'the default branch has no tree SHA',
      'malformed-reply',
      [forgeDefault, ok({ commit: {} })],
      () => getRepoTree(env, 'o/r'),
    ],
    [
      'the tree cannot be fetched',
      'unavailable',
      [ok({ commit: { commit: { tree: { sha: FORGE } } } }), { status: 500 }],
      () => getRepoTree(env, 'o/r', 'main'),
    ],
    [
      'the default ref cannot be fetched',
      'unavailable',
      [{ status: 404 }, forgeDefault, { status: 500 }],
      () => ensureBranch(env, 'o/r', 'feat'),
    ],
    [
      'the default ref has no SHA',
      'malformed-reply',
      [{ status: 404 }, forgeDefault, ok({ object: {} })],
      () => ensureBranch(env, 'o/r', 'feat'),
    ],
    ['the tip commit cannot be fetched', 'unavailable', [ref, forgeTip, { status: 500 }], commit],
    ['the tip commit has no tree', 'malformed-reply', [ref, forgeTip, ok({})], commit],
  ])("keeps GitHub's text out of the message when %s", async (_case, kind, scripts, call) => {
    scriptFetch(scripts);
    const err = await failure(call());
    expect({ kind: err.kind, carried: err.message.includes(FORGE) }).toEqual({
      kind,
      carried: false,
    });
  });

  it.each<[string, (e: SourceEnv) => Promise<unknown>]>([
    [
      'a status is refused',
      (e) => {
        scriptFetch([{ status: 403, text: 'no' }]);
        return read(e);
      },
    ],
    [
      'a path is not found',
      (e) => {
        scriptFetch([{ status: 404 }]);
        return read(e);
      },
    ],
    [
      'no answer comes',
      (e) => {
        stubThrow(new TypeError('fetch failed'));
        return read(e);
      },
    ],
    [
      'the reply is not JSON',
      (e) => {
        scriptFetch([{ status: 200, text: '<html>' }]);
        return read(e);
      },
    ],
    [
      'the reply lacks a field',
      (e) => {
        scriptFetch([ok({})]);
        return ensureFork(e, 'o/r');
      },
    ],
    [
      'the path is of the wrong type',
      (e) => {
        scriptFetch([ok([])]);
        return read(e);
      },
    ],
    ['the URL does not parse', (e) => readFile(e, 'not a url at all', 'a')],
    ['files is empty', (e) => commitFiles(e, 'o/r', 'main', [], 'm')],
  ])('keeps the token out of message, detail and cause when %s', async (_case, call) => {
    const err = await failure(call({ token: 'SENTINEL-TOKEN', forkOrg: 'verevoir' }));
    expect([err.message, err.detail, String(err.cause)].join('\n')).not.toContain('SENTINEL-TOKEN');
  });
});

// fetchContentsMeta (the metadata-only GET behind isFresh and writeFile's
// prior-sha lookup) has its own directory/type guards, identical in shape to
// readFile's -- but reached through a different caller here, never readFile.
describe('isFresh — fetchContentsMeta guards (reached through isFresh, not readFile)', () => {
  it('throws, naming the path, when it resolves to a directory -- fetchContentsMeta rejects before isFresh ever compares a sha', async () => {
    scriptFetch([{ status: 200, body: [] }]); // an array body means "this is a directory"
    await expect(isFresh(env, 'foo/bar', 'src', 'whatever', 'main')).rejects.toThrow(
      /src is a directory, not a file/
    );
  });

  it('throws, naming the path, when it resolves to a non-file type (e.g. a submodule)', async () => {
    scriptFetch([{ status: 200, body: { type: 'submodule', sha: 'sub-sha' } }]);
    await expect(isFresh(env, 'foo/bar', 'vendor/lib', 'whatever', 'main')).rejects.toThrow(
      /vendor\/lib is not a file/
    );
  });
});

describe('writeFile — fetchContentsMeta guards (reached through writeFile, not readFile)', () => {
  it('throws, naming the path, when the target resolves to a directory, and never issues the PUT', async () => {
    scriptFetch([
      { status: 200, body: { object: { sha: 'x' } } }, // ensureBranch: branch exists
      { status: 200, body: [] }, // fetchContentsMeta: directory
    ]);
    await expect(
      writeFile(env, 'foo/bar', 'src', 'new content', 'aigency/TP-5', 'msg')
    ).rejects.toThrow(/src is a directory, not a file/);
    expect(calls).toHaveLength(2); // confirms the PUT (a 3rd call) never happened
  });

  it('throws, naming the path, when the target resolves to a non-file type, and never issues the PUT', async () => {
    scriptFetch([
      { status: 200, body: { object: { sha: 'x' } } },
      { status: 200, body: { type: 'submodule', sha: 'sub-sha' } },
    ]);
    await expect(
      writeFile(env, 'foo/bar', 'vendor/lib', 'new content', 'aigency/TP-5', 'msg')
    ).rejects.toThrow(/vendor\/lib is not a file/);
    expect(calls).toHaveLength(2);
  });
});
