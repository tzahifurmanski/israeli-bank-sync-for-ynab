/**
 * The token item: the one 1Password item the app writes (DECISIONS #162).
 *
 * The app only reads the person's own logins (`credential-load.ts`). What it obtains for itself,
 * OneZero's long-lived `idToken` (`otpLongTermToken`) and the phone number a OneZero sign-in
 * captures, lives in a small secure note of its own, titled `<item>-tokens`, in the app's vault.
 * A OneZero sign-in rewrites that item only, so no save ever writes a bank password.
 *
 * The item holds one CONCEALED field, `tokens`, with JSON:
 * `{ schemaVersion: 1, updatedAt, oneZero: { [itemName]: { otpLongTermToken?, phone? } } }`,
 * keyed by the OneZero login's name (its `itemName` in `config/accounts.json`).
 *
 * Every `op` call goes through the injectable `exec` (the bounded runner in `op-exec.ts`), and a
 * value only ever travels on standard input, never on the command line. No message names a value.
 */

import { CredentialBundleParseError } from './types.js';
import { resolveAppLocation, type AppLocationOptions } from './op-location.js';
import { listItems } from './op-list.js';
import { setOpItemField } from './op-item-field.js';
import { defaultExec, execMessageOnly, isRecord, type OpExec } from './op-exec.js';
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
  /** Keyed by the OneZero login's name (its `itemName` in `config/accounts.json`). */
  oneZero: Record<string, OneZeroTokens>;
}

export interface TokenItemOptions extends AppLocationOptions {
  exec?: OpExec;
}

/** The token item's title: `YNAB_SYNC_OP_ITEM` plus `-tokens`. */
export function tokenItemTitle(item: string): string {
  return `${item}-tokens`;
}

/** Whether `field` is one the token item holds. */
export function isTokenItemOneZeroField(field: string): field is TokenItemOneZeroField {
  return (TOKEN_ITEM_ONEZERO_FIELDS as readonly string[]).includes(field);
}

function where(title: string): string {
  return `the "${title}" item's "${TOKEN_ITEM_FIELD}" field`;
}

/**
 * Parse the item's JSON. A failure names the place and the fix, never a value: delete the item
 * in 1Password, and the app writes it again at the next OneZero sign-in.
 */
export function parseTokenItem(raw: string, title: string): TokenItemContent {
  const fail = (detail: string): CredentialBundleParseError =>
    new CredentialBundleParseError(
      `${where(title)} ${detail}. Delete the "${title}" item in 1Password, and the app then asks for one ` +
        `OneZero sign-in and saves the item again.`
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

/**
 * `content` (null when nothing was saved yet) with `saved` laid over one login's entry, stamped
 * `now`. Every other login and field stays, because a write replaces the whole item.
 */
export function withOneZeroToken(
  content: TokenItemContent | null,
  itemName: string,
  saved: OneZeroTokens,
  now: Date = new Date()
): TokenItemContent {
  const oneZero = content?.oneZero ?? {};
  return {
    schemaVersion: 1,
    updatedAt: now.toISOString(),
    oneZero: { ...oneZero, [itemName]: { ...oneZero[itemName], ...saved } },
  };
}

const NOTES_TEXT = `Managed by ${PRODUCT_NAME}: the tokens the app obtains itself (OneZero). Do not hand-edit; delete it and the app saves it again at the next OneZero sign-in.`;

/**
 * Write the token item. With no item of that title, one `op item create`; with one, an in-place
 * `op item edit` of its `tokens` field through `setOpItemField` (the item's own JSON, which holds
 * nothing but these tokens, on standard input). Two items of that title fail loud and change
 * nothing. Never touches a login.
 */
export function writeTokenItem(content: TokenItemContent, opts: TokenItemOptions = {}): void {
  const { vault, item } = resolveAppLocation(opts);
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
  // `--template /dev/stdin`, not the documented `-`: Node gives the child a socket as its input,
  // which op does not take for a pipe. With `-` it ignored the template and made an empty item
  // (observed against op 2.x). Category and title live only in the template: op refuses a flag too.
  execMessageOnly(
    exec,
    ['item', 'create', '--vault', vault, '--template', '/dev/stdin'],
    JSON.stringify(template)
  );
}
