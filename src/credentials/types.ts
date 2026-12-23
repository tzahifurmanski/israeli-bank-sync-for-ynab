/**
 * Credential bundle & 1Password-note types.
 *
 * A `CredentialBundle` is the JSON shape stored in the single 1Password
 * secure note (item `YNAB-Sync-Credentials`, vault `YNAB-Automation`, custom
 * CONCEALED field `credentials`) that the app loads once at startup and
 * injects into clients. See `credential-store.ts` (read/parse),
 * `op-note.ts` (write), and `migrate-core.ts` (assembly for the one-time
 * migration script).
 */

import type { ProviderType } from '../../mcp-servers/israeli-banks/src/types.js';

/**
 * One bank/credit-card credential item, keyed in `CredentialBundle.banks` by
 * its exact 1Password item-name string — the same string used by
 * `config/accounts.json` (`itemName`) and `resolveCredentialItemName`.
 */
export interface BankCredentialEntry {
  provider: ProviderType;
  fields: Record<string, string>;
}

/** The full credential bundle stored in the 1Password secure note. */
export interface CredentialBundle {
  schemaVersion: 1;
  updatedAt: string;
  ynab: { accessToken: string };
  banks: Record<string, BankCredentialEntry>;
}

/** Thrown when code tries to use credentials before the bundle has been loaded. */
export class CredentialsNotLoadedError extends Error {
  constructor() {
    super('credentials not loaded — unlock 1Password and retry');
    this.name = 'CredentialsNotLoadedError';
  }
}

/**
 * Thrown when the credential bundle JSON fails validation.
 *
 * The message MUST NEVER include bundle content — only structural facts
 * (schema keys, item names, field names). These errors can surface in logs,
 * CLI output, or the web UI, so leaking a value here would defeat the whole
 * point of the credential store.
 */
export class CredentialBundleParseError extends Error {
  constructor(detail: string) {
    super(`Invalid credential bundle: ${detail}`);
    this.name = 'CredentialBundleParseError';
  }
}

/**
 * Thrown when reading the credentials note from 1Password itself fails
 * (locked vault, missing note, auth/biometric prompt dismissed, network) —
 * as opposed to {@link CredentialBundleParseError}, which means the note WAS
 * read successfully but its content is malformed.
 *
 * The distinction lets a boot gate branch positively instead of pattern-
 * matching error text: `CredentialReadError` → prompt the user to unlock
 * 1Password / verify the note exists in the expected vault;
 * `CredentialBundleParseError` → the note exists but needs to be
 * regenerated/fixed (e.g. via the migration script).
 */
export class CredentialReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialReadError';
  }
}

/**
 * Thrown when `config/accounts.json` cannot say where the logins are (DECISIONS #174): the file is
 * unusable, or its `logins` map names a login, a key or a field that does not exist. Nothing was
 * asked of 1Password. The message names the file, the login and the fix, never a credential.
 */
export class CredentialConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialConfigError';
  }
}
