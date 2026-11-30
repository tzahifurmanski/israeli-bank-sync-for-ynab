/**
 * Atomic JSON file writes — the ONE way this repo puts a JSON document on disk.
 *
 * `writeFile` truncates the target before it writes, so any reader that overlaps the
 * write sees an empty or partial file: the review page's GET while a row PATCH is being
 * persisted (a 500 "Failed to fetch session"), the detached sync worker reading the alias
 * store the web server is rewriting (silently zero aliases — `readStore` swallows the parse
 * error), a crash mid-write (a truncated decisions ledger reads as "no decisions at all").
 * The first CI run of the e2e suite (2026-09-01) hit the session case twice on the slower
 * runner.
 *
 * Writing to a sibling temp file and `rename`-ing over the target is atomic within one
 * directory on POSIX, so readers only ever see the previous or the new complete document.
 * The temp name is unique per CALL (not per process — two writers in one process would
 * share a pid) and never ends in `.json`, so extension-filtered listings such as
 * `listSyncSessions` never pick one up; `*.tmp` is gitignored for the crash-between-write-
 * and-rename case, and a failed write removes its own temp file.
 */
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    // 0600: these files hold personal financial data; `rename` keeps the temp file's mode.
    // 'wx': the temp name is fresh per call, so a pre-existing path there is a bug, not a
    // file to overwrite.
    await writeFile(tmpPath, JSON.stringify(value, null, 2), {
      encoding: 'utf-8',
      mode: 0o600,
      flag: 'wx',
    });
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true });
    throw err;
  }
}
