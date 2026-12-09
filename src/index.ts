// @verevoir/sources — contract module
//
// A `SourceAdapter` is a thin client over a file source. Four ship
// today — GitHub (`@verevoir/sources/github`), GitLab
// (`@verevoir/sources/gitlab`), local filesystem (`/fs`) and Notion
// (`/notion`); Bitbucket, S3, plain-git, zip implementations follow
// under the same contract.
//
// Adapters expose individual functions taking `(env, ...args)` rather
// than a class. The env carries the auth token, the org we fork into
// on permissions failure, and optionally the forge's address. Subpaths are imported on demand so consumers
// only pay for the implementations they use.
//
// Read-only sources implement the read half (readFile, listFiles,
// getRepoTree, getDefaultBranch) and skip the write half. Write-capable
// sources implement everything.
//
// Adapter failures are `SourceApiError`, which carries a `kind` to decide on.

/** Auth + config shared across calls to a source adapter. */
export interface SourceEnv {
  /** Bearer token. Per-adapter semantics: GitHub PAT / GH App
   * installation token; GitLab PAT; etc. */
  token: string;
  /** Org or namespace the adapter forks into on permissions failure
   * during a write. Not all sources need it (read-only adapters
   * ignore). */
  forkOrg: string;
  /** The forge's own address, as copied from the browser (for example
   * `https://gitlab.example.com`, or `http://127.0.0.1:8929`), optionally with a
   * path where the forge is served below its host. `''` is unset. GitLab and
   * GitHub read it, and fs and notion ignore it. The address rule is in README
   * "Canonical usage — GitLab"; what GitHub does with it is in "Canonical usage
   * — GitHub". */
  baseUrl?: string;
}

/** Why a `SourceApiError` was thrown. README "## Errors" says what each
 * member means and when each adapter gives it. */
export type SourceFailureKind =
  | 'unreachable'
  | 'timed-out'
  | 'rate-limited'
  | 'unavailable'
  | 'refused'
  | 'not-found'
  | 'rejected'
  | 'malformed-reply'
  | 'wrong-type'
  | 'too-large'
  | 'invalid-input'
  | 'not-allowed'
  | 'other';

/** Nothing came back in time, or the forge cannot serve for now. Every other
 * kind is an answer a retry would repeat. */
const RETRYABLE_KINDS: ReadonlySet<SourceFailureKind> = new Set<SourceFailureKind>([
  'unreachable',
  'timed-out',
  'rate-limited',
  'unavailable',
]);

/** A source adapter's failure. Decide on `kind` and `retryable`, never on
 * `message`. `status` (an HTTP-style status), `detail` and `cause` are for a
 * log: `detail` and `cause` may hold forge or platform text, which is not to be
 * trusted. README "## Errors" lists the kinds.
 *
 * Without `opts.kind` the kind is `other`. `opts.cause` becomes the Error's
 * `cause`. */
export class SourceApiError extends Error {
  readonly kind: SourceFailureKind;
  /** Another try may succeed; fixed by `kind`. It does not say the failed try
   * had no effect: a write may have landed, so see README "## Errors" before
   * replaying one. */
  readonly retryable: boolean;

  constructor(
    message: string,
    public readonly status?: number,
    public readonly detail?: string,
    opts: { kind?: SourceFailureKind; cause?: unknown } = {}
  ) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'SourceApiError';
    this.kind = opts.kind ?? 'other';
    this.retryable = RETRYABLE_KINDS.has(this.kind);
  }
}

/** A single read-file response, discriminated by `kind`.
 *
 * `found` is the ordinary case: UTF-8 text content + the source's content
 * identifier (sha for git-based sources; a content hash for fs; a page's
 * last-edited timestamp for Notion). The identifier is opaque to callers and
 * used by update paths that need a "prior version" handle.
 *
 * `binary` is returned instead of silently UTF-8-decoding (and corrupting)
 * content that is not text, detected from the file's OWN bytes — never from
 * its extension or any declared content-type (see `classifyFileContent` in
 * `./binary.js`). Implemented by the `fs` and `github` adapters; `gitlab`
 * and `notion` still decode every read as text (unchanged from before this
 * type existed) — their own binary detection is a follow-up. */
export type ReadFileResult =
  | { kind: 'found'; content: string; sha: string }
  | { kind: 'binary'; mediaType: string; size: number; bytes: Uint8Array };

/** Directory listing entry. */
export interface DirEntry {
  name: string;
  type: 'file' | 'dir' | 'submodule' | 'symlink';
  path: string;
  sha: string;
}

/** Tree entry — `type` is git-flavoured (blob = file, tree = dir).
 * Read-only sources may emit only blob entries. */
export interface TreeEntry {
  path: string;
  type: 'blob' | 'tree';
  /** Byte size — only present for blobs. */
  size?: number;
  sha: string;
}

export interface RepoTree {
  entries: TreeEntry[];
  /** Indicates the tree response exceeded the source's per-call cap
   * and was truncated. Callers wanting completeness fall back to
   * per-directory `listFiles` calls. */
  truncated: boolean;
}

/** The full SourceAdapter contract. An adapter is the set of these
 * functions for a single source kind. Each subpath export
 * (`@verevoir/sources/github`, etc.) re-exports a matching set. */
export interface SourceAdapter {
  readFile(env: SourceEnv, repoUrl: string, path: string, ref?: string): Promise<ReadFileResult>;
  listFiles(env: SourceEnv, repoUrl: string, prefix: string, ref?: string): Promise<DirEntry[]>;
  getRepoTree(env: SourceEnv, repoUrl: string, ref?: string): Promise<RepoTree>;
  /** Cheap freshness check used by cache layers. Asks "is the
   * `version` handle the caller is holding still the live one for
   * this `(repoUrl, path, ref)`?". Returns true when current; false
   * when the source has moved (including when the path no longer
   * resolves). The `version` is whatever the corresponding adapter
   * returned as `sha` from `readFile`.
   *
   * Adapters use the cheapest backend-native primitive available:
   * blob-sha compare for git sources, content-hash compare for FS,
   * `last_edited_time` / `dateLastActivity` for SaaS sources. The
   * cache layer in `@verevoir/context` gates this behind a TTL so
   * tight read loops don't hammer the upstream. */
  isFresh(
    env: SourceEnv,
    repoUrl: string,
    path: string,
    version: string,
    ref?: string
  ): Promise<boolean>;
  writeFile(
    env: SourceEnv,
    repoUrl: string,
    path: string,
    content: string,
    branch: string,
    commitMessage: string
  ): Promise<void>;
  /** Commit multiple files together on `branch` (creating it if missing),
   * rather than N separate writeFile commits. Atomicity is backend-specific:
   * GitHub is atomic — one Git Data API commit whose ref moves only after
   * every blob/tree/commit step succeeds, so a failure leaves no partial
   * state. GitLab is atomic too — one commits-API call that applies every
   * file action or none. fs is best-effort locally — it writes the files, then (when the
   * root is a git repo) stages + commits; a git failure throws but the
   * already-written files are NOT rolled back, so on error the caller should
   * inspect the working tree. Notion degrades to sequential writeFile. Empty
   * `files` throws. */
  commitFiles(
    env: SourceEnv,
    repoUrl: string,
    branch: string,
    files: { path: string; content: string }[],
    commitMessage: string
  ): Promise<void>;
  ensureBranch(env: SourceEnv, repoUrl: string, branch: string): Promise<void>;
  ensureFork(env: SourceEnv, upstreamUrl: string): Promise<string>;
  openPullRequest(
    env: SourceEnv,
    targetUrl: string,
    head: string,
    base: string,
    title: string,
    body: string
  ): Promise<string>;
  getDefaultBranch(env: SourceEnv, repoUrl: string): Promise<string>;
}

/** Build a `SourceEnv` from process environment variables.
 * Returns null when the token variable is unset — callers handle that
 * explicitly. The defaults are GitHub-shaped (`GITHUB_TOKEN`,
 * `SOURCE_FORK_ORG`, fork org `verevoir`) for back-compat; other
 * token-based adapters pass their own names, e.g. GitLab:
 * `envFromProcessEnv({ tokenVar: 'GITLAB_TOKEN', forkOrgVar:
 * 'GITLAB_FORK_NAMESPACE', defaultForkOrg: '' })`. Adapters without a
 * token (fs) or with an SDK-specific one (Notion) construct the env
 * themselves. */
export function envFromProcessEnv(
  options: { tokenVar?: string; forkOrgVar?: string; defaultForkOrg?: string } = {}
): SourceEnv | null {
  const tokenVar = options.tokenVar ?? 'GITHUB_TOKEN';
  const forkOrgVar = options.forkOrgVar ?? 'SOURCE_FORK_ORG';
  const defaultForkOrg = options.defaultForkOrg ?? 'verevoir';
  const token = process.env[tokenVar] ?? '';
  if (!token) return null;
  return { token, forkOrg: process.env[forkOrgVar] ?? defaultForkOrg };
}
