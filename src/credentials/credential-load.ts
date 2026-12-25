/**
 * Loads every credential the app uses, once at start (DECISIONS #175): `config/accounts.json`
 * says which logins there are and where, `credential-plan.ts` turns that into references, and one
 * `op inject` (`op-inject.ts`) reads them all, with one approval.
 *
 * Every failure is worded here, by name: the login, the field, the fix. The error op's runner
 * throws carries op's output, so it is never attached as a `cause`; its message (the command and
 * op's own words) is names only.
 */

import type { ProviderType } from '../../mcp-servers/israeli-banks/src/types.js';
import { isConfigFileError, readConfigFile } from '../sync/config-files.js';
import {
  planCredentialSources,
  type AccountsCredentialConfig,
  type CredentialPlan,
  type PlannedLogin,
} from './credential-plan.js';
import { guardBundle } from './credential-store.js';
import { OpTimeoutError, defaultExec, type OpExec } from './op-exec.js';
import { injectRefs } from './op-inject.js';
import { resolveAppLocation, type AppLocationOptions } from './op-location.js';
import { parseTokenItem, type TokenItemContent } from './op-token-item.js';
import {
  CredentialConfigError,
  CredentialReadError,
  type BankCredentialEntry,
  type CredentialBundle,
} from './types.js';

export interface LoadedCredentials {
  bundle: CredentialBundle;
  /** The token item's content; null when it was not asked for or there is no item yet. */
  tokens: TokenItemContent | null;
  /** The logins the bundle was read for, with the references each was read from. */
  logins: PlannedLogin[];
}

export interface PlanOptions extends AppLocationOptions {
  /** Read the app's token item even with no OneZero account (DECISIONS #1082). */
  readSavedTokens?: boolean;
}

export interface LoadOptions extends PlanOptions {
  /** Injectable `op` runner (tests supply a fake). Defaults to the bounded `defaultExec`. */
  exec?: OpExec;
  now?: () => Date;
}

/** One planned field: its reference, and the words an error names it with. */
interface PlannedField {
  ref: string;
  /** `the login "Isracard-Sam"`, `the YNAB token` or `the OneZero token item`. */
  owner: string;
  login?: PlannedLogin;
  /** This project's name for the field; absent for the two items that hold one value. */
  field?: string;
}

function plannedFields(plan: CredentialPlan): PlannedField[] {
  return [
    { ref: plan.ynabTokenRef, owner: 'the YNAB token' },
    ...plan.logins.flatMap((login) =>
      Object.entries(login.refs).map(([field, ref]) => ({
        ref,
        owner: `the login "${login.itemName}"`,
        login,
        field,
      }))
    ),
    ...(plan.tokenItemRef === null
      ? []
      : [{ ref: plan.tokenItemRef, owner: 'the OneZero token item' }]),
  ];
}

/** The three parts of a reference this project built (no part can hold a slash). */
function refParts(ref: string): { vault: string; item: string; field: string } {
  const [vault = '', item = '', field = ''] = ref.slice('op://'.length).split('/');
  return { vault, item, field };
}

const MISSING_FIELD = /item '([^/']+)\/([^/']+)' does not have a field '([^']+)'/;
const MISSING_ITEM = /could not (?:find|resolve) item/i;
const AMBIGUOUS_ITEM = /(?:more than one|multiple) items?/i;
/** The first wording is op 2.44.0's own; the second is how it words the other missing things. */
const MISSING_VAULT = /isn't a vault|could not (?:find|resolve|get) vault/i;
const REFUSED_NAME = /invalid character|invalid secret reference/i;

/** Of the fields whose vault or item appears in op's text, those with the longest such name. */
function longestNamed(
  text: string,
  fields: readonly PlannedField[],
  part: 'vault' | 'item'
): PlannedField[] {
  const named = fields.filter(({ ref }) => text.includes(refParts(ref)[part]));
  const longest = Math.max(0, ...named.map(({ ref }) => refParts(ref)[part].length));
  return named.filter(({ ref }) => refParts(ref)[part].length === longest);
}

/**
 * The planned fields op's text is about. A missing field is named exactly. A missing item is
 * named by the title or ID its reference gave, inside a longer sentence, so of the planned items
 * that appear in it the longest wins: "Isracard" is part of "Isracard-Sam" and not the one missing.
 */
function fieldsNamedIn(text: string, fields: readonly PlannedField[]): PlannedField[] {
  const missing = MISSING_FIELD.exec(text);
  if (missing) {
    const [, vault, item, field] = missing;
    return fields.filter(({ ref }) => ref === `op://${vault}/${item}/${field}`);
  }
  if (!MISSING_ITEM.test(text) && !AMBIGUOUS_ITEM.test(text)) return [];
  return longestNamed(text, fields, 'item');
}

const owners = (fields: readonly PlannedField[]): string =>
  [...new Set(fields.map(({ owner }) => owner))].join(' or ');

const HOW_TO_POINT =
  'Check where it is in config/accounts.json ("logins"), or where YNAB_SYNC_OP_VAULT and ' +
  'YNAB_TOKEN_REF point';

/** The error for a failed read, from op's own words. */
function readFailure(error: unknown, fields: readonly PlannedField[]): CredentialReadError {
  if (error instanceof OpTimeoutError) return new CredentialReadError(error.message);
  const text = error instanceof Error ? error.message : '';
  const detail = text === '' ? '' : ` op error: ${text}`;
  if (MISSING_VAULT.test(text)) {
    const inVault = longestNamed(text, fields, 'vault');
    const [one] = inVault;
    if (one !== undefined) {
      return new CredentialReadError(
        `1Password has no vault "${refParts(one.ref).vault}", where ${owners(inVault)} should be. ` +
          `${HOW_TO_POINT}.${detail}`
      );
    }
  }
  const named = fieldsNamedIn(text, fields);
  const [first] = named;

  if (first !== undefined && MISSING_FIELD.test(text)) {
    const { field } = refParts(first.ref);
    const what =
      first.field === undefined
        ? `${first.owner} has no field "${field}"`
        : `${first.owner} needs its "${first.field}", and its item has no field "${field}"`;
    return new CredentialReadError(
      `In 1Password, ${what}. Correct the field's name under "fields" in config/accounts.json ` +
        `("logins"), or in the item.${detail}`
    );
  }
  if (first !== undefined && AMBIGUOUS_ITEM.test(text)) {
    return new CredentialReadError(
      `1Password has more than one item for ${owners(named)}. Use the item's ID instead of its ` +
        `name in "logins", or delete the extra copy.${detail}`
    );
  }
  if (first !== undefined) {
    return new CredentialReadError(
      `1Password found no item for ${owners(named)}. ${HOW_TO_POINT}; if you moved it to ` +
        `another vault, its ID changed.${detail}`
    );
  }
  if (REFUSED_NAME.test(text)) {
    return new CredentialReadError(
      `1Password does not take one of the vault or item names in a reference. Use its ID ` +
        `instead. ${HOW_TO_POINT}.${detail}`
    );
  }
  return new CredentialReadError(
    `Failed to read the logins from 1Password. Unlock 1Password (run 'op signin' or approve the ` +
      `biometric prompt), then retry.${detail}`
  );
}

/** Each reference's value. */
function readFields(fields: readonly PlannedField[], exec: OpExec): Map<string, string> {
  const values = injectRefs(
    fields.map(({ ref }) => ref),
    exec
  );
  return new Map(fields.map(({ ref }, i) => [ref, values[i] ?? '']));
}

/** Read what the plan names, and assemble the bundle. */
export function readPlannedCredentials(
  plan: CredentialPlan,
  opts: LoadOptions = {}
): LoadedCredentials {
  const exec = opts.exec ?? defaultExec;
  const fields = plannedFields(plan);
  let tokenItemRef = plan.tokenItemRef;

  let values: Map<string, string>;
  try {
    values = readFields(fields, exec);
  } catch (error) {
    const text = error instanceof Error ? error.message : '';
    const isMissing =
      MISSING_FIELD.test(text) || (MISSING_ITEM.test(text) && !AMBIGUOUS_ITEM.test(text));
    const named = isMissing ? fieldsNamedIn(text, fields) : [];
    // No token saved yet (DECISIONS #162): read the rest, and OneZero asks for one sign-in. Only
    // when op names that item alone; it already answered, so this is not a second prompt.
    if (tokenItemRef === null || named.length !== 1 || named[0]?.ref !== tokenItemRef) {
      throw readFailure(error, fields);
    }
    // silent-ok: no token was ever saved: the dashboard then asks for OneZero's one sign-in.
    tokenItemRef = null;
    const rest = fields.filter(({ ref }) => ref !== plan.tokenItemRef);
    try {
      values = readFields(rest, exec);
    } catch (second) {
      throw readFailure(second, rest);
    }
  }

  const valueOf = ({ ref, owner, field }: PlannedField): string => {
    const value = (values.get(ref) ?? '').trim();
    if (value === '') {
      const what = field === undefined ? owner : `${owner}: its "${field}"`;
      throw new CredentialReadError(
        `In 1Password, ${what} is empty. Fill the "${refParts(ref).field}" field of its item, then ` +
          `retry.`
      );
    }
    return value;
  };

  let accessToken = '';
  const banks: Record<string, BankCredentialEntry> = {};
  for (const planned of fields) {
    const { ref, login, field } = planned;
    if (ref === plan.ynabTokenRef && login === undefined) accessToken = valueOf(planned);
    if (login === undefined || field === undefined) continue;
    const entry = (banks[login.itemName] ??= { provider: login.provider, fields: {} });
    entry.fields[field] = valueOf(planned);
  }

  const tokens =
    tokenItemRef === null
      ? null
      : parseTokenItem(values.get(tokenItemRef) ?? '', refParts(tokenItemRef).item);
  for (const [itemName, saved] of Object.entries(tokens?.oneZero ?? {})) {
    const entry = banks[itemName];
    if (entry?.provider === 'oneZero') Object.assign(entry.fields, saved);
  }

  const bundle = guardBundle({
    schemaVersion: 1,
    updatedAt: (opts.now?.() ?? new Date()).toISOString(),
    ynab: { accessToken },
    banks,
  });
  return { bundle, tokens, logins: plan.logins };
}

/**
 * What `<configDir>/accounts.json` calls for, before any `op` call. No file means no accounts yet
 * (DECISIONS #92): the YNAB token alone. A file the shared validator refuses, or a mistake in its
 * `logins`, is a {@link CredentialConfigError}.
 */
export async function planConfiguredCredentials(
  configDir: string,
  opts: PlanOptions = {}
): Promise<CredentialPlan> {
  let config: AccountsCredentialConfig = { mappings: [] };
  try {
    const read = await readConfigFile(configDir, 'accounts');
    // The schema has accepted it, so it has this shape.
    if (read.status === 'ok') config = read.doc as AccountsCredentialConfig;
  } catch (error) {
    if (isConfigFileError(error)) throw new CredentialConfigError(error.message);
    throw error;
  }
  const { vault, item } = resolveAppLocation(opts);
  const custom = process.env.YNAB_TOKEN_REF;
  return planCredentialSources(config, {
    vault,
    item,
    ynabTokenRef: custom === '' ? undefined : custom,
    readSavedTokens: opts.readSavedTokens,
  });
}

/** Plan, then read it all with one `op inject`. A mistake in the plan runs no `op`. */
export async function loadConfiguredCredentials(
  configDir: string,
  opts: LoadOptions = {}
): Promise<LoadedCredentials> {
  return readPlannedCredentials(await planConfiguredCredentials(configDir, opts), opts);
}

/**
 * One loaded login, for the fallback scripts: the one named, else the first account of this
 * provider. Throws with the logins there are, by name.
 */
export function pickLogin(
  bundle: CredentialBundle,
  provider: ProviderType,
  itemName?: string
): { itemName: string; fields: Record<string, string> } {
  const logins = Object.entries(bundle.banks).filter(([, entry]) => entry.provider === provider);
  const found = itemName === undefined ? logins[0] : logins.find(([name]) => name === itemName);
  if (found === undefined) {
    const known = logins.map(([name]) => `"${name}"`).join(', ');
    throw new CredentialConfigError(
      `config/accounts.json has no ${provider} account` +
        (itemName === undefined ? '' : ` with the login "${itemName}"`) +
        (known === '' ? '' : ` (it has ${known})`)
    );
  }
  return { itemName: found[0], fields: found[1].fields };
}
