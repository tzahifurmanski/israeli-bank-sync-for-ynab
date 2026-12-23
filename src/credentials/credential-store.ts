/**
 * Credential bundle store — read + parse side.
 *
 * The app loads ALL credentials once at startup from a single 1Password
 * secure note (item `YNAB-Sync-Credentials`, vault `YNAB-Automation`, custom
 * CONCEALED field `credentials`, read via
 * `op read "op://<vault>/<item>/credentials"`) and keeps the parsed bundle
 * in memory. See `op-note.ts` for the write side (migration script + OneZero
 * token write-back) and `migrate-core.ts` for the one-time migration's pure
 * planning/assembly logic.
 */

import { CREDENTIAL_FIELDS, type ProviderType } from '../../mcp-servers/israeli-banks/src/types.js';
import { CredentialBundleParseError, CredentialReadError, type CredentialBundle } from './types.js';
import { legacyNewNoteTitle, previousNoteTitle, resolveNoteLocation } from './op-location.js';
import { OpTimeoutError, defaultExec, isRecord, type OpExec } from './op-exec.js';
import { duplicateNotesMessage, interruptedSaveMessage, listNoteCopies } from './op-note.js';
import type { ListedItem } from './op-list.js';

function isProviderType(value: string): value is ProviderType {
  return value in CREDENTIAL_FIELDS;
}

/**
 * Make the bundle print a marker instead of its values, under `JSON.stringify` and under
 * `console.log`/`util.inspect` (which never call `toJSON`). Returns the same object. A backstop
 * on the root reference only: see `parseCredentialBundle` for what it does not cover.
 */
export function guardBundle(bundle: CredentialBundle): CredentialBundle {
  const REDACTED_MARKER = '[REDACTED CredentialBundle]';
  for (const key of ['toJSON', Symbol.for('nodejs.util.inspect.custom')]) {
    Object.defineProperty(bundle, key, {
      value: () => REDACTED_MARKER,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
  return bundle;
}

/**
 * Parse + validate a credential bundle JSON string.
 *
 * Pure — no I/O, no process access. Validates: the string is parseable JSON;
 * `schemaVersion === 1`; `updatedAt` is a string parseable as an ISO-8601
 * timestamp; `ynab.accessToken` is a non-empty string; `banks` is an object
 * whose every entry has a `provider` that is a known `CREDENTIAL_FIELDS` key
 * and a `fields` object containing a non-empty string for every field that
 * provider requires (extra fields are allowed and preserved as-is).
 *
 * On failure throws {@link CredentialBundleParseError} with a GENERIC,
 * structural-facts-only message (key/item/field names) — it NEVER echoes the
 * raw input text, and never surfaces `JSON.parse`'s own error message
 * (which quotes a snippet of the source), since either could leak a secret
 * value into logs or the UI.
 *
 * The returned bundle carries a non-enumerable `toJSON` (added via
 * `Object.defineProperty`) that makes any accidental `JSON.stringify(bundle)`
 * or structured-log serialization collapse to the literal string
 * `'[REDACTED CredentialBundle]'` instead of the real secret payload. It also
 * carries the same marker under `Symbol.for('nodejs.util.inspect.custom')`,
 * so `console.log(bundle)` / `util.inspect(bundle)` — which bypass `toJSON`
 * entirely — redact too.
 * Intended serialization (writing the note, diffing, etc.) MUST go through
 * explicit field access — see `collectSecretValues` here and the manual
 * `{schemaVersion, updatedAt, ynab, banks}` reconstruction in
 * `op-note.ts`'s `writeNote` — never `JSON.stringify` on the bundle itself.
 *
 * This is a backstop, NOT the primary control — value-based log redaction
 * (see `collectSecretValues` feeding a redactor) is the real defense. The
 * guard only protects the bundle's own root reference: it's a non-enumerable
 * property, so a spread (`{ ...bundle }`), `Object.assign({}, bundle)`, or
 * `structuredClone(bundle)` produces a plain object that does NOT inherit
 * it — and `banks`/`ynab` sub-objects were never guarded at all, so they
 * remain directly `JSON.stringify`-able (`JSON.stringify(bundle.banks)`
 * leaks real values). Don't rely on this guard for anything beyond catching
 * an accidental top-level stringify/log of the bundle reference itself.
 */
export function parseCredentialBundle(json: string): CredentialBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new CredentialBundleParseError('not valid JSON');
  }

  if (!isRecord(parsed)) {
    throw new CredentialBundleParseError('root value is not a JSON object');
  }

  if (parsed.schemaVersion !== 1) {
    throw new CredentialBundleParseError('unsupported "schemaVersion" (expected 1)');
  }

  if (typeof parsed.updatedAt !== 'string' || Number.isNaN(Date.parse(parsed.updatedAt))) {
    throw new CredentialBundleParseError('"updatedAt" is missing or not a parseable timestamp');
  }

  const ynab = parsed.ynab;
  if (!isRecord(ynab) || typeof ynab.accessToken !== 'string' || ynab.accessToken.length === 0) {
    throw new CredentialBundleParseError('"ynab.accessToken" is missing or empty');
  }

  const banks = parsed.banks;
  if (!isRecord(banks)) {
    throw new CredentialBundleParseError('"banks" is not a JSON object');
  }

  for (const [itemName, entry] of Object.entries(banks)) {
    if (!isRecord(entry)) {
      throw new CredentialBundleParseError(`banks["${itemName}"] is not a JSON object`);
    }

    const provider = entry.provider;
    if (typeof provider !== 'string' || !isProviderType(provider)) {
      throw new CredentialBundleParseError(
        `banks["${itemName}"] has an unknown provider "${String(provider)}"`
      );
    }

    const fields = entry.fields;
    if (!isRecord(fields)) {
      throw new CredentialBundleParseError(`banks["${itemName}"].fields is not a JSON object`);
    }

    for (const field of CREDENTIAL_FIELDS[provider]) {
      const value = fields[field];
      if (typeof value !== 'string' || value.length === 0) {
        throw new CredentialBundleParseError(
          `banks["${itemName}"].fields["${field}"] is missing or empty`
        );
      }
    }
  }

  return guardBundle(parsed as unknown as CredentialBundle);
}

/** A note that is not there at all (op's wording for a title it cannot find). */
const MISSING_ITEM = /isn't an item|not found|no item/i;
/** Two or more items share the title. */
const AMBIGUOUS_ITEM = /more than one item/i;

/** The vault's copies of the note, or undefined when listing fails too. */
function tryListCopies(exec: OpExec, vault: string, item: string): ListedItem[] | undefined {
  try {
    return listNoteCopies(exec, vault, item);
  } catch {
    // silent-ok: the error being worded is the first failure; this list only adds to it.
    return undefined;
  }
}

/**
 * The error for a failed boot read. A timeout leads with itself. A note that is missing or
 * ambiguous gets ONE listing of the vault (op answered, so 1Password is unlocked: no second
 * prompt), and the error names what is there: two notes with the real title and which to keep,
 * or the copy an interrupted save left and how to restore it. Nothing is ever read from a copy.
 * Any other failure (a locked or refusing 1Password) is not listed.
 */
function readFailure(
  error: unknown,
  exec: OpExec,
  vault: string,
  item: string,
  ref: string
): CredentialReadError {
  // A bounded call that ran out (DECISIONS #130): say that first, it is what to act on.
  if (error instanceof OpTimeoutError) {
    return new CredentialReadError(
      `${error.message} (The app was reading the "${item}" note in vault "${vault}".)`
    );
  }
  const text = error instanceof Error ? error.message : '';
  const detail = text === '' ? '' : ` op error: ${text}`;
  if (AMBIGUOUS_ITEM.test(text)) {
    const titled = (tryListCopies(exec, vault, item) ?? []).filter((i) => i.title === item);
    return new CredentialReadError(duplicateNotesMessage(item, vault, titled, 'read'));
  }
  const general =
    `Failed to read credentials from 1Password at ${ref}. Unlock 1Password (run 'op signin' ` +
    `or approve the biometric prompt) and make sure the "${item}" secure note exists in ` +
    `vault "${vault}" with a "credentials" field.`;
  if (MISSING_ITEM.test(text)) {
    const copies = tryListCopies(exec, vault, item);
    if (copies !== undefined) {
      const left = copies.filter((i) => i.title !== item);
      if (left.length > 0)
        return new CredentialReadError(interruptedSaveMessage(item, vault, left));
      return new CredentialReadError(
        `${general} No copy an interrupted save leaves ("${previousNoteTitle(item)}", ` +
          `"${legacyNewNoteTitle(item)}") is in vault "${vault}" either.${detail}`
      );
    }
  }
  return new CredentialReadError(`${general} ${interruptedSaveGuidance(item)}${detail}`);
}

/**
 * What to do when the note is missing because a save was interrupted (DECISIONS #130): the
 * write sets the note aside as `<item>-previous` while it creates the new one, and the write
 * before DECISIONS #130 left `<item>-new`. Either can be the only copy after two failures in a row.
 */
function interruptedSaveGuidance(item: string): string {
  return (
    `If it is missing but "${previousNoteTitle(item)}" or "${legacyNewNoteTitle(item)}" is ` +
    `there, a save was interrupted: rename that note (the newer one, if both are there) to ` +
    `"${item}" in 1Password, then retry.`
  );
}

export interface LoadCredentialBundleOptions {
  /** 1Password vault name. Default: env `YNAB_SYNC_OP_VAULT`, else `'YNAB-Automation'`. */
  vault?: string;
  /** 1Password item name. Default: env `YNAB_SYNC_OP_ITEM`, else `'YNAB-Sync-Credentials'`. */
  item?: string;
  /** Injectable `op` runner (tests supply a fake). Defaults to `op-exec.js`'s shared `defaultExec`. */
  exec?: OpExec;
}

/**
 * Load and parse the credential bundle from the 1Password secure note.
 *
 * Issues ONE `op` invocation on success:
 * `op read "op://<vault>/<item>/credentials"` (no shell — `execFileSync`
 * with an argv array, so nothing is exposed to shell interpolation). Only when
 * op answers that the note is missing or ambiguous does it list the vault once
 * more, to name what is there (`readFailure`); it never reads from a copy.
 *
 * On `op` failure, throws a {@link CredentialReadError} — a clear, actionable
 * error telling the user to unlock 1Password and confirm the note exists —
 * deliberately WITHOUT the raw stdout of a successful-but-malformed read
 * (that could be bundle content; a malformed-but-successful read throws
 * {@link CredentialBundleParseError} instead, from `parseCredentialBundle`).
 * The underlying error's `.message` IS included when `op` itself fails,
 * because in that failure path `execFileSync`'s message is built from the
 * command invocation plus `op`'s own stderr prose (e.g. `isn't an item in
 * this vault`, auth/sign-in prompts) — never a secret value, since no value
 * was successfully read. This mirrors the existing pattern in
 * `mcp-servers/israeli-banks/src/scraper-client.ts`.
 *
 * The `CredentialReadError` vs `CredentialBundleParseError` split lets a
 * caller (e.g. a web boot gate) branch positively: op-failure → prompt
 * "unlock 1Password"; parse-failure → prompt "note is malformed, re-run the
 * migration script" — rather than string-matching the message.
 */
export function loadCredentialBundle(opts: LoadCredentialBundleOptions = {}): CredentialBundle {
  const { vault, item, ref } = resolveNoteLocation(opts);
  const exec = opts.exec ?? defaultExec;

  let raw: string;
  try {
    raw = exec('op', ['read', ref]);
  } catch (error) {
    throw readFailure(error, exec, vault, item, ref);
  }

  return parseCredentialBundle(raw);
}

/**
 * Every secret value in the bundle (each bank field's value + the YNAB
 * access token), deduped — feeds the log-redactor's value list.
 *
 * Empty-string values are skipped: `parseCredentialBundle` only requires
 * non-empty values for a provider's REQUIRED fields, so an extra field
 * (preserved as-is, see `parseCredentialBundle`'s docblock) could carry an
 * empty string — adding `''` to the redactor's value list would make it
 * treat every empty string in a log line as "a secret", which is not useful
 * and not the intent.
 */
export function collectSecretValues(bundle: CredentialBundle): string[] {
  const values = new Set<string>();
  values.add(bundle.ynab.accessToken);
  for (const entry of Object.values(bundle.banks)) {
    for (const value of Object.values(entry.fields)) {
      if (value.length > 0) {
        values.add(value);
      }
    }
  }
  return Array.from(values);
}
