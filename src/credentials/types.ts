/**
 * The credential bundle and the errors of loading it.
 *
 * A `CredentialBundle` is what the app holds in memory after reading each login from its own
 * 1Password item at start (`credential-load.ts`, DECISIONS #175), and what it injects into its
 * clients. It is never written anywhere by the app.
 */

import type { ProviderType } from '../../mcp-servers/israeli-banks/src/types.js';

/**
 * One bank/credit-card credential item, keyed in `CredentialBundle.banks` by
 * the login's name — the same string used by `config/accounts.json`
 * (`itemName`) and `resolveCredentialItemName`. Its item can have another title (`logins`).
 */
export interface BankCredentialEntry {
  provider: ProviderType;
  fields: Record<string, string>;
}

/** Every credential the app uses. */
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
 * Thrown when the token item's JSON fails validation (`op-token-item.ts`).
 *
 * The message MUST NEVER include the item's content, only structural facts (schema keys, login
 * and field names): it can surface in logs, CLI output or the web UI.
 */
export class CredentialBundleParseError extends Error {
  constructor(detail: string) {
    super(`Invalid credential bundle: ${detail}`);
    this.name = 'CredentialBundleParseError';
  }
}

/**
 * Thrown when reading from 1Password itself fails (locked, an item or field that is not there, a
 * prompt nobody approved) — as opposed to {@link CredentialBundleParseError}, which means what
 * was read is malformed. The start screen branches on the class, never on the text.
 */
export class CredentialReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialReadError';
  }
}

/**
 * Thrown when `config/accounts.json` cannot say where the logins are (DECISIONS #175): the file is
 * unusable, or its `logins` map names a login, a key or a field that does not exist. Nothing was
 * asked of 1Password. The message names the file, the login and the fix, never a credential.
 */
export class CredentialConfigError extends Error {
  constructor(
    message: string,
    /**
     * The same refusal naming places by position, with nothing quoted from the file, for an
     * answer that must hold no value (DECISIONS #122).
     */
    readonly safeMessage?: string
  ) {
    super(message);
    this.name = 'CredentialConfigError';
  }
}
