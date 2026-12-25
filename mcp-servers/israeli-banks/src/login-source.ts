/**
 * Where one login is in 1Password (DECISIONS #175), and the one rule that turns it into an
 * `op://` reference. `config/accounts.json`'s optional `logins` map holds a `LoginSource` per
 * login, keyed by the account's `itemName`; the app and this server both read it.
 *
 * Every part is optional: with none, the login is the item named `itemName`, in the caller's
 * default vault, with the field names of `CREDENTIAL_FIELDS`.
 */
import { assertSafeOpField, assertSafeOpName } from './op-name.js';

export interface LoginSource {
  /** The vault's name or ID. Default: the caller's vault. */
  vault?: string | undefined;
  /** The item's name or ID. Default: the login's own name. */
  item?: string | undefined;
  /** This project's field name to the item's field name or ID, for the ones that differ. */
  fields?: Readonly<Record<string, string>> | undefined;
}

/**
 * `op://<vault>/<item>/<field>` for one field of one login. Validates all three parts and throws
 * without echoing a bad value.
 */
export function loginFieldRef(
  itemName: string,
  field: string,
  source: LoginSource | undefined,
  defaultVault: string
): string {
  const vault = source?.vault ?? defaultVault;
  const item = source?.item ?? itemName;
  const itemField = source?.fields?.[field] ?? field;
  assertSafeOpName('vault', vault);
  assertSafeOpName('item', item);
  assertSafeOpField(itemField);
  return `op://${vault}/${item}/${itemField}`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One login's saved OneZero token in the item's JSON; undefined when it holds none. */
export function savedOneZeroToken(raw: string, itemName: string): string | undefined {
  let content: unknown;
  try {
    content = JSON.parse(raw);
  } catch {
    // silent-ok: the caller says that no token is saved, and how to save one.
    return undefined;
  }
  const logins = isRecord(content) ? content.oneZero : undefined;
  const entry = isRecord(logins) ? logins[itemName] : undefined;
  const token = isRecord(entry) ? entry.otpLongTermToken : undefined;
  return typeof token === 'string' && token !== '' ? token : undefined;
}
