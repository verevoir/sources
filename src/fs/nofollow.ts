// Internal file primitives for the fs adapter, opening with O_NOFOLLOW where the
// system has it. NOT part of the package's public surface: package.json
// `exports` maps `./fs` to `./dist/fs/index.js` only, so these are unreachable
// to consumers. They do no root containment themselves; callers in ./index.ts
// run `ensureSafePath` first. Tests import them from this file directly.

import { promises as fsPromises, constants as fsConstants } from 'node:fs';
import { SourceApiError } from '../index.js';

/** Write `content` to `abs`. Where the system has `O_NOFOLLOW`, the kernel
 * refuses a symlink leaf at open time (`ELOOP`), which closes the leaf race for
 * writes; where it has none, the caller's own look before this is the only one
 * (see the header of ./index.ts). Lives in this internal module, NOT the public `./fs` entry point:
 * it does no root containment of its own, so it must only be reached
 * through `writeFile`/`commitFiles` after `ensureSafePath`. */
export async function writeFileNoFollow(
  abs: string,
  content: string,
  verb: string,
  relativePath: string
): Promise<void> {
  let handle: Awaited<ReturnType<typeof fsPromises.open>>;
  try {
    handle = await fsPromises.open(
      abs,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      throw new SourceApiError(
        `${verb}: ${relativePath} is a symlink — refusing to write through it`
      );
    }
    throw new SourceApiError(
      `${verb}: ${relativePath} could not be opened for writing (${code ?? String(err)})`
    );
  }
  try {
    await handle.writeFile(content, 'utf8');
  } finally {
    await handle.close();
  }
}

/** Read `abs`, refusing every symlink leaf, dangling or not: at the open where
 * the system has `O_NOFOLLOW`, else by an `lstat` before it (what that leaves
 * open is in the header of ./index.ts). `ENOENT` is rethrown unwrapped so callers'
 * not-found mapping keeps working. Internal for the same reason: no
 * containment of its own.
 *
 * Returns the RAW bytes (a `Buffer`), not a decoded string — the caller
 * decides how to interpret them (UTF-8 text, or binary via
 * `classifyFileContent` in `../binary.js`). Deciding that here would mean
 * every caller gets a decode whether it wants one or not. */
export async function readFileNoFollow(
  abs: string,
  verb: string,
  relativePath: string
): Promise<Buffer> {
  let handle: Awaited<ReturnType<typeof fsPromises.open>>;
  try {
    if (fsConstants.O_NOFOLLOW === undefined && (await fsPromises.lstat(abs)).isSymbolicLink()) {
      // ELOOP is what the flag would raise, so both refusals share one wording.
      throw Object.assign(new Error('a link, and no no-follow flag here'), { code: 'ELOOP' });
    }
    handle = await fsPromises.open(abs, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') throw err;
    if (code === 'ELOOP') {
      throw new SourceApiError(
        `${verb}: ${relativePath} is a symlink — refusing to read through it`
      );
    }
    throw new SourceApiError(
      `${verb}: ${relativePath} could not be opened for reading (${code ?? String(err)})`
    );
  }
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
