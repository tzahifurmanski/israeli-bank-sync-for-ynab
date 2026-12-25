/**
 * Which 1Password fields the app reads at start (DECISIONS #175). Pure: `config/accounts.json`'s
 * mappings and `logins` in, `op://` references out. No `op`, no file, no environment.
 *
 * A mistake in `logins` is refused here rather than passed over: the default it would fall back
 * to can be an old copy of the login, and reading that would look like success.
 */

import {
  CREDENTIAL_FIELDS,
  resolveCredentialItemName,
  type ProviderType,
} from '../../mcp-servers/israeli-banks/src/types.js';
import {
  loginFieldRef,
  type LoginSource,
} from '../../mcp-servers/israeli-banks/src/login-source.js';
import { opFieldRef, parseOpRef } from './op-location.js';
import { assertSafeOpName } from '../../mcp-servers/israeli-banks/src/op-name.js';
import { TOKEN_ITEM_FIELD, tokenItemTitle } from './op-token-item.js';
import { CredentialConfigError } from './types.js';

/** The part of `config/accounts.json` that says which logins there are and where. */
export interface AccountsCredentialConfig {
  mappings: ReadonlyArray<{ provider: string; itemName?: string | undefined }>;
  logins?: Readonly<Record<string, LoginSource>> | undefined;
}

/** One login: its name (the key of the bundle) and one reference per field of its provider. */
export interface PlannedLogin {
  itemName: string;
  provider: ProviderType;
  refs: Record<string, string>;
}

export interface CredentialPlan {
  logins: PlannedLogin[];
  ynabTokenRef: string;
  /** The app's own token item (DECISIONS #162); null when nothing needs it read. */
  tokenItemRef: string | null;
}

/** The app's vault, the token item's prefix, and `YNAB_TOKEN_REF` when it is set. */
export interface CredentialPlanLocation {
  vault: string;
  item: string;
  ynabTokenRef?: string | undefined;
  /** Read the token item even with no OneZero account, which otherwise needs none. */
  readSavedTokens?: boolean | undefined;
}

/** The YNAB token's item and field when `YNAB_TOKEN_REF` does not say otherwise. */
const YNAB_TOKEN_ITEM = 'ynab_api_token';
const YNAB_TOKEN_FIELD = 'password';

const SOURCE_KEYS = ['vault', 'item', 'fields'];

/** The field the app obtains and keeps itself, so no login item is ever asked for it. */
const APP_KEPT_FIELD = 'otpLongTermToken';

function isProviderType(value: string): value is ProviderType {
  return value in CREDENTIAL_FIELDS;
}

/** `detail` names the login; `safe` says the same by position (`/logins (entry 2)`). */
function fail(detail: string, safe: string): CredentialConfigError {
  return new CredentialConfigError(
    `config/accounts.json: ${detail}`,
    `config/accounts.json: ${safe}`
  );
}

/** Build a reference, naming what it is for when a name in it is not one op takes. */
function refFor<T>(what: string, safe: string, build: () => T): T {
  try {
    return build();
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    throw new CredentialConfigError(
      `${what}: ${text} For any other name, use the 1Password ID.`,
      `${safe}: not a name 1Password takes in a reference. For any other name, use the ` +
        `1Password ID.`
    );
  }
}

/** The configured logins, each once, in the order the accounts first name them. */
function configuredLogins(config: AccountsCredentialConfig): Map<string, ProviderType> {
  const logins = new Map<string, ProviderType>();
  const firstAt = new Map<string, number>();
  for (const [index, { provider, itemName: custom }] of config.mappings.entries()) {
    if (!isProviderType(provider)) {
      throw fail(`unknown provider "${provider}"`, `/mappings/${index}/provider: unknown provider`);
    }
    const itemName = resolveCredentialItemName(provider, custom);
    const other = logins.get(itemName);
    if (other !== undefined && other !== provider) {
      throw fail(
        `the login "${itemName}" is used by two providers, ${other} and ${provider}. Give each ` +
          `its own "itemName".`,
        `/mappings/${firstAt.get(itemName)}/itemName and /mappings/${index}/itemName: one login ` +
          `name is used by two providers. Give each its own "itemName".`
      );
    }
    if (other === undefined) firstAt.set(itemName, index);
    logins.set(itemName, provider);
  }
  return logins;
}

/** The fields read from a login's own item. */
function itemFields(provider: ProviderType): string[] {
  return CREDENTIAL_FIELDS[provider].filter((field) => field !== APP_KEPT_FIELD);
}

function checkSource(
  itemName: string,
  provider: ProviderType,
  source: LoginSource,
  safeAt: string
): void {
  const at = `"logins" entry "${itemName}"`;
  const unknownKey = Object.keys(source).find((key) => !SOURCE_KEYS.includes(key));
  if (unknownKey !== undefined) {
    throw fail(
      `${at} has an unknown key "${unknownKey}" (it takes ${SOURCE_KEYS.join(', ')})`,
      `${safeAt}: has an unknown key (it takes ${SOURCE_KEYS.join(', ')})`
    );
  }
  const allowed = itemFields(provider);
  for (const field of Object.keys(source.fields ?? {})) {
    if (field === APP_KEPT_FIELD) {
      throw fail(
        `${at} names "${field}": remove it, the app keeps that token itself`,
        `${safeAt}/fields: names "${APP_KEPT_FIELD}": remove it, the app keeps that token itself`
      );
    }
    if (!allowed.includes(field)) {
      throw fail(
        `${at} names a field "${field}" that ${provider} does not have (it has ${allowed.join(', ')})`,
        `${safeAt}/fields: names a field that its account's provider does not have. Remove it ` +
          `or correct its name.`
      );
    }
  }
}

export function planCredentialSources(
  config: AccountsCredentialConfig,
  loc: CredentialPlanLocation
): CredentialPlan {
  // First, so a bad app vault is not blamed on the logins that default to it.
  refFor('YNAB_SYNC_OP_VAULT', 'YNAB_SYNC_OP_VAULT', () => assertSafeOpName('vault', loc.vault));
  const configured = configuredLogins(config);
  const sources = config.logins ?? {};

  for (const [index, [itemName, source]] of Object.entries(sources).entries()) {
    const safeAt = `/logins (entry ${index + 1})`;
    const provider = configured.get(itemName);
    if (provider === undefined) {
      const known = [...configured.keys()].map((name) => `"${name}"`).join(', ');
      throw fail(
        `the "logins" entry "${itemName}" matches no account. Its name must be an account's ` +
          `"itemName"${known === '' ? '' : ` (the accounts use ${known})`}`,
        `${safeAt}: matches no account. Its name must be an account's "itemName": correct ` +
          `it, or remove the entry before its last account.`
      );
    }
    checkSource(itemName, provider, source, safeAt);
  }

  const logins = [...configured].map(([itemName, provider]): PlannedLogin => {
    const refs: Record<string, string> = {};
    for (const field of itemFields(provider)) {
      const entry = Object.keys(sources).indexOf(itemName);
      const safeAt =
        entry === -1
          ? `/mappings/${config.mappings.findIndex(
              (m) =>
                isProviderType(m.provider) &&
                resolveCredentialItemName(m.provider, m.itemName) === itemName
            )}/itemName`
          : `/logins (entry ${entry + 1})`;
      refs[field] = refFor(
        `config/accounts.json: the login "${itemName}"`,
        `config/accounts.json: ${safeAt}`,
        () => loginFieldRef(itemName, field, sources[itemName], loc.vault)
      );
    }
    return { itemName, provider, refs };
  });

  const custom = loc.ynabTokenRef;
  return {
    logins,
    ynabTokenRef: refFor('YNAB_TOKEN_REF', 'YNAB_TOKEN_REF', () =>
      opFieldRef(
        custom === undefined
          ? { vault: loc.vault, item: YNAB_TOKEN_ITEM, field: YNAB_TOKEN_FIELD }
          : parseOpRef(custom)
      )
    ),
    tokenItemRef:
      loc.readSavedTokens === true || logins.some((login) => login.provider === 'oneZero')
        ? refFor(
            'The OneZero token item (YNAB_SYNC_OP_VAULT and YNAB_SYNC_OP_ITEM)',
            'The OneZero token item (YNAB_SYNC_OP_VAULT and YNAB_SYNC_OP_ITEM)',
            () =>
              opFieldRef({
                vault: loc.vault,
                item: tokenItemTitle(loc.item),
                field: TOKEN_ITEM_FIELD,
              })
          )
        : null,
  };
}
