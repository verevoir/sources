// @verevoir/sources/github — GitHub adapter
//
// Implements the SourceAdapter contract over GitHub's REST + Git Data
// APIs using native fetch. No SDK dependency — fetch is enough for
// what we do (reads, single-file writes via the Contents API, branch
// + fork primitives, PR opens).
//
// Auth: every call needs an env with a bearer token (GitHub PAT or
// App-installation token). Permissions required for full coverage:
// contents read+write, workflows (if touching .github/workflows/*),
// pull-requests write. Read-only callers can skip the write permissions.
//
// Hosts, with `env.baseUrl` unset: github.com URLs, an ssh address on
// github.com and `<owner>/<repo>`, all sent to api.github.com.
//
// With `env.baseUrl` set (README "Another GitHub: `baseUrl`" has the rest):
// github.com serves its API on another host, so its API is api.github.com; an
// ssh address names no scheme or port, so it is read only for github.com. The
// token goes wherever `baseUrl` points. Every request is addressed to the API's
// origin; a redirect off it is followed without the token, as fetch strips
// `Authorization` on a cross-origin redirect.
//
// What this is NOT: a general-purpose Octokit replacement. Functions
// here cover the SourceAdapter shape (read, list, tree, write, branch,
// fork, PR open).
//
// Failures are `SourceApiError` with a `kind`; README "## Errors" lists them.

import {
  SourceApiError,
  type SourceFailureKind,
  type SourceEnv,
  type ReadFileResult,
  type DirEntry,
  type RepoTree,
  type TreeEntry,
} from '../index.js';
import { classifyFileContent } from '../binary.js';
import { parseBaseUrl, basePath, underBase } from '../base-url.js';

const GH_API = 'https://api.github.com';
const GH_API_VERSION = '2022-11-28';

interface RepoCoords {
  owner: string;
  repo: string;
}

/** True for the one address whose API is on another host, and whose ssh
 * address is read. */
function isGithubDotCom(base: URL): boolean {
  return base.origin === 'https://github.com' && basePath(base) === '';
}

/** The API base for a judged `baseUrl` (undefined: unset). github.com serves its
 * API on another host; GitHub Enterprise Server, and a stand-in for it, serve
 * it under `/api/v3` of their own address. */
function apiBaseFor(base: URL | undefined): string {
  if (!base || isGithubDotCom(base)) return GH_API;
  return `${base.origin}${basePath(base)}/api/v3`;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const SCP_SSH = /^[^@\s/]+@[^:\s/]+:/;
const SSH_GITHUB = /^git@github\.com:([^/]+)\/([^/]+)$/i;

/** `.git` is removed before a trailing `/`, in every reading of an address, with
 * `baseUrl` and without, so a `baseUrl` never changes which repository an input
 * names. */
function stripSuffixes(s: string): string {
  return s.replace(/\.git$/, '').replace(/\/$/, '');
}

/** Parses a GitHub repo identifier into owner + repo, or null when nothing
 * names a repository. Without `baseUrl` it accepts:
 * - `https://github.com/<owner>/<repo>` (with or without `.git` / trailing slash)
 * - `git@github.com:<owner>/<repo>`
 * - `<owner>/<repo>` shorthand.
 *
 * With `baseUrl` (judged by `parseBaseUrl`, whose refusals it throws) it accepts
 * `<baseUrl>/<owner>/<repo>` (with or without `.git` / trailing slash) and
 * `<owner>/<repo>`, read as lying under `baseUrl`; an ssh address only where
 * `baseUrl` is `https://github.com`. It then also throws `SourceApiError`:
 * `not-allowed` for a URL not under `baseUrl`, `invalid-input` for an ssh address
 * under any other `baseUrl`. */
export function parseGithubRepoUrl(input: string, baseUrl?: string): RepoCoords | null {
  const base = baseUrl ? parseBaseUrl(baseUrl) : undefined;
  if (base) return parseUnderBase(input.trim(), base);
  const trimmed = stripSuffixes(input.trim());
  const httpsMatch = trimmed.match(/^https?:\/\/github\.com\/([^/?#]+)\/([^/?#]+)/i);
  if (httpsMatch) {
    return { owner: httpsMatch[1], repo: httpsMatch[2] };
  }
  const sshMatch = trimmed.match(/^git@github\.com:([^/]+)\/([^/]+)$/i);
  if (sshMatch) {
    return { owner: sshMatch[1], repo: sshMatch[2] };
  }
  const plainMatch = trimmed.match(/^([^/\s]+)\/([^/\s]+)$/);
  if (plainMatch) {
    return { owner: plainMatch[1], repo: plainMatch[2] };
  }
  return null;
}

/** The reading of `input` under a judged `baseUrl`. The ssh test comes before the
 * shorthand: `git@h:o/r` would otherwise read as owner `git@h:o`. */
function parseUnderBase(input: string, base: URL): RepoCoords | null {
  if (SCHEME.test(input)) {
    let u: URL;
    try {
      u = new URL(input);
    } catch {
      // A URL that does not parse names no repository: null lets `coords`
      // report it as invalid-input like any other unreadable input.
      return null;
    }
    const rest = underBase(u, base);
    if (rest === undefined) {
      throw new SourceApiError(
        'repository URL is not under baseUrl — use a repository URL under baseUrl, or set baseUrl to the GitHub it is on',
        undefined,
        undefined,
        { kind: 'not-allowed' }
      );
    }
    const m = stripSuffixes(rest).match(/^\/([^/]+)\/([^/]+)$/);
    return m ? { owner: m[1], repo: m[2] } : null;
  }
  if (SCP_SSH.test(input)) {
    if (!isGithubDotCom(base)) {
      throw new SourceApiError(
        'an ssh address is read only when baseUrl is https://github.com — give <baseUrl>/<owner>/<repo> or <owner>/<repo>',
        undefined,
        undefined,
        { kind: 'invalid-input' }
      );
    }
    const ssh = stripSuffixes(input).match(SSH_GITHUB);
    return ssh ? { owner: ssh[1], repo: ssh[2] } : null;
  }
  const plain = stripSuffixes(input).match(/^([^/\s]+)\/([^/\s]+)$/);
  return plain ? { owner: plain[1], repo: plain[2] } : null;
}

function coords(url: string, baseUrl?: string): RepoCoords {
  const c = parseGithubRepoUrl(url, baseUrl);
  if (!c) {
    const message = baseUrl
      ? 'repository URL names no repository under baseUrl — give <baseUrl>/<owner>/<repo> or <owner>/<repo>'
      : `Cannot parse GitHub repo URL: ${url}`;
    throw new SourceApiError(message, undefined, undefined, { kind: 'invalid-input' });
  }
  return c;
}

function malformed(message: string, status?: number, cause?: unknown): SourceApiError {
  return new SourceApiError(message, status, undefined, { kind: 'malformed-reply', cause });
}

function wrongType(message: string): SourceApiError {
  return new SourceApiError(message, undefined, undefined, { kind: 'wrong-type' });
}

/** The platform threw: before any reply, or (with `status`) while its body was
 * being read. The platform's text stays in `cause`. */
function unreachable(what: string, err: unknown, status?: number): SourceApiError {
  return new SourceApiError(
    `${what}: no ${status ? 'complete ' : ''}answer from GitHub — check the network, then retry`,
    status,
    undefined,
    { kind: 'unreachable', cause: err }
  );
}

/** The kind of a reply that is neither 2xx nor 404. GitHub also rate-limits
 * with a 403, told apart by its headers: read as `refused`, it would tell a
 * caller to give up on a token that is good. */
function ghStatusKind(res: Response): SourceFailureKind {
  const limited403 =
    res.status === 403 &&
    (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after'));
  if (res.status === 429 || limited403) return 'rate-limited';
  if (res.status === 401 || res.status === 403) return 'refused';
  return res.status >= 500 ? 'unavailable' : 'rejected';
}

/** Internal: one place for headers + error mapping. `shown` names the request
 * in a failure's message: pass it when `path` holds text from a GitHub reply,
 * which no message carries. */
async function ghCall<T>(
  env: SourceEnv,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: Record<string, unknown>,
  shown: string = path
): Promise<T> {
  const api = apiBaseFor(env.baseUrl ? parseBaseUrl(env.baseUrl) : undefined);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': GH_API_VERSION,
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(`${api}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw unreachable(`${method} ${shown}`, err);
  }
  if (res.status === 404) {
    throw new SourceApiError('not_found', 404, undefined, { kind: 'not-found' });
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    const kind = ghStatusKind(res);
    const wait = kind === 'rate-limited' ? ' — rate-limited; wait before trying again' : '';
    throw new SourceApiError(
      `${method} ${shown}: ${res.status}${wait}`,
      res.status,
      detail.slice(0, 300),
      { kind }
    );
  }
  if (res.status === 204) return undefined as unknown as T;
  const notData = `check no proxy is answering for ${new URL(api).host}`;
  let data: unknown;
  try {
    data = await res.json();
  } catch (err) {
    // Only a SyntaxError says the body arrived and was not JSON.
    if ((err as Error)?.name !== 'SyntaxError') {
      throw unreachable(`${method} ${shown}`, err, res.status);
    }
    throw malformed(`${method} ${shown}: reply is not JSON — ${notData}`, res.status, err);
  }
  if (data === null) {
    throw malformed(`${method} ${shown}: reply holds no data — ${notData}`, res.status);
  }
  return data as T;
}

/** GET /repos/{owner}/{repo} → default_branch. Used by writes that
 * need to branch off the upstream default when the objective branch
 * doesn't exist yet, and by `openPullRequest` for the PR's base. */
export async function getDefaultBranch(env: SourceEnv, repoUrl: string): Promise<string> {
  const { owner, repo } = coords(repoUrl, env.baseUrl);
  const data = await ghCall<{ default_branch?: string }>(env, 'GET', `/repos/${owner}/${repo}`);
  return data.default_branch ?? 'main';
}

/** GET /repos/{owner}/{repo}/contents/{path}?ref={branch}.
 * Returns the file's UTF-8 content + sha. Throws `SourceApiError`
 * of kind `not-found` (status 404) when the file or branch doesn't exist;
 * the caller can fall back (e.g. to the default branch) on that signal. A
 * directory or other non-file is `wrong-type`. */
export async function readFile(
  env: SourceEnv,
  repoUrl: string,
  path: string,
  ref?: string
): Promise<ReadFileResult> {
  const { owner, repo } = coords(repoUrl, env.baseUrl);
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  const data = await ghCall<{
    type?: string;
    content?: string;
    sha?: string;
  }>(env, 'GET', `/repos/${owner}/${repo}/contents/${path}${query}`);
  if (Array.isArray(data)) {
    throw wrongType(`${path} is a directory, not a file`);
  }
  if (data.type !== 'file') {
    throw wrongType(`${path} is not a file`);
  }
  const bytes = Buffer.from(data.content ?? '', 'base64');
  const classified = classifyFileContent(bytes);
  if (classified.kind === 'binary') {
    return {
      kind: 'binary',
      mediaType: classified.mediaType,
      size: bytes.length,
      bytes: new Uint8Array(bytes),
    };
  }
  return { kind: 'found', content: classified.content, sha: data.sha ?? '' };
}

/** GET /contents metadata only — the same type/directory checks `readFile`
 * applies. The Contents API always returns base64 `content` regardless;
 * what this skips is decoding it and running it through binary
 * detection. Used by `isFresh` and `writeFile`'s existing-sha lookup,
 * neither of which looks at bytes at all. */
async function fetchContentsMeta(
  env: SourceEnv,
  repoUrl: string,
  path: string,
  ref?: string
): Promise<{ sha?: string }> {
  const { owner, repo } = coords(repoUrl, env.baseUrl);
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  const data = await ghCall<{ type?: string; sha?: string }>(
    env,
    'GET',
    `/repos/${owner}/${repo}/contents/${path}${query}`
  );
  if (Array.isArray(data)) {
    throw wrongType(`${path} is a directory, not a file`);
  }
  if (data.type !== 'file') {
    throw wrongType(`${path} is not a file`);
  }
  return data;
}

/** GET /repos/{owner}/{repo}/contents/{prefix}?ref={branch}.
 * Returns the directory's entries. Throws `wrong-type` when `prefix`
 * resolves to a file. */
export async function listFiles(
  env: SourceEnv,
  repoUrl: string,
  prefix: string,
  ref?: string
): Promise<DirEntry[]> {
  const { owner, repo } = coords(repoUrl, env.baseUrl);
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  const data = await ghCall<unknown>(
    env,
    'GET',
    `/repos/${owner}/${repo}/contents/${prefix}${query}`
  );
  if (!Array.isArray(data)) {
    throw wrongType(`${prefix} is not a directory`);
  }
  return (data as Array<Record<string, unknown>>).map((e) => ({
    name: e.name as string,
    type: (e.type as DirEntry['type']) ?? 'file',
    path: e.path as string,
    sha: e.sha as string,
  }));
}

/** Fetches the whole repo tree at `ref` (default branch when
 * omitted) in one shot. Two API calls under the hood: branch →
 * tree SHA, then `git/trees/{sha}?recursive=1`. */
export async function getRepoTree(
  env: SourceEnv,
  repoUrl: string,
  ref?: string
): Promise<RepoTree> {
  const { owner, repo } = coords(repoUrl, env.baseUrl);
  // Truthiness, not `??`: `readFile` and `listFiles` above treat an empty
  // `ref` as omitted, and callers pass `''` to mean that. `??` would keep it,
  // and ask GitHub for `/branches/` with no branch name.
  const branch = ref || (await getDefaultBranch(env, repoUrl));
  const branchData = await ghCall<{
    commit?: { commit?: { tree?: { sha?: string } } };
  }>(
    env,
    'GET',
    `/repos/${owner}/${repo}/branches/${branch}`,
    undefined,
    `/repos/${owner}/${repo}/branches/${ref || '(default branch)'}`
  );
  const treeSha = branchData.commit?.commit?.tree?.sha;
  if (!treeSha) {
    throw malformed(`Could not resolve tree SHA for ${owner}/${repo}@${ref || '(default branch)'}`);
  }
  const tree = await ghCall<{
    tree?: Array<{ path?: string; type?: string; size?: number; sha?: string }>;
    truncated?: boolean;
  }>(
    env,
    'GET',
    `/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`,
    undefined,
    `/repos/${owner}/${repo}/git/trees/(branch tree)`
  );
  const entries: TreeEntry[] = [];
  for (const e of tree.tree ?? []) {
    if (!e.path || !e.sha) continue;
    if (e.type !== 'blob' && e.type !== 'tree') continue;
    entries.push({
      path: e.path,
      type: e.type,
      size: e.size,
      sha: e.sha,
    });
  }
  return { entries, truncated: tree.truncated ?? false };
}

/** Returns true when the cached `version` (blob sha) is still the
 * current blob sha for `(path, ref)`; false when GitHub has moved
 * on (different sha) or the path no longer resolves (404). Uses
 * `fetchContentsMeta` — one Contents API GET, sha compare; the API
 * still returns base64 content on the wire, but this never decodes
 * or classifies it. */
export async function isFresh(
  env: SourceEnv,
  repoUrl: string,
  path: string,
  version: string,
  ref?: string
): Promise<boolean> {
  try {
    const meta = await fetchContentsMeta(env, repoUrl, path, ref);
    return meta.sha === version;
  } catch (err) {
    if (err instanceof SourceApiError && err.status === 404) return false;
    throw err;
  }
}

/** Ensure the named branch exists on the repo. No-op if already
 * present; otherwise creates the branch off the repo's default
 * branch's tip. */
export async function ensureBranch(env: SourceEnv, repoUrl: string, branch: string): Promise<void> {
  const { owner, repo } = coords(repoUrl, env.baseUrl);
  try {
    await ghCall(env, 'GET', `/repos/${owner}/${repo}/git/refs/heads/${branch}`);
    return;
  } catch (err) {
    if (!(err instanceof SourceApiError) || err.status !== 404) throw err;
  }
  const defaultBranch = await getDefaultBranch(env, repoUrl);
  const defaultRef = await ghCall<{ object?: { sha?: string } }>(
    env,
    'GET',
    `/repos/${owner}/${repo}/git/refs/heads/${defaultBranch}`,
    undefined,
    `/repos/${owner}/${repo}/git/refs/heads/(default branch)`
  );
  const sha = defaultRef.object?.sha;
  if (!sha) {
    throw malformed(`Could not resolve default-branch SHA for ${owner}/${repo}`);
  }
  await ghCall(env, 'POST', `/repos/${owner}/${repo}/git/refs`, {
    ref: `refs/heads/${branch}`,
    sha,
  });
}

/** PUT /repos/{owner}/{repo}/contents/{path} — creates or updates
 * a single file on the named branch, committing in the process.
 * If the file already exists on the branch, the previous blob sha
 * is fetched first and included so GitHub treats this as an update
 * rather than rejecting with 422. */
export async function writeFile(
  env: SourceEnv,
  repoUrl: string,
  path: string,
  content: string,
  branch: string,
  commitMessage: string
): Promise<void> {
  const { owner, repo } = coords(repoUrl, env.baseUrl);
  await ensureBranch(env, repoUrl, branch);
  let priorSha: string | undefined;
  try {
    const meta = await fetchContentsMeta(env, repoUrl, path, branch);
    priorSha = meta.sha;
  } catch (err) {
    if (!(err instanceof SourceApiError) || err.status !== 404) throw err;
  }
  await ghCall(env, 'PUT', `/repos/${owner}/${repo}/contents/${path}`, {
    message: commitMessage,
    content: Buffer.from(content, 'utf8').toString('base64'),
    branch,
    ...(priorSha ? { sha: priorSha } : {}),
  });
}

/** POST /repos/{owner}/{repo}/forks. Returns the fork's clone URL.
 * Idempotent — GitHub returns the existing fork's URL if one is
 * already present in `env.forkOrg`. */
export async function ensureFork(env: SourceEnv, upstreamUrl: string): Promise<string> {
  const { owner, repo } = coords(upstreamUrl, env.baseUrl);
  const data = await ghCall<{ clone_url?: string; html_url?: string }>(
    env,
    'POST',
    `/repos/${owner}/${repo}/forks`,
    { organization: env.forkOrg }
  );
  const url = data.clone_url ?? data.html_url;
  if (!url) {
    throw malformed(`Fork response missing clone_url/html_url for ${owner}/${repo}`);
  }
  return url;
}

/** POST /repos/{owner}/{repo}/pulls. `head` is `<owner>:<branch>`
 * when the branch lives on a fork, just `<branch>` when same-repo.
 * Returns the PR's html_url. */
export async function openPullRequest(
  env: SourceEnv,
  targetUrl: string,
  head: string,
  base: string,
  title: string,
  body: string
): Promise<string> {
  const { owner, repo } = coords(targetUrl, env.baseUrl);
  const data = await ghCall<{ html_url?: string }>(env, 'POST', `/repos/${owner}/${repo}/pulls`, {
    title,
    body,
    head,
    base,
  });
  if (!data.html_url) {
    throw malformed(`PR-create response missing html_url`);
  }
  return data.html_url;
}

/** Commit multiple files as ONE atomic commit via the Git Data API — the
 * branch ref is moved only after the new tree and commit are built, so a
 * failure at any step leaves the branch untouched (no partial write). This
 * is why it uses the low-level git API rather than the contents API, which
 * is one-commit-per-file. Throws on empty files (`invalid-input`, checked
 * before the URL) or any failed API step. */
export async function commitFiles(
  env: SourceEnv,
  repoUrl: string,
  branch: string,
  files: { path: string; content: string }[],
  commitMessage: string
): Promise<void> {
  if (files.length === 0) {
    throw new SourceApiError('commitFiles: files array must not be empty', undefined, undefined, {
      kind: 'invalid-input',
    });
  }
  const { owner, repo } = coords(repoUrl, env.baseUrl);

  await ensureBranch(env, repoUrl, branch);

  const branchRef = await ghCall<{ object?: { sha?: string } }>(
    env,
    'GET',
    `/repos/${owner}/${repo}/git/refs/heads/${branch}`
  );
  const tipSha = branchRef.object?.sha;
  if (!tipSha) {
    throw malformed(`Could not resolve branch tip SHA for ${owner}/${repo}@${branch}`);
  }

  const commitData = await ghCall<{ tree?: { sha?: string } }>(
    env,
    'GET',
    `/repos/${owner}/${repo}/git/commits/${tipSha}`,
    undefined,
    `/repos/${owner}/${repo}/git/commits/(branch tip)`
  );
  const baseTreeSha = commitData.tree?.sha;
  if (!baseTreeSha) {
    throw malformed(`Could not resolve base tree SHA from the branch tip on ${owner}/${repo}`);
  }

  const blobShas: string[] = [];
  for (const file of files) {
    const blobData = await ghCall<{ sha?: string }>(
      env,
      'POST',
      `/repos/${owner}/${repo}/git/blobs`,
      {
        content: Buffer.from(file.content, 'utf8').toString('base64'),
        encoding: 'base64',
      }
    );
    const blobSha = blobData.sha;
    if (!blobSha) {
      throw malformed(`Could not resolve blob SHA for ${file.path} on ${owner}/${repo}`);
    }
    blobShas.push(blobSha);
  }

  const treeData = await ghCall<{ sha?: string }>(
    env,
    'POST',
    `/repos/${owner}/${repo}/git/trees`,
    {
      base_tree: baseTreeSha,
      tree: files.map((file, i) => ({
        path: file.path,
        mode: '100644',
        type: 'blob',
        sha: blobShas[i],
      })),
    }
  );
  const newTreeSha = treeData.sha;
  if (!newTreeSha) {
    throw malformed(`Could not resolve tree SHA after creating tree on ${owner}/${repo}`);
  }

  const newCommitData = await ghCall<{ sha?: string }>(
    env,
    'POST',
    `/repos/${owner}/${repo}/git/commits`,
    {
      message: commitMessage,
      tree: newTreeSha,
      parents: [tipSha],
    }
  );
  const newCommitSha = newCommitData.sha;
  if (!newCommitSha) {
    throw malformed(`Could not resolve new commit SHA on ${owner}/${repo}`);
  }

  await ghCall(env, 'PATCH', `/repos/${owner}/${repo}/git/refs/heads/${branch}`, {
    sha: newCommitSha,
  });
}

/** Aggregate export matching the `SourceAdapter` contract from the
 * root package. Lets a caller pass `github` to code that accepts a
 * generic adapter. */
export const github = {
  readFile,
  listFiles,
  getRepoTree,
  isFresh,
  writeFile,
  commitFiles,
  ensureBranch,
  ensureFork,
  openPullRequest,
  getDefaultBranch,
};
