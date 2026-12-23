/**
 * What a vault holds, by title: one `op item list`, which reads item overviews and never an
 * item's fields, so no secret is fetched. Used before the token item is written and by
 * `npm run doctor`.
 */

import { execMessageOnly, isRecord, type OpExec } from './op-exec.js';

export interface ListedItem {
  id: string;
  title: string;
  /** `updated_at` as `op item list` shows it, when it is a string. */
  updatedAt?: string;
}

/**
 * Every item of `vault`, from ONE `op item list`. Each entry of a listing carries the item's
 * metadata, and `additional_information` can hold a login's username: only `id`, `title` and
 * `updated_at` are kept, the rest is parsed and dropped, never shown. A real empty vault prints
 * `[]` (measured with op 2.x), so no output at all is an error.
 */
export function listVault(exec: OpExec, vault: string): ListedItem[] {
  const raw = execMessageOnly(exec, ['item', 'list', '--vault', vault, '--format', 'json']);
  if (raw.trim() === '') {
    throw new Error('Unexpected empty output from "op item list" (an empty vault prints [])');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never forward the raw output or JSON.parse's own message (it quotes a snippet).
    throw new Error('Unexpected non-JSON output from "op item list"');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('Unexpected output from "op item list": not a JSON list');
  }
  const items: ListedItem[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.title !== 'string') {
      continue;
    }
    if (entry.id.length > 0) {
      const updatedAt = typeof entry.updated_at === 'string' ? entry.updated_at : undefined;
      items.push({
        id: entry.id,
        title: entry.title,
        ...(updatedAt !== undefined && { updatedAt }),
      });
    }
  }
  return items;
}

/** The items of `vault` whose title is exactly one of `titles`. */
export function listItems(exec: OpExec, vault: string, titles: readonly string[]): ListedItem[] {
  return listVault(exec, vault).filter((entry) => titles.includes(entry.title));
}
