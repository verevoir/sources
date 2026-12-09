// Judges a caller's `baseUrl` for the GitLab and GitHub adapters. Internal: the package does not export it.
import { SourceApiError } from './index.js';

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

function refuse(kind: 'invalid-input' | 'not-allowed', message: string): SourceApiError {
  return new SourceApiError(message, undefined, undefined, { kind });
}

/** The URL a caller's `baseUrl` names, with a trailing `/` dropped from its
 * path; undefined for `''` (unset). Throws `SourceApiError`: `invalid-input` for
 * an address that does not parse or has a user part, query or fragment;
 * `not-allowed` for a scheme other than https, or http to a host other than
 * localhost, 127.0.0.1 or [::1].
 *
 * http only to this machine, because a token sent there crosses no network; to
 * any other host it would travel in clear. A user part is refused, not
 * stripped: a credential in an address is a mistake to report, and it would
 * otherwise travel beside the token.
 *
 * No message repeats the input and no `cause` is kept (Node's invalid-URL error
 * carries the input), so a credential pasted into an address is never printed. */
export function parseBaseUrl(baseUrl: string): URL | undefined {
  if (baseUrl === '') return undefined;
  let u: URL;
  try {
    u = new URL(baseUrl.trim());
  } catch {
    throw refuse(
      'invalid-input',
      'baseUrl does not parse as an absolute URL — give the address as copied from the browser, e.g. https://gitlab.example.com'
    );
  }
  if (u.username || u.password)
    throw refuse(
      'invalid-input',
      'baseUrl has a user part — remove it; the token goes in env.token'
    );
  // `search` and `hash` are empty for a bare `?` or `#`, so look at the text.
  if (baseUrl.includes('?') || baseUrl.includes('#')) {
    throw refuse('invalid-input', 'baseUrl has a query or fragment — remove it');
  }
  const local = u.protocol === 'http:' && LOCAL_HOSTS.includes(u.hostname);
  if (u.protocol !== 'https:' && !local) {
    throw refuse('not-allowed', 'baseUrl must be https, or http to localhost, 127.0.0.1 or [::1]');
  }
  if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, '') || '/';
  return u;
}

/** `base`'s path (`''` for a root address); `parseBaseUrl` has already dropped
 * any trailing `/`. */
export function basePath(base: URL): string {
  return base.pathname === '/' ? '' : base.pathname;
}

/** The rule for "under `baseUrl`": same scheme, host and port, and a path equal
 * to the base's or continuing below it at a `/`. Gives the path below the base,
 * or undefined when `u` is not under it. */
export function underBase(u: URL, base: URL): string | undefined {
  if (u.protocol !== base.protocol || u.host !== base.host) return undefined;
  const bp = basePath(base);
  if (u.pathname === bp || u.pathname.startsWith(`${bp}/`)) return u.pathname.slice(bp.length);
  return undefined;
}
