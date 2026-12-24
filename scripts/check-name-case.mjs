// Fails when two tracked names differ only by case. It asks git and does not walk
// the folder: on macOS and Windows a folder cannot show both names of such a pair.
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { namesDifferingOnlyByCase } from './name-case.mjs';

const listing = execFileSync('git', ['ls-files', '-z'], {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  encoding: 'utf8',
  maxBuffer: Infinity,
});

const groups = namesDifferingOnlyByCase(listing);
if (groups.length > 0) {
  process.stderr.write(
    'Tracked names that differ only by case; rename all but one of each group:\n'
  );
  for (const names of groups) {
    process.stderr.write(`- ${names.map((name) => JSON.stringify(name)).join(', ')}\n`);
  }
  process.exitCode = 1;
}
