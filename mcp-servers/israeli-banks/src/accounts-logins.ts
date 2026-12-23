/**
 * Where this server finds the logins when they are not one item per provider in one vault
 * (DECISIONS #175): the `logins` map of the app's `config/accounts.json`, and the item the app
 * keeps its OneZero token in. The app validates the whole file against its schema; this server
 * reads `logins` alone and refuses one it cannot use, because reading the default item instead
 * could sign in with an old copy of a password.
 *
 * Only `index.ts` imports this module: it reads the environment and a file, and the app's sync
 * worker, which shares `scraper-client.ts`, does neither.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isRecord, type LoginSource } from './login-source.js';
import { CREDENTIAL_FIELDS, resolveCredentialItemName, type ProviderType } from './types.js';

type EnvLike = Record<string, string | undefined>;

const SOURCE_KEYS = ['vault', 'item', 'fields'];

const isOptionalText = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === 'string';

function isTextMap(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((text) => typeof text === 'string');
}

function isLoginSource(value: unknown): value is LoginSource {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => SOURCE_KEYS.includes(key)) &&
    isOptionalText(value.vault) &&
    isOptionalText(value.item) &&
    (value.fields === undefined || isTextMap(value.fields))
  );
}

/** Never quotes the file: JSON.parse's own message carries a snippet of it. */
function unusable(what: string): Error {
  return new Error(
    `config/accounts.json ${what}, so no login was read from 1Password. Fix it (npm run doctor ` +
      `says what is wrong), then try again.`
  );
}

const isProvider = (value: unknown): value is ProviderType =>
  typeof value === 'string' && Object.hasOwn(CREDENTIAL_FIELDS, value);

/**
 * The fields `logins` may rename, per login an account uses: the app's own rule
 * (`credential-plan.ts`), so a misspelt login or field is refused here too.
 */
function renamableFields(mappings: unknown): Map<string, string[]> {
  if (!Array.isArray(mappings)) throw unusable('has "logins" but no list of accounts');
  const byLogin = new Map<string, string[]>();
  for (const mapping of mappings as unknown[]) {
    if (!isRecord(mapping) || !isProvider(mapping.provider) || !isOptionalText(mapping.itemName)) {
      throw unusable('has an account that cannot be used');
    }
    byLogin.set(
      resolveCredentialItemName(mapping.provider, mapping.itemName),
      CREDENTIAL_FIELDS[mapping.provider].filter((field) => field !== 'otpLongTermToken')
    );
  }
  return byLogin;
}

/** The `logins` of `<projectRoot>/config/accounts.json`; empty with no file or no `logins`. */
export function readConfiguredLogins(projectRoot: string): Record<string, LoginSource> {
  let text: string;
  try {
    text = readFileSync(path.join(projectRoot, 'config', 'accounts.json'), 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return {};
    throw unusable('cannot be opened');
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw unusable('is not valid JSON');
  }
  if (!isRecord(doc)) throw unusable('is not a JSON object');
  if (doc.logins === undefined) return {};
  if (!isRecord(doc.logins)) throw unusable('has a "logins" that is not an object');
  const renamable = renamableFields(doc.mappings);
  const logins: Record<string, LoginSource> = {};
  for (const [itemName, source] of Object.entries(doc.logins)) {
    if (!isLoginSource(source)) throw unusable('has a "logins" entry that cannot be used');
    const known = renamable.get(itemName);
    if (known === undefined) throw unusable('has a "logins" entry that no account uses');
    if (!Object.keys(source.fields ?? {}).every((field) => known.includes(field))) {
      throw unusable('has a "logins" entry with a field its bank does not have');
    }
    logins[itemName] = source;
  }
  return logins;
}

/**
 * The app's token item (DECISIONS #162), by the same two variables and defaults as
 * `src/credentials/op-location.ts`, which this workspace cannot import (`docs-defaults.test.ts`
 * holds the two equal).
 */
export function savedTokensRef(env: EnvLike): string {
  const vault = env.YNAB_SYNC_OP_VAULT ?? 'YNAB-Automation';
  const item = env.YNAB_SYNC_OP_ITEM ?? 'YNAB-Sync-Credentials';
  return `op://${vault}/${item}-tokens/tokens`;
}
