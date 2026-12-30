# @verevoir/sources

Source-adapter primitive: a contract over remote file sources (read, list, tree, write, branch, fork, PR open) with implementations as subpath imports.

## Purpose

Lets a downstream project read and write files in remote repositories without coupling to a specific source-host SDK. Pick the source via a subpath import; unused implementations don't enter your bundle.

Built for LLM-driven workflows that need API-based code access (no on-disk clones, no resident language servers). The companion package [`@verevoir/context`](https://github.com/verevoir/context) layers an in-process cache + symbol index on top of these reads.

## Most consumers reach this via MCP

If you're driving an LLM agent (Claude Code, custom Anthropic-SDK app, etc.) and want these source operations as tools, you usually don't import `@verevoir/sources` directly — you run the [`@verevoir/mcp`](https://github.com/verevoir/mcp) server, which wraps this contract (via the cached drop-ins from [`@verevoir/context`](https://github.com/verevoir/context)) and exposes `read_file`, `list_files`, `get_repo_tree`, `grep`, `find_symbol`, `write_file` as MCP tools. See that package's README for Claude Code configuration; the key recommendation is `"alwaysLoad": true` so the tools surface as first-class instead of being deferred behind `ToolSearch`.

Direct in-process consumption (the usage shown below) is for: writing your own MCP server, embedding the source surface inside a non-MCP runtime (e.g. server-side action handlers), or building higher-level libraries that compose with adapters.

## Subpaths

- `@verevoir/sources` — core types, the `SourceAdapter` contract, the `SourceApiError` class with its `SourceFailureKind` type (see [Errors](#errors)), and the `envFromProcessEnv` helper. No source dependency.
- `@verevoir/sources/github` — GitHub REST + Git Data adapter. Uses native `fetch`, no SDK dependency.
- `@verevoir/sources/gitlab` — GitLab REST v4 adapter (gitlab.com and self-hosted). Native `fetch`, no SDK dependency. `openPullRequest` opens a merge request.
- `@verevoir/sources/fs` — local filesystem adapter. `repoUrl` is a local directory path. No auth, no API. Reads/lists/walks/writes; fork + PR throw 501 (not applicable to a local filesystem).
- `@verevoir/sources/notion` — Notion adapter via `@notionhq/client` (optional peer dep). Models a Notion workspace as a documentation tree: pages are files, child pages are subdirectories, content is the page's blocks rendered to Markdown. A page is named by a `notion.so` address or by an id by itself, and the id may have dashes or not in either. In an address, a dashed id is read only at `notion.so` or `www.notion.so` and only as the last part; an undashed id is also read on a workspace subdomain and with more path after it. Ships a minimal Markdown↔blocks converter for round-tripping aigency-generated content; rich Notion features (tables, callouts, etc.) read as best-effort placeholders.

Future adapters land alongside (`@verevoir/sources/bitbucket`, `@verevoir/sources/s3`) under the same contract.

## Install

```bash
npm install @verevoir/sources
```

No mandatory peer dependencies — the GitHub and GitLab adapters use native `fetch`.

## Canonical usage — GitHub

```ts
import { envFromProcessEnv } from '@verevoir/sources';
import { readFile, writeFile, openPullRequest } from '@verevoir/sources/github';

const env = envFromProcessEnv();
if (!env) throw new Error('GITHUB_TOKEN not set');

// Read a file from the default branch. `readFile` returns a discriminated
// union: 'found' for text, 'binary' for anything classified as not text
// (see "Handling binary content" below).
const result = await readFile(env, 'https://github.com/acme/charts', 'README.md');
if (result.kind !== 'found') throw new Error(`README.md is ${result.kind}, not text`);
const { content, sha } = result;

// Write a file on a feature branch (branch is created if missing).
await writeFile(
  env,
  'https://github.com/acme/charts',
  'docs/notes.md',
  '# Notes\n\nBody.\n',
  'feature/notes',
  'Add notes'
);

// Open a PR from the feature branch to main.
const prUrl = await openPullRequest(
  env,
  'https://github.com/acme/charts',
  'feature/notes',
  'main',
  'Add docs/notes.md',
  'Body of the PR.'
);
```

**Another GitHub: `baseUrl`.** With `env.baseUrl` unset, the adapter serves
github.com (`https://github.com/<owner>/<repo>`, `git@github.com:<owner>/<repo>`
or `<owner>/<repo>`) and sends to `https://api.github.com`. With it set, the
adapter addresses every request to the GitHub at that address (redirects: see
**The API**, below). The address rule
(what `baseUrl` may be, and what is refused) is the `env.baseUrl` bullet under
[Canonical usage — GitLab](#canonical-usage--gitlab); both adapters judge it with
the same code, before any request.

- **The API.** `https://github.com` has its API on another host, so the API is
  `https://api.github.com`. Any other address is taken as a GitHub Enterprise
  Server, which serves its REST API under `/api/v3` of its own address, so the API
  is `<baseUrl>/api/v3` (with `baseUrl` `https://ghe.example.com/git`, it is
  `https://ghe.example.com/git/api/v3`). Every request is addressed to that API's
  origin; a redirect off it is followed without the token, as `fetch` strips
  `Authorization` on a cross-origin redirect.
- **The repository.** `<baseUrl>/<owner>/<repo>` (a `.git` or a trailing `/`
  allowed, each alone: `…/r.git/` keeps `.git` in the repository's name), or
  `<owner>/<repo>`, which means "on the GitHub I was given". A URL
  not under `baseUrl` (another scheme, host, port, or path) is `not-allowed`, and
  one under it that names no repository is `invalid-input`, both before any request.
  With `baseUrl` `https://github.com` the reading is narrower than with `baseUrl`
  unset: `http://github.com/…` and a UI path below a repository (`/tree/main`)
  are refused, where unset they are read.
- **`ssh` addresses.** `git@github.com:<owner>/<repo>` is read only when `baseUrl`
  is `https://github.com`. It names no scheme or port, so it cannot be matched to
  any other address and is `invalid-input` there. An `ssh://` URL is read as a
  URL, so under `https://github.com` it is not under `baseUrl` and is `not-allowed`.
- **No time-out.** A GitHub request with no answer waits; a host where nothing
  listens refuses at once and is `unreachable`.

## Canonical usage — GitLab

Same contract. `repoUrl` is a project URL naming the project by its path
(`https://gitlab.com/group/sub/project`; nested groups are fine) or by its
numeric id (`https://gitlab.com/278964`); a `.git`, a trailing `/` and a `/-/…`
UI suffix are stripped. A project part with a `/` is always a path, so `123/456` is the
project `456` in the namespace `123`. A single segment that is not an id (`0`,
`007`, `12a`, `-1`, a name) is refused as `invalid-input` before any request.

```ts
import { envFromProcessEnv } from '@verevoir/sources';
import { isGitlabUrl, readFile, commitFiles, openPullRequest } from '@verevoir/sources/gitlab';

// GITLAB_TOKEN: read_api for reads, api for writes / forks / merge requests.
// Optional for public projects — reads go anonymously when the token is ''.
const env = envFromProcessEnv({
  tokenVar: 'GITLAB_TOKEN',
  forkOrgVar: 'GITLAB_FORK_NAMESPACE',
  defaultForkOrg: '', // '' → forks land in the token owner's namespace
}) ?? { token: '', forkOrg: '' };

const project = 'https://gitlab.com/acme/platform/charts';
const result = await readFile(env, project, 'README.md');
if (result.kind !== 'found') throw new Error(`README.md is ${result.kind}, not text`);
const { content } = result;

// One atomic commit — the commits API applies every action or none.
await commitFiles(
  env,
  project,
  'feature/notes',
  [{ path: 'docs/notes.md', content: '# Notes\n' }],
  'Add notes'
);

// Same-project MR: head is the branch. From a fork: `<fork project path or id>:<branch>`.
const mrUrl = await openPullRequest(env, project, 'feature/notes', 'main', 'Add notes', 'Body.');
```

**Where the adapter sends: `baseUrl`, or an allowlist.** Every host the adapter
talks to is sent the token, so it sends only where the rule below allows; it
enforces that itself (a project URL off the rule is refused before any request),
and `isGitlabUrl(url, env)` exposes the same check for routing (where the adapter
may send, not whether the URL names a project). Every request,
pagination links included, is pinned to the API base's origin, and the token
travels as `Authorization: Bearer`, which fetch strips on a cross-origin
redirect.

- **With `env.baseUrl` set** — the forge's own address as copied from the
  browser (`https://gitlab.example.com`, `http://127.0.0.1:8929`, optionally with
  a path where the forge is served below its host; a trailing `/` is ignored;
  `''` is unset). It is `https` on any host, or `http` on exactly `localhost`,
  `127.0.0.1` or `[::1]` (any port), because a token sent to this machine
  crosses no network and to any other host over `http` would travel in clear. A
  user part, query or fragment is refused rather than stripped, so a credential
  pasted into an address is reported, not sent. The API base is
  `<baseUrl>/api/v4`, requests are pinned to `baseUrl`'s origin as said above,
  and `GITLAB_HOSTS` is not
  read (nor is `gitlab.com` served unless it is the `baseUrl`). A project URL is
  served only where it lies under `baseUrl` — same scheme, host and port, its
  path below `baseUrl`'s path — and the rest of its path names the project as
  above: with `baseUrl` `https://example.com/gl`, `https://example.com/gl/team/app.git`
  is project `team/app`. `baseUrl` is the caller's own and is trusted to be the
  forge it means: the token goes wherever it points. A forge on this machine
  where nothing listens is `unreachable`. `isGitlabUrl(url, env)` throws, with
  the error the adapter would give, for a `baseUrl` it refuses. No refusal's
  message repeats the `baseUrl` or the project URL.
- **Without it** — **gitlab.com plus exactly the hosts listed in
  `GITLAB_HOSTS`** (comma-separated, for self-hosted instances), **HTTPS only**,
  even to this machine (the variable is the whole process's, so a loopback entry
  would serve every caller), with no "looks like GitLab" matching — a
  `gitlab.*` pattern would hand the token to `gitlab.com.evil.io`. The API base
  is the project URL's own origin.

The GitHub adapter reads `baseUrl` too, by the same rule; what it does with it is
under [Canonical usage — GitHub](#canonical-usage--github). The `fs` and `notion`
adapters ignore `baseUrl`.

**GitLab specifics.** `isFresh` is a `HEAD` reading `X-Gitlab-Blob-Id` (no
content download). `ensureFork` adopts an existing fork only if GitLab records
it as forked from the upstream, and waits for GitLab's asynchronous fork import.
A duplicate merge request (409) resolves to the open one from the same source
project + branch. 429s retry per `Retry-After`; every request has a timeout
(how a failure of either reaches you is under [Errors](#errors)); tree walks are
bounded by pages and time, and `getRepoTree` returns `truncated` past either.

## Canonical usage — Local filesystem

Same contract; no auth required. `repoUrl` is interpreted as a directory path.

```ts
import { readFile, listFiles, getRepoTree, writeFile } from '@verevoir/sources/fs';

const env = { token: '', forkOrg: '' }; // FS adapter ignores both

// Walk the working tree (skipping node_modules, .git, dist, etc.).
const tree = await getRepoTree(env, '/path/to/project');
console.log(`${tree.entries.filter((e) => e.type === 'blob').length} files`);

// Read + write the same way as GitHub.
const readme = await readFile(env, '/path/to/project', 'README.md');
await writeFile(
  env,
  '/path/to/project',
  'docs/notes.md',
  '# Notes\n',
  'ignored', // FS adapter ignores branch
  'ignored' // FS adapter ignores commit message
);
```

**Paths.** A path given to the adapter, or returned by it, is relative to the root
with `/` between names, on every system. On Windows a given path that holds a `\`
or a `:` is refused, not converted; on macOS and Linux both are ordinary
characters in a name. The root is a directory on this machine, in whatever form
the system takes.

`ensureFork` and `openPullRequest` throw 501 on the FS adapter — there's no local-FS equivalent. The customer manages git operations themselves.

## Fork-pivot pattern

When a `writeFile` to an upstream repo is `refused` (no write access; see [Errors](#errors)), the caller can fork the upstream, write to the fork, and open a PR back:

```ts
import { SourceApiError } from '@verevoir/sources';
import { ensureFork, writeFile, openPullRequest } from '@verevoir/sources/github';

try {
  await writeFile(env, upstreamUrl, path, content, branch, message);
} catch (err) {
  if (err instanceof SourceApiError && err.kind === 'refused') {
    const forkUrl = await ensureFork(env, upstreamUrl);
    await writeFile(env, forkUrl, path, content, branch, message);
    await openPullRequest(env, upstreamUrl, `${env.forkOrg}:${branch}`, 'main', 'Title', 'Body');
  } else {
    throw err;
  }
}
```

## The contract

Every subpath exposes the same set of functions (or a strict subset for read-only sources):

```ts
readFile(env, repoUrl, path, ref?)         → Promise<ReadFileResult>    // {kind:'found',content,sha} | {kind:'binary',mediaType,size,bytes} — fs: a non-empty ref THROWS, see below
listFiles(env, repoUrl, prefix, ref?)      → Promise<DirEntry[]>
getRepoTree(env, repoUrl, ref?)            → Promise<RepoTree>
isFresh(env, repoUrl, path, version, ref?) → Promise<boolean>
writeFile(env, repoUrl, path, content, branch, message) → Promise<void>
commitFiles(env, repoUrl, branch, files[], message) → Promise<void>
ensureBranch(env, repoUrl, branch)         → Promise<void>
ensureFork(env, upstreamUrl)               → Promise<string>
openPullRequest(env, target, head, base, title, body) → Promise<string>
getDefaultBranch(env, repoUrl)             → Promise<string>
```

**`ref`, per adapter.** GitHub and GitLab resolve a ref (GitLab requires one,
so an absent or empty ref resolves to the default branch). The fs adapter reads a **working
tree**, which is whatever is checked out, so it cannot: a **non-empty `ref`
throws `SourceApiError`** rather than quietly answering about the checkout. An
absent or empty ref means "current" and is the normal case. Notion still
**accepts and ignores** a ref — the same silent substitution, not yet fixed
there, and stated here rather than papered over.

`isFresh` answers "is the `version` I'm holding still the live one for `(repoUrl, path, ref)`?" — the cheap freshness check cache layers (`@verevoir/context`'s `wrapWithCache`) use to validate held entries without re-fetching content. Returns `false` when the source has moved (including when the path no longer resolves).

The `SourceAdapter` interface in `@verevoir/sources` captures this exactly. An aggregate export (e.g. `github`) is also available per subpath so generic callers can pass an adapter around as a single value.

## Handling binary content

`readFile` never guesses from a file extension — detection is from the
content's own bytes. A PNG, a zip, or any other recognised format comes
back as `{kind:'binary', mediaType, size, bytes}` instead of UTF-8-decoded
(and corrupted) text. Implemented by the `fs` and `github` adapters today;
`gitlab` and `notion` still decode every read as text.

```ts
const result = await readFile(env, repoUrl, 'assets/logo.png');
if (result.kind === 'binary') {
  console.log(`${result.mediaType}, ${result.size} bytes`);
  // result.bytes is a Uint8Array of the raw content.
} else {
  console.log(result.content); // text, byte-for-byte unchanged
}
```

A handful of real formats are identified by printable-ASCII magic bytes
that collide with ordinary text (`BM`, `MZ`, `ID3`, `OTTO`, `OggS`, `fLaC`,
`wOFF`/`wOF2`, `GIF87a`/`GIF89a`, `%PDF-`, `ustar` (tar), and the RIFF- and
`ftyp`-based signatures). These are trusted as binary only once the content
also fails to decode as clean UTF-8 or contains a NUL byte early on — so
ordinary text that happens to start with one of these strings (`"BMW
notes"`, `"MZ, can you review this?"`) still reads back as text, losslessly.

A UTF-8 byte-order mark is stripped automatically, same as before this
change. UTF-16 content with a byte-order mark (`FF FE` / `FE FF`) decodes
as text too — checked ahead of every signature, so it is never
misclassified as binary despite being full of NUL bytes.

`fs`'s `isFresh` hashes the raw bytes directly, not a re-encoded decoded
string. Ordinary valid UTF-8 — BOM-prefixed or not — is unaffected: the
old and new hash are identical, since Node's decode keeps the BOM and
re-encoding it loses nothing. A file 0.10.x decoded lossily (invalid
UTF-8, or UTF-16, both force-decoded as UTF-8 with replacement characters
before this change) is what changes — a `version` recorded for one of
those will compare as not-fresh once. `github`'s `sha` is GitHub's own
blob sha, untouched.

## Errors

Adapter failures are `SourceApiError`. Decide on `kind` (a `SourceFailureKind`)
and `retryable`, never on `message`. `retryable` is fixed by the kind.

| `kind`            | Retry may help | GitLab gives it when                                                                                                                              | GitHub gives it when                                                                                                                                                                                                  |
| ----------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unreachable`     | yes            | no answer came (refused connection, unresolved name, reset), or the reply broke off                                                               | the same                                                                                                                                                                                                              |
| `timed-out`       | yes            | a request passed the adapter's time limit, or a fork import was not finished within its wait                                                      | never: it has no time-out of its own                                                                                                                                                                                  |
| `rate-limited`    | yes            | a 429 remains after the adapter's own retries                                                                                                     | a 429, or a 403 with `x-ratelimit-remaining: 0` / `retry-after`                                                                                                                                                       |
| `unavailable`     | yes            | a 5xx                                                                                                                                             | a 5xx                                                                                                                                                                                                                 |
| `refused`         | no             | a 401 or 403                                                                                                                                      | a 401, or a 403 that is not `rate-limited`                                                                                                                                                                            |
| `not-found`       | no             | a 404, or an empty listing of a directory below the root                                                                                          | a 404                                                                                                                                                                                                                 |
| `rejected`        | no             | any other status that is not 2xx, or a fork import reported failed                                                                                | any other status that is not 2xx                                                                                                                                                                                      |
| `malformed-reply` | no             | a 2xx body that is not JSON, is `null`, lacks a needed field or list; a pagination link that is not a URL or leaves the origin                    | a 2xx body that is not JSON, is `null` or lacks a needed field                                                                                                                                                        |
| `wrong-type`      | no             | never                                                                                                                                             | a directory or non-file read as a file, a file listed                                                                                                                                                                 |
| `too-large`       | no             | a directory listing passed its page cap or time budget (list a narrower prefix)                                                                   | never                                                                                                                                                                                                                 |
| `invalid-input`   | no             | a project URL that does not parse or names no project, an empty `files`, or a `baseUrl` that does not parse or has a user part, query or fragment | a repo URL that does not parse or names no repository, an empty `files`, an `ssh` address under a `baseUrl` other than `https://github.com`, or a `baseUrl` that does not parse or has a user part, query or fragment |
| `not-allowed`     | no             | a project URL off the rule under [Canonical usage — GitLab](#canonical-usage--gitlab), or a `baseUrl` that is not `https` / loopback `http`       | a repo URL not under `baseUrl`, or a `baseUrl` that is not `https` / loopback `http`                                                                                                                                  |
| `other`           | no             | never                                                                                                                                             | never                                                                                                                                                                                                                 |

Failures of the `fs` and `notion` adapters are `other`, as is any
`SourceApiError` built without a kind.

When one call has several things wrong, an empty `files` is reported first, then
the URL (GitLab: the `baseUrl` if set, then a project URL that does not parse,
then not allowed, then names no project; GitHub: the `baseUrl` if set, then the
URL, which is one fault of: not parsing, not under `baseUrl`, an `ssh` address under
another `baseUrl`, or naming no repository), then whatever the request meets.

**What else the error carries.** These are for a log, not for a decision, and
`detail` and `cause` are untrusted text.

- `status` — the HTTP status, on a status that is not 2xx, and on a 2xx whose
  body broke off, timed out, is not JSON or is `null`. GitLab's empty listing
  below the root has `status` 404 too.
- `detail` — the forge's body cut to 300 characters, on a status that is not 2xx.
  GitHub's 404 has none.
- `cause` — the platform's own error, where it threw: no answer, a request past
  its time, a body that broke off or is not JSON, a GitLab pagination link that
  does not parse. A project URL or `baseUrl` that does not parse keeps no `cause`,
  because the platform's error would carry the address.

**`not-found`** is the "ref / path doesn't exist" signal: fall back to a
default-branch read or other recovery on it. A GitLab request without a token
may get it for a private project.

**`rate-limited`.** Wait before trying again; GitLab has already retried, so do
not put a tight loop on top.

**Retrying a write.** `retryable` says another try may succeed, not that the
failed one had no effect: after `unreachable`, `timed-out` or `unavailable` a
write may have landed. These calls converge when replayed: `ensureBranch` (does
nothing if the branch exists), GitLab's `ensureFork` (adopts the existing fork)
and GitLab's `openPullRequest` (returns the open merge request). For any other
write, including `commitFiles`, `writeFile` and GitHub's `openPullRequest`, read
the branch or the pull requests before replaying.

## What this is NOT

- Not an Octokit replacement. Functions cover read + write + branch + fork + PR open; everything else (issues, releases, etc.) stays on the source's own SDK.
- Not a sync engine. Each call is independent; no local working tree, no shadow state.
- Not a language-aware index. Symbol extraction + content cache live in [`@verevoir/context`](https://github.com/verevoir/context) on top.

## Checks

`npm run check-names` fails when two tracked file names differ only by case (`Docs/a.md` and `docs/a.md`), because a folder on macOS or Windows cannot hold both.

## See also

- [`@verevoir/context`](https://github.com/verevoir/context) — in-process content + symbol cache for LLM context windows.
- [`@verevoir/llm`](https://github.com/verevoir/llm) — provider-agnostic LLM call surface.

## License

Apache-2.0.
