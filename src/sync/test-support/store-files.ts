/**
 * File-level helpers for tests of the single-document stores (`../store-file.ts`): the ledger
 * and the learned aliases. Not part of the barrel, because they import `node:fs`.
 */
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { BACKUP_DIR } from '../store-file.js';

/**
 * The names in the backup directory beside a store, SORTED: `readdir` returns the directory's
 * own order, which is alphabetical on APFS and hash order on ext4. Empty when there is none.
 */
export async function listBackups(storeDir: string): Promise<string[]> {
  try {
    return (await readdir(path.join(storeDir, BACKUP_DIR))).sort();
  } catch {
    return [];
  }
}

/**
 * Put something at `filePath` that exists and cannot be read as a file: a directory. `readFile`
 * fails with EISDIR, which is an I/O error like EACCES or EIO and, unlike a permission bit,
 * behaves the same when the suite runs as root.
 */
export async function putUnreadable(filePath: string): Promise<void> {
  await mkdir(filePath, { recursive: true });
}
