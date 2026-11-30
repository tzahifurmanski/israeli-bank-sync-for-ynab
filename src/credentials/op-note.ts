/**
 * Credential bundle store — 1Password note write side.
 *
 * Used by the migration script (`scripts/migrate-credentials-to-note.ts`)
 * and by OneZero's token write-back. Every `op` call goes
 * through an injectable `exec` (tests supply a fake); secrets are NEVER
 * placed on argv — templates are delivered via stdin, read by op as the
 * file `/dev/stdin` (`op item create --template /dev/stdin`).
 */

import type { CredentialBundle } from './types.js';
import { legacyNewNoteTitle, previousNoteTitle, resolveNoteLocation } from './op-location.js';
import { PRODUCT_NAME } from '../sync/product.js';
import { defaultExec, execMessageOnly, isRecord, opFailure, type OpExec } from './op-exec.js';

export interface OpNoteOptions {
  /** 1Password vault name. Default: env `YNAB_SYNC_OP_VAULT`, else `'YNAB-Automation'`. */
  vault?: string;
  /** 1Password item name. Default: env `YNAB_SYNC_OP_ITEM`, else `'YNAB-Sync-Credentials'`. */
  item?: string;
  /** Injectable `op` runner (tests supply a fake). Defaults to a no-shell `execFileSync('op', args, { input })`. */
  exec?: OpExec;
}

/**
 * Read the raw `credentials` field JSON from the note (same single `op read`
 * ref the store uses — kept here too so `op-note.ts` callers, e.g. the
 * migration script's "does a note already exist with valid content" checks,
 * don't need to import from `credential-store.ts`).
 */
export function readNoteRaw(opts: OpNoteOptions = {}): string {
  const { ref } = resolveNoteLocation(opts);
  const exec = opts.exec ?? defaultExec;
  return exec('op', ['read', ref]);
}

export interface NoteExistsResult {
  exists: boolean;
  id?: string;
}

/**
 * Check whether the credentials note item exists in the vault.
 *
 * Runs `op item get <item> --vault <vault> --format json`. A nonexistent
 * item makes `op` exit non-zero with error text containing "isn't an item"
 * (or, defensively, "not found") — matched case-insensitively and treated
 * as `{ exists: false }`. Any OTHER failure (locked vault, network, auth) is
 * a real problem and is rethrown rather than silently treated as not-found.
 */
export function noteExists(opts: OpNoteOptions = {}): NoteExistsResult {
  const { vault, item } = resolveNoteLocation(opts);
  const exec = opts.exec ?? defaultExec;

  let raw: string;
  try {
    raw = exec('op', ['item', 'get', item, '--vault', vault, '--format', 'json']);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/isn't an item|not found/i.test(message)) {
      return { exists: false };
    }
    // This command's stdout is `--format json` item output (concealed values) — see opFailure.
    throw opFailure(error);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never forward the raw op output or JSON.parse's own message (which quotes a snippet
    // of the source) — `raw` is `op item get ... --format json` output and could contain
    // secret field values if the item is malformed/truncated.
    throw new Error('Unexpected non-JSON output from "op item get"');
  }
  if (isRecord(parsed) && typeof parsed.id === 'string' && parsed.id.length > 0) {
    return { exists: true, id: parsed.id };
  }
  return { exists: true };
}

type OpFieldTemplate =
  | { id: 'credentials'; label: 'credentials'; type: 'CONCEALED'; value: string }
  | {
      id: 'notesPlain';
      label: 'notesPlain';
      purpose: 'NOTES';
      type: 'STRING';
      value: string;
    };

const NOTES_WARNING = `Managed by ${PRODUCT_NAME}. Regenerate with: npx tsx scripts/migrate-credentials-to-note.ts --force. Do not hand-edit.`;

function buildItemTemplate(
  title: string,
  bundleJson: string
): { title: string; category: 'SECURE_NOTE'; fields: OpFieldTemplate[] } {
  return {
    title,
    category: 'SECURE_NOTE',
    fields: [
      { id: 'credentials', label: 'credentials', type: 'CONCEALED', value: bundleJson },
      {
        id: 'notesPlain',
        label: 'notesPlain',
        purpose: 'NOTES',
        type: 'STRING',
        value: NOTES_WARNING,
      },
    ],
  };
}

/**
 * Explicitly serialize a bundle to the JSON that gets written into the note.
 *
 * `CredentialBundle` values returned by `parseCredentialBundle` carry a
 * redacted `toJSON` (see `credential-store.ts`), so this rebuilds a plain
 * object from the bundle's own fields rather than calling
 * `JSON.stringify(bundle)` directly — the redaction guard must never be able
 * to defeat the one legitimate place secrets are meant to be serialized.
 */
function serializeBundle(bundle: CredentialBundle): string {
  const plain = {
    schemaVersion: bundle.schemaVersion,
    updatedAt: bundle.updatedAt,
    ynab: bundle.ynab,
    banks: bundle.banks,
  };
  return JSON.stringify(plain);
}

export interface ListedItem {
  id: string;
  title: string;
  /** `updated_at` as `op item list` shows it, when it is a string. */
  updatedAt?: string;
}

/**
 * The items of `vault` whose title is one of `titles`, from ONE `op item list`. Each entry of a
 * listing carries the item's metadata, and `additional_information` can hold a login's username:
 * only `id`, `title` and `updated_at` are kept, the rest is parsed and dropped, never shown. A
 * real empty vault prints `[]` (measured with op 2.x), so no output at all is an error.
 */
export function listItems(exec: OpExec, vault: string, titles: readonly string[]): ListedItem[] {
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
    if (entry.id.length > 0 && titles.includes(entry.title)) {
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

/** The note's own copies in `vault`: under its title, set aside, and the old order's `-new`. */
export function listNoteCopies(exec: OpExec, vault: string, item: string): ListedItem[] {
  return listItems(exec, vault, [item, previousNoteTitle(item), legacyNewNoteTitle(item)]);
}

function describeItem(i: ListedItem): string {
  return `"${i.title}" (id ${i.id}${i.updatedAt === undefined ? '' : `, modified ${i.updatedAt}`})`;
}

function describeItems(items: readonly ListedItem[]): string {
  return items.map(describeItem).join(' and ');
}

/** Where 1Password keeps a deleted item, said wherever a message asks someone to delete one. */
const RECENTLY_DELETED = 'a deleted item stays in Recently Deleted for 30 days';

/**
 * Two or more notes with the real title: two saves ran at once (there is no lock between the
 * app and the migration script). Detected at the start of every write and at boot; this says
 * which to keep, by date when the listing gave one. `when` is `write` for a save it refused.
 */
export function duplicateNotesMessage(
  item: string,
  vault: string,
  notes: readonly ListedItem[] = [],
  when: 'write' | 'read' = 'write'
): string {
  const which =
    notes.length === 0
      ? ''
      : ` (${notes
          .map((n) => `id ${n.id}${n.updatedAt === undefined ? '' : `, modified ${n.updatedAt}`}`)
          .join('; ')})`;
  const count = notes.length > 1 ? `${notes.length} notes` : 'more than one note';
  return (
    `Found ${count} titled "${item}" in vault "${vault}"${which}. Two saves ran at once (for ` +
    `example the migration script while the app was saving).` +
    (when === 'write' ? ' Nothing was changed.' : '') +
    ` In 1Password, keep the one modified most recently, delete the other (${RECENTLY_DELETED}), ` +
    `then retry.`
  );
}

/**
 * No note under the real name, but copies an interrupted save left (two failures in a row, or a
 * process that died between the set-aside and the create): the boot reader names them and says
 * how to restore the note. It never reads the credentials from a copy.
 */
export function interruptedSaveMessage(
  item: string,
  vault: string,
  copies: readonly ListedItem[]
): string {
  const verb = copies.length > 1 ? 'are' : 'is';
  const fix =
    copies.length > 1
      ? `Rename the one modified most recently to "${item}" in 1Password and delete the other ` +
        `(${RECENTLY_DELETED}), then retry.`
      : `Rename it to "${item}" in 1Password, then retry.`;
  return (
    `No "${item}" note in vault "${vault}", but ${describeItems(copies)} ${verb} there: a save ` +
    `was interrupted (two failures in a row, or the app stopped in the middle of a save). ${fix}`
  );
}

/**
 * A `<item>-new` from the write before DECISIONS #130 was the NEWER copy under that order, so it
 * is never deleted unread: the write refuses, naming what is there and what to do.
 */
function legacyCopyMessage(
  item: string,
  vault: string,
  legacy: ListedItem,
  live: ListedItem | undefined
): string {
  if (live === undefined) {
    return (
      `No "${item}" note in vault "${vault}", but ${describeItem(legacy)} is there: a save by an ` +
      `older version of the app was interrupted. Nothing was changed. Rename "${legacy.title}" ` +
      `to "${item}" in 1Password, then retry.`
    );
  }
  return (
    `Found ${describeItem(legacy)} beside ${describeItem(live)} in vault "${vault}": a save by ` +
    `an older version of the app was interrupted, and "${legacy.title}" may hold newer ` +
    `credentials. Nothing was changed. In 1Password, compare the two, keep the newer one as ` +
    `"${item}" (rename it if it is the "-new" one) and delete the other (${RECENTLY_DELETED}), ` +
    `then retry.`
  );
}

/** A second listing after a failed step, or undefined when that listing fails too. */
function relist(exec: OpExec, vault: string, item: string): ListedItem[] | undefined {
  try {
    return listNoteCopies(exec, vault, item);
  } catch {
    return undefined;
  }
}

/**
 * Write the bundle into the 1Password secure note, creating or replacing it.
 *
 * The order keeps the note under its real name through any SINGLE failure (DECISIONS #130): a
 * reader (`op read op://<vault>/<item>/credentials` at boot) finds the old copy or the new one.
 * Two failures in a row, or the process dying between steps 3 and 4, can leave the old note
 * only under `<item>-previous`; the next write completes the save, and the boot reader's error
 * names that copy and says to rename it back. The write before DECISIONS #130 created
 * `<item>-new`, deleted the old note and then renamed the new one, so one failed rename left no
 * `<item>` at all.
 *
 * 1. **List** the vault once (`op item list`): the note, and any copy an interrupted save left.
 *    Refused before anything changes: two notes with the real title (two saves ran at once; the
 *    message says which to keep), and any `<item>-new` (under the old order it was the NEWER
 *    copy, so it is never deleted unread).
 * 2. **A stale set-aside copy.** A `<item>-previous` beside a live note is OLDER than it (the save
 *    that set it aside then created `<item>`), so it is deleted first, which frees the name.
 * 3. **Set the note aside:** `op item edit <id> title=<item>-previous`. (`title=` is the form
 *    production has always used; `op item edit --title` would do the same and is not used.)
 * 4. **Create the replacement under the real name** (`op item create --template /dev/stdin`, the
 *    bundle on stdin). A failed create renames the set-aside note back.
 * 5. **Delete** the set-aside note by id. `op item delete` moves it to Recently Deleted, where
 *    1Password keeps it for 30 days.
 *
 * **After ANY failed step the vault is listed again**, timeout or not: op can exit non-zero after
 * its change reached 1Password. The write then acts on what the vault holds: a rename or create
 * that landed carries on (a create undone by renaming the old note back would leave two notes
 * with the real title), one that did not is reported or undone, and no message says "nothing was
 * changed" unless that second listing showed it. When the second listing fails too, the error
 * says what to look for and what to do either way.
 *
 * With no note under the real name (a first write, or a save interrupted between steps 3 and 4),
 * step 3 is skipped and step 5 deletes the `-previous` copy: the caller's bundle is the newest
 * content (the app holds the note it loaded, plus the edit).
 *
 * There is no lock between processes. The migration script run while the app is between steps 3
 * and 4 can end with two notes titled `<item>`; the next write and the next boot say so.
 *
 * Every message names titles, ids and dates, never a value. Secrets go on stdin, never argv.
 */
export function writeNote(bundle: CredentialBundle, opts: OpNoteOptions = {}): void {
  const { vault, item } = resolveNoteLocation(opts);
  const exec = opts.exec ?? defaultExec;
  const asideTitle = previousNoteTitle(item);
  // --template /dev/stdin, NOT the documented `-` stdin marker: Node's execFileSync feeds child
  // stdin through a macOS socketpair, which op does not recognize as a pipe — with `-` it
  // silently ignores the template and creates an empty item from flags alone (observed against
  // op 2.x on a real vault). Forcing the template to be read as the file /dev/stdin delivers the
  // same bytes reliably. Category and title must live ONLY in the template: op errors when
  // either also appears as a flag.
  const createArgs = ['item', 'create', '--vault', vault, '--template', '/dev/stdin'];
  const template = JSON.stringify(buildItemTemplate(item, serializeBundle(bundle)));

  // 1. What is there.
  const found = listNoteCopies(exec, vault, item);
  const current = found.filter((i) => i.title === item);
  if (current.length > 1) throw new Error(duplicateNotesMessage(item, vault, current));
  const live = current[0];
  const legacy = found.find((i) => i.title === legacyNewNoteTitle(item));
  if (legacy) throw new Error(legacyCopyMessage(item, vault, legacy, live));
  const leftovers = found.filter((i) => i.title === asideTitle);

  if (live) {
    // 2. A set-aside copy beside the live note is older than it: remove it, freeing its name.
    for (const stale of leftovers) {
      try {
        exec('op', ['item', 'delete', stale.id, '--vault', vault]);
      } catch (error) {
        const now = relist(exec, vault, item);
        if (now === undefined || now.some((i) => i.id === stale.id)) {
          const prefix = now === undefined ? 'Could not' : 'Nothing was changed: could not';
          const unchecked = now === undefined ? ' (the vault could not be listed to check)' : '';
          throw opFailure(
            error,
            `${prefix} delete ${describeItems([stale])}, an older copy an earlier save left ` +
              `beside "${item}"${unchecked}.`
          );
        }
        // It was deleted after all: go on.
      }
    }

    // 3. Set the live note aside.
    try {
      exec('op', ['item', 'edit', live.id, `title=${asideTitle}`, '--vault', vault]);
    } catch (error) {
      checkSetAside(error, exec, vault, item, live);
    }
  }

  // 4. The replacement, under the real name.
  try {
    exec('op', createArgs, template);
  } catch (error) {
    if (!createLanded(error, exec, vault, item, live, leftovers)) {
      if (live) renameBack(error, exec, vault, item, live.id);
      const kept = leftovers.length > 0 ? ` ${describeItems(leftovers)} is untouched.` : '';
      throw opFailure(error, `Could not create the "${item}" note in vault "${vault}".${kept}`);
    }
  }

  // 5. The old copies go.
  const toDelete = [
    ...(live ? [{ id: live.id, title: asideTitle }] : []),
    ...(live ? [] : leftovers),
  ];
  const failed: ListedItem[] = [];
  let firstError: unknown;
  for (const old of toDelete) {
    try {
      exec('op', ['item', 'delete', old.id, '--vault', vault]);
    } catch (error) {
      failed.push(old);
      firstError ??= error;
    }
  }
  if (failed.length === 0) return;
  const now = relist(exec, vault, item);
  const stillThere =
    now === undefined ? failed : failed.filter((f) => now.some((i) => i.id === f.id));
  if (stillThere.length === 0) return; // deleted after all
  const unchecked = now === undefined ? ' (the vault could not be listed to check)' : '';
  throw opFailure(
    firstError,
    `The new credentials are saved in "${item}", but the old copy ${describeItems(stillThere)} ` +
      `could not be deleted${unchecked}. Delete it in 1Password (${RECENTLY_DELETED}; the next ` +
      `save also removes it).`
  );
}

/**
 * After a failed set-aside rename: list again and act on what is there. Returns when the rename
 * landed (the write goes on); throws when it did not, or when the vault cannot tell.
 */
function checkSetAside(
  renameError: unknown,
  exec: OpExec,
  vault: string,
  item: string,
  live: ListedItem
): void {
  const asideTitle = previousNoteTitle(item);
  const now = relist(exec, vault, item);
  if (now === undefined) {
    throw opFailure(
      renameError,
      `Could not tell whether "${item}" (id ${live.id}) was set aside as "${asideTitle}". If ` +
        `vault "${vault}" has no "${item}" note, rename "${asideTitle}" to "${item}" in ` +
        `1Password, then retry.`
    );
  }
  const where = now.find((i) => i.id === live.id);
  if (where?.title === asideTitle) return; // it landed
  if (where?.title === item) {
    throw opFailure(
      renameError,
      `Nothing was changed: could not set "${item}" aside to replace it.`
    );
  }
  throw opFailure(
    renameError,
    `The "${item}" note (id ${live.id}) changed in vault "${vault}" while it was being saved ` +
      `(another save at the same time?). Nothing more was done: check the vault in 1Password, ` +
      `then retry.`
  );
}

/**
 * After a failed create: list again. True when the new note is there after all (op can fail
 * after its change landed), false when it is not; throws when the vault cannot tell, or when
 * another note took the real title meanwhile.
 */
function createLanded(
  createError: unknown,
  exec: OpExec,
  vault: string,
  item: string,
  live: ListedItem | undefined,
  leftovers: readonly ListedItem[]
): boolean {
  const now = relist(exec, vault, item);
  if (now === undefined) {
    if (live === undefined) {
      const kept = leftovers.length > 0 ? ` ${describeItems(leftovers)} is untouched.` : '';
      throw opFailure(
        createError,
        `Could not tell whether the "${item}" note was created in vault "${vault}".${kept}`
      );
    }
    const asideTitle = previousNoteTitle(item);
    throw opFailure(
      createError,
      `Could not tell whether the new "${item}" note was created: the old credentials are in ` +
        `"${asideTitle}". If vault "${vault}" has no "${item}" note, rename "${asideTitle}" to ` +
        `"${item}" in 1Password; if it has one, delete "${asideTitle}".`
    );
  }
  const titled = now.filter((i) => i.title === item);
  if (titled.length > 1) throw opFailure(createError, duplicateNotesMessage(item, vault, titled));
  return titled.length === 1;
}

/**
 * Put the set-aside note back under the real name after a create that did not land, then throw
 * the create's failure as "nothing was changed" once a listing shows the old note back. When the
 * rename fails, the vault is listed again: a rename that landed is still "back"; otherwise the
 * error says where the note is.
 */
function renameBack(
  createError: unknown,
  exec: OpExec,
  vault: string,
  item: string,
  id: string
): void {
  const asideTitle = previousNoteTitle(item);
  let renameError: unknown;
  let renamed = true;
  try {
    exec('op', ['item', 'edit', id, `title=${item}`, '--vault', vault]);
  } catch (error) {
    renamed = false;
    renameError = error;
  }
  const now = renamed ? undefined : relist(exec, vault, item);
  if (renamed || now?.some((i) => i.id === id && i.title === item)) {
    throw opFailure(
      createError,
      `Nothing was changed: could not create the new "${item}" note, and the old one is back ` +
        `under its name.`
    );
  }
  // The same sanitiser as every other path: message only, never the exec error itself.
  const createText = opFailure(createError).message;
  if (now === undefined) {
    throw opFailure(
      renameError,
      `Could not create the new "${item}" note (${createText}), nor rename the old one back ` +
        `(the vault could not be listed to check): the credentials are in "${asideTitle}" ` +
        `(id ${id}) in vault "${vault}". If vault "${vault}" has no "${item}" note, rename ` +
        `"${asideTitle}" to "${item}" in 1Password, then retry.`
    );
  }
  throw opFailure(
    renameError,
    `Could not create the new "${item}" note (${createText}), nor rename the old one back: ` +
      `the credentials are in "${asideTitle}" (id ${id}) in vault "${vault}". Rename it to ` +
      `"${item}" in 1Password, then retry.`
  );
}
