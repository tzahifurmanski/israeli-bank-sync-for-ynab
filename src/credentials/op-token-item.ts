/**
 * The token item: the one 1Password item the app writes (DECISIONS #162).
 *
 * The credentials note (`op-note.ts`) holds every bank login, and the app only reads it; the
 * migration script alone writes it. What the app obtains for itself, OneZero's long-lived
 * `idToken` (`otpLongTermToken`) and the phone number a OneZero sign-in captures, lives in a
 * small secure note of its own beside it, titled `<item>-tokens`, in the same vault. A OneZero
 * sign-in rewrites that item only, so no save ever writes a bank password again.
 *
 * The item holds one CONCEALED field, `tokens`, with JSON:
 * `{ schemaVersion: 1, updatedAt, oneZero: { [itemName]: { otpLongTermToken?, phone? } } }`,
 * keyed by the OneZero login's item name in the note.
 *
 * Every `op` call goes through the injectable `exec` (the bounded runner in `op-exec.ts`), and a
 * value only ever travels on standard input, never on the command line. No message names a value.
 */

import { CredentialBundleParseError, CredentialReadError } from './types.js';
import { resolveNoteLocation, type NoteLocationOptions } from './op-location.js';
import { listItems } from './op-note.js';
import { setOpItemField } from './op-item-field.js';
import { opFieldRef } from './op-read.js';
import { defaultExec, execMessageOnly, isRecord, OpTimeoutError, type OpExec } from './op-exec.js';
import { PRODUCT_NAME } from '../sync/product.js';

/** The item's one field. */
export const TOKEN_ITEM_FIELD = 'tokens';

/** The fields of a OneZero login the token item may hold; nothing else is ever written there. */
export const TOKEN_ITEM_ONEZERO_FIELDS = ['otpLongTermToken', 'phone'] as const;
export type TokenItemOneZeroField = (typeof TOKEN_ITEM_ONEZERO_FIELDS)[number];

export type OneZeroTokens = Partial<Record<TokenItemOneZeroField, string>>;

export interface TokenItemContent {
  schemaVersion: 1;
  updatedAt: string;
  /** Keyed by the OneZero login's item name in the credentials note. */
  oneZero: Record<string, OneZeroTokens>;
}

export interface TokenItemOptions extends NoteLocationOptions {
  exec?: OpExec;
}

/** The token item's title: the credentials note's title plus `-tokens`. */
export function tokenItemTitle(item: string): string {
  return `${item}-tokens`;
}

/** Whether `field` is one the token item holds. */
export function isTokenItemOneZeroField(field: string): field is TokenItemOneZeroField {
  return (TOKEN_ITEM_ONEZERO_FIELDS as readonly string[]).includes(field);
}

/** An empty item's content, stamped `now`. */
export function emptyTokenItem(now: Date = new Date()): TokenItemContent {
  return { schemaVersion: 1, updatedAt: now.toISOString(), oneZero: {} };
}

function where(title: string): string {
  return `the "${title}" item's "${TOKEN_ITEM_FIELD}" field`;
}

/**
 * Parse the item's JSON. A failure names the place and the fix, never a value: delete the item
 * in 1Password and the app falls back to the note's token, and writes the item again at the next
 * OneZero sign-in.
 */
export function parseTokenItem(raw: string, title: string): TokenItemContent {
  const fail = (detail: string): CredentialBundleParseError =>
    new CredentialBundleParseError(
      `${where(title)} ${detail}. Delete the "${title}" item in 1Password: the app then uses the ` +
        `token in the credentials note, and saves this item again at the next OneZero sign-in.`
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw fail('is not JSON');
  }
  if (!isRecord(parsed)) throw fail('is not a JSON object');
  if (parsed.schemaVersion !== 1) throw fail('has a schemaVersion other than 1');
  if (typeof parsed.updatedAt !== 'string') throw fail('has no updatedAt');
  if (!isRecord(parsed.oneZero)) throw fail('has no oneZero object');

  const oneZero: Record<string, OneZeroTokens> = {};
  for (const [itemName, entry] of Object.entries(parsed.oneZero)) {
    if (!isRecord(entry)) throw fail(`has a oneZero entry "${itemName}" that is not an object`);
    const tokens: OneZeroTokens = {};
    for (const field of TOKEN_ITEM_ONEZERO_FIELDS) {
      const value = entry[field];
      if (value === undefined) continue;
      if (typeof value !== 'string') {
        throw fail(`has a non-string "${field}" for "${itemName}"`);
      }
      if (value !== '') tokens[field] = value;
    }
    oneZero[itemName] = tokens;
  }
  return { schemaVersion: 1, updatedAt: parsed.updatedAt, oneZero };
}

/** The JSON written to the item, rebuilt field by field from known keys. */
export function serializeTokenItem(content: TokenItemContent): string {
  const oneZero: Record<string, OneZeroTokens> = {};
  for (const [itemName, entry] of Object.entries(content.oneZero)) {
    const tokens: OneZeroTokens = {};
    for (const field of TOKEN_ITEM_ONEZERO_FIELDS) {
      const value = entry[field];
      if (value !== undefined) tokens[field] = value;
    }
    oneZero[itemName] = tokens;
  }
  return JSON.stringify({ schemaVersion: 1, updatedAt: content.updatedAt, oneZero });
}

const MISSING = /isn't an item|not found|no item|isn't a field/i;
const AMBIGUOUS = /more than one item/i;

/**
 * Read the token item: one `op read op://<vault>/<item>-tokens/tokens`. A missing item (or a
 * missing field) is `null`, "no tokens saved yet": an install from before the item existed reads
 * its OneZero token from the note as it always did. Any other failure is a
 * {@link CredentialReadError}, like the note's.
 */
export function readTokenItem(opts: TokenItemOptions = {}): TokenItemContent | null {
  const { vault, item } = resolveNoteLocation(opts);
  const title = tokenItemTitle(item);
  const exec = opts.exec ?? defaultExec;
  // Validates the vault and the title before any `op` call (throws without echoing a value).
  const ref = opFieldRef({ vault, item: title, field: TOKEN_ITEM_FIELD });

  let raw: string;
  try {
    raw = exec('op', ['read', ref]);
  } catch (error) {
    if (error instanceof OpTimeoutError) {
      throw new CredentialReadError(
        `${error.message} (The app was reading the "${title}" item in vault "${vault}".)`
      );
    }
    const text = error instanceof Error ? error.message : '';
    if (AMBIGUOUS.test(text)) {
      throw new CredentialReadError(
        `Vault "${vault}" has more than one item titled "${title}". Keep the one modified most ` +
          `recently, delete the others, then retry.`
      );
    }
    if (MISSING.test(text)) return null;
    throw new CredentialReadError(
      `Failed to read ${where(title)} from 1Password. Unlock 1Password (run 'op signin' or ` +
        `approve the biometric prompt), then retry.${text === '' ? '' : ` op error: ${text}`}`
    );
  }
  return parseTokenItem(raw, title);
}

const NOTES_TEXT = `Managed by ${PRODUCT_NAME}: the tokens the app obtains itself (OneZero). Do not hand-edit; delete it and the app saves it again at the next OneZero sign-in.`;

/**
 * Write the token item. With no item of that title, one `op item create`; with one, an in-place
 * `op item edit` of its `tokens` field through `setOpItemField` (the item's own JSON, which holds
 * nothing but these tokens, on standard input). Two items of that title fail loud and change
 * nothing. Never touches the credentials note.
 */
export function writeTokenItem(content: TokenItemContent, opts: TokenItemOptions = {}): void {
  const { vault, item } = resolveNoteLocation(opts);
  const title = tokenItemTitle(item);
  const exec = opts.exec ?? defaultExec;
  const value = serializeTokenItem(content);

  const existing = listItems(exec, vault, [title]);
  if (existing.length > 1) {
    throw new Error(
      `Vault "${vault}" has ${existing.length} items titled "${title}"; nothing was saved. Keep ` +
        `the one modified most recently, delete the others, then retry the save.`
    );
  }
  const only = existing[0];
  if (only !== undefined) {
    setOpItemField({ vault, item: only.id, field: TOKEN_ITEM_FIELD, value }, exec);
    return;
  }
  const template = {
    title,
    category: 'SECURE_NOTE',
    fields: [
      { id: TOKEN_ITEM_FIELD, label: TOKEN_ITEM_FIELD, type: 'CONCEALED', value },
      {
        id: 'notesPlain',
        label: 'notesPlain',
        purpose: 'NOTES',
        type: 'STRING',
        value: NOTES_TEXT,
      },
    ],
  };
  // `--template /dev/stdin`, not `-`: see `writeNote` in op-note.ts for why.
  execMessageOnly(
    exec,
    ['item', 'create', '--vault', vault, '--template', '/dev/stdin'],
    JSON.stringify(template)
  );
}
