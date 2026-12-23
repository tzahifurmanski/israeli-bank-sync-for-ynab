/**
 * Where one login is in 1Password (DECISIONS #174), and the one rule that turns it into an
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
