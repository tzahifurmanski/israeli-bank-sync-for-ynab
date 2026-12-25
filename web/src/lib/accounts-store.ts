/**
 * Locked, schema- and credential-plan-validated writer for `config/accounts.json`.
 *
 * `POST /api/accounts` is the app's only writer of `config/accounts.json` (DECISIONS #1082).
 * Writes serialize behind `sharedWriteLock('accounts-config')`, refuse while a sync or check job
 * is running, validate the resulting document against `config/accounts.schema.json` via
 * `@sync/config-files` and `planCredentialSources` via `@credentials/credential-plan`, and persist
 * through `writeJsonAtomic` (mode 0600, atomic rename).
 *
 * For `edit`, omitted known fields on the mapping are removed, while unknown keys on the
 * existing mapping (allowed as warnings by the loader) are preserved in their original order.
 */
import path from 'node:path';
import type { PlannedLogin } from '@credentials/credential-plan';
import { CredentialConfigError } from '@credentials/types';
import {
  checkConfigDocument,
  ConfigFileError,
  isConfigFileError,
  readConfigFile,
  summarizeIssues,
} from '@sync/config-files';
import { writeJsonAtomic } from '@sync/write-json-atomic';
import { getConfigDir } from './accounts-config';
import { ApiError } from './api-errors';
import {
  getLoadedLogins,
  getSavedOneZeroLogins,
  readSavedTokensOnNextLoad,
  type LoadedLogin,
} from './credentials';
import { plannedLogins, sameLogin } from './login-source';
import { isPlainObject } from './sanitize-row-update';
import { runningJobKind } from './sync-jobs';
import { ACCOUNTS_CONFIG_LOCK, sharedWriteLock } from './write-lock';

export interface AccountMappingInput {
  ynabAccountId: string;
  ynabAccountName: string;
  /** Held to `SYNC_PROVIDERS` by the schema's enum, which words the refusal. */
  provider: string;
  itemName?: string;
  providerAccountNumber?: string;
  owner?: string;
  kind?: string;
}

export interface LoginSourceInput {
  vault?: string;
  item?: string;
  fields?: Record<string, string>;
}

export type AccountsMutation =
  | { action: 'add'; mapping: AccountMappingInput }
  | { action: 'edit'; ynabAccountId: string; mapping: AccountMappingInput }
  | { action: 'remove'; ynabAccountId: string }
  | { action: 'setLogin'; itemName: string; login: LoginSourceInput }
  | { action: 'removeLogin'; itemName: string };

export interface AccountsMutationResult {
  ok: true;
  reloadNeeded: boolean;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAPPING_KEYS = new Set([
  'ynabAccountId',
  'ynabAccountName',
  'provider',
  'itemName',
  'providerAccountNumber',
  'owner',
  'kind',
]);
const LOGIN_KEYS = new Set(['vault', 'item', 'fields']);

const withAccountsLock = sharedWriteLock(ACCOUNTS_CONFIG_LOCK);

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  where: string
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new ApiError(400, `Unknown field in ${where}`);
    }
  }
}

function assertSafeKey(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || FORBIDDEN_KEYS.has(value)) {
    throw new ApiError(400, `${field} (non-empty string) is required`);
  }
  return value;
}

/**
 * A login's name is a key of plain objects (`logins`, the credential bundle), so a name every
 * object inherits (`constructor`, `toString`) would break the next credential load.
 */
function assertLoginName(value: unknown, field: string): string {
  const name = assertSafeKey(value, field);
  if (name in Object.prototype) {
    throw new ApiError(400, `${field} is a reserved name; choose another`);
  }
  return name;
}

function parseMapping(raw: unknown, fallbackAccountId?: string): AccountMappingInput {
  if (!isPlainObject(raw)) {
    throw new ApiError(400, 'mapping (object) is required');
  }
  assertAllowedKeys(raw, MAPPING_KEYS, 'mapping');

  const ynabAccountId = raw.ynabAccountId ?? fallbackAccountId;
  if (typeof ynabAccountId !== 'string') {
    throw new ApiError(400, 'mapping.ynabAccountId (string) is required');
  }
  if (typeof raw.ynabAccountName !== 'string') {
    throw new ApiError(400, 'mapping.ynabAccountName (string) is required');
  }
  if (typeof raw.provider !== 'string') {
    throw new ApiError(400, 'mapping.provider (string) is required');
  }

  const out: AccountMappingInput = {
    ynabAccountId,
    ynabAccountName: raw.ynabAccountName,
    provider: raw.provider,
  };
  if (raw.itemName !== undefined) {
    out.itemName = assertLoginName(raw.itemName, 'mapping.itemName');
  }
  if (raw.providerAccountNumber !== undefined) {
    if (typeof raw.providerAccountNumber !== 'string') {
      throw new ApiError(400, 'mapping.providerAccountNumber must be a string');
    }
    out.providerAccountNumber = raw.providerAccountNumber;
  }
  if (raw.owner !== undefined) {
    if (typeof raw.owner !== 'string') {
      throw new ApiError(400, 'mapping.owner must be a string');
    }
    out.owner = raw.owner;
  }
  if (raw.kind !== undefined) {
    if (typeof raw.kind !== 'string') {
      throw new ApiError(400, 'mapping.kind must be a string');
    }
    out.kind = raw.kind;
  }
  return out;
}

function parseLogin(raw: unknown): LoginSourceInput {
  if (!isPlainObject(raw)) {
    throw new ApiError(400, 'login (object) is required');
  }
  assertAllowedKeys(raw, LOGIN_KEYS, 'login');

  const out: LoginSourceInput = {};
  if (raw.vault !== undefined) {
    if (typeof raw.vault !== 'string') {
      throw new ApiError(400, 'login.vault must be a string');
    }
    out.vault = raw.vault;
  }
  if (raw.item !== undefined) {
    if (typeof raw.item !== 'string') {
      throw new ApiError(400, 'login.item must be a string');
    }
    out.item = raw.item;
  }
  if (raw.fields !== undefined) {
    if (!isPlainObject(raw.fields)) {
      throw new ApiError(400, 'login.fields must be an object');
    }
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.fields)) {
      if (FORBIDDEN_KEYS.has(k) || typeof v !== 'string') {
        throw new ApiError(400, 'login.fields must map field names to strings');
      }
      fields[k] = v;
    }
    out.fields = fields;
  }
  return out;
}

/** Parse and validate a `POST /api/accounts` request body without casting. */
export function parseAccountsMutation(body: Record<string, unknown>): AccountsMutation {
  switch (body.action) {
    case 'add':
      assertAllowedKeys(body, new Set(['action', 'mapping']), 'body');
      return { action: 'add', mapping: parseMapping(body.mapping) };
    case 'edit': {
      assertAllowedKeys(body, new Set(['action', 'ynabAccountId', 'mapping']), 'body');
      if (body.ynabAccountId !== undefined && typeof body.ynabAccountId !== 'string') {
        throw new ApiError(400, 'ynabAccountId must be a string');
      }
      const mapping = parseMapping(body.mapping, body.ynabAccountId);
      const targetId = body.ynabAccountId ?? mapping.ynabAccountId;
      return { action: 'edit', ynabAccountId: targetId, mapping };
    }
    case 'remove':
      assertAllowedKeys(body, new Set(['action', 'ynabAccountId']), 'body');
      return {
        action: 'remove',
        ynabAccountId: assertSafeKey(body.ynabAccountId, 'ynabAccountId'),
      };
    case 'setLogin':
      assertAllowedKeys(body, new Set(['action', 'itemName', 'login']), 'body');
      return {
        action: 'setLogin',
        itemName: assertLoginName(body.itemName, 'itemName'),
        login: parseLogin(body.login),
      };
    case 'removeLogin':
      assertAllowedKeys(body, new Set(['action', 'itemName']), 'body');
      return {
        action: 'removeLogin',
        itemName: assertLoginName(body.itemName, 'itemName'),
      };
    default:
      throw new ApiError(400, 'action must be one of: add, edit, remove, setLogin, removeLogin');
  }
}

function matchingMappingIndices(
  mappings: ReadonlyArray<Record<string, unknown>>,
  ynabAccountId: string
): number[] {
  const indices: number[] = [];
  mappings.forEach((m, i) => {
    if (m.ynabAccountId === ynabAccountId) indices.push(i);
  });
  return indices;
}

function mergeEditedMapping(
  existing: Record<string, unknown>,
  next: AccountMappingInput
): Record<string, unknown> {
  const nextEntries: Array<[string, unknown]> = [
    ['ynabAccountId', next.ynabAccountId],
    ['ynabAccountName', next.ynabAccountName],
    ['provider', next.provider],
  ];
  if (next.itemName !== undefined) nextEntries.push(['itemName', next.itemName]);
  if (next.providerAccountNumber !== undefined) {
    nextEntries.push(['providerAccountNumber', next.providerAccountNumber]);
  }
  if (next.owner !== undefined) nextEntries.push(['owner', next.owner]);
  if (next.kind !== undefined) nextEntries.push(['kind', next.kind]);
  const nextMap = new Map<string, unknown>(nextEntries);

  // Built from entries, never by assignment: assigning an own "__proto__" key of the file would
  // set the prototype and drop the key.
  const kept = Object.entries(existing)
    .filter(([key]) => !MAPPING_KEYS.has(key) || nextMap.has(key))
    .map(([key, value]): [string, unknown] => [key, nextMap.has(key) ? nextMap.get(key) : value]);
  const added = nextEntries.filter(([key]) => !Object.hasOwn(existing, key));
  return Object.fromEntries([...kept, ...added]);
}

function applyMutation(
  doc: Record<string, unknown>,
  mutation: AccountsMutation
): Record<string, unknown> {
  const existingMappings = Array.isArray(doc.mappings)
    ? (doc.mappings as Array<Record<string, unknown>>)
    : [];

  if (mutation.action === 'add') {
    if (matchingMappingIndices(existingMappings, mutation.mapping.ynabAccountId).length > 0) {
      throw new ApiError(409, 'An account mapping for this ynabAccountId already exists');
    }
    return { ...doc, mappings: [...existingMappings, mutation.mapping] };
  }

  if (mutation.action === 'edit') {
    const matches = matchingMappingIndices(existingMappings, mutation.ynabAccountId);
    if (matches.length === 0) throw new ApiError(404, 'Account mapping not found');
    if (matches.length > 1) {
      throw new ApiError(
        409,
        'Multiple account mappings match this ynabAccountId in config/accounts.json; resolve the duplicate before editing'
      );
    }
    const idx = matches[0] as number;
    if (
      mutation.mapping.ynabAccountId !== mutation.ynabAccountId &&
      existingMappings.some(
        (m, i) => i !== idx && m.ynabAccountId === mutation.mapping.ynabAccountId
      )
    ) {
      throw new ApiError(409, 'An account mapping for this ynabAccountId already exists');
    }
    const previousMapping = existingMappings[idx] as Record<string, unknown>;
    const merged = mergeEditedMapping(previousMapping, mutation.mapping);
    const nextMappings = existingMappings.map((m, i) => (i === idx ? merged : m));
    return { ...doc, mappings: nextMappings };
  }

  if (mutation.action === 'remove') {
    const matches = matchingMappingIndices(existingMappings, mutation.ynabAccountId);
    if (matches.length === 0) throw new ApiError(404, 'Account mapping not found');
    if (matches.length > 1) {
      throw new ApiError(
        409,
        'Multiple account mappings match this ynabAccountId in config/accounts.json; resolve the duplicate before removing'
      );
    }
    const idx = matches[0] as number;
    const nextMappings = existingMappings.filter((_, i) => i !== idx);
    return { ...doc, mappings: nextMappings };
  }

  const existingLogins = isPlainObject(doc.logins) ? doc.logins : {};
  if (mutation.action === 'setLogin') {
    const nextLogins = { ...existingLogins, [mutation.itemName]: mutation.login };
    return { ...doc, logins: nextLogins };
  }

  if (!Object.hasOwn(existingLogins, mutation.itemName)) {
    throw new ApiError(404, 'Login entry not found');
  }
  const nextLogins = Object.fromEntries(
    Object.entries(existingLogins).filter(([key]) => key !== mutation.itemName)
  );
  if (Object.keys(nextLogins).length === 0) {
    return Object.fromEntries(Object.entries(doc).filter(([key]) => key !== 'logins'));
  }
  return { ...doc, logins: nextLogins };
}

/** A login as a fake or demo bundle holds it: read from nowhere. */
const unsourced = ({ itemName, provider }: PlannedLogin): LoadedLogin => ({ itemName, provider });

/** Whether the running bundle lacks a login of `next`, or read it from somewhere else. */
function isReloadNeeded(next: readonly PlannedLogin[]): boolean {
  const loaded = getLoadedLogins();
  if (loaded === null) return true;
  return next.some(
    (login) =>
      !loaded.some((held) => sameLogin(held, held.refs === undefined ? unsourced(login) : login))
  );
}

/**
 * A OneZero login's token is saved and restored by its `itemName` alone, so another source under
 * the same name could be handed the previous person's token. Every mutation is held to this, not
 * only a `logins` one: a provider can be changed away and back over several writes. A OneZero
 * login must read from where the current file or the loaded credentials already have it, or have
 * no token saved under its name.
 */
function assertNoTokenReuse(
  mutation: AccountsMutation,
  current: readonly PlannedLogin[],
  next: readonly PlannedLogin[]
): void {
  const known = [...current, ...(getLoadedLogins() ?? [])];
  const moved = next.filter(
    (after) => after.provider === 'oneZero' && !known.some((before) => sameLogin(before, after))
  );
  if (moved.length === 0) return;

  const at =
    mutation.action === 'setLogin' || mutation.action === 'removeLogin' ? '/logins' : '/mappings';
  const saved = getSavedOneZeroLogins();
  if (saved === null) {
    readSavedTokensOnNextLoad();
    throw new ApiError(
      409,
      `config/accounts.json: ${at}: the saved OneZero tokens have not been read, so a OneZero ` +
        "login's source cannot be added or changed yet. Reload the credentials and retry: the " +
        'reload reads them. If they cannot load, correct config/accounts.json by hand.'
    );
  }
  if (moved.some(({ itemName }) => saved.has(itemName))) {
    throw new ApiError(
      409,
      `config/accounts.json: ${at}: the app keeps a OneZero token saved under this login's ` +
        'name, so its source cannot change here. Give the new login a new "itemName" and sign ' +
        'in again.'
    );
  }
}

function assertNoRunningJob(): void {
  const running = runningJobKind();
  if (running === 'sync') {
    throw new ApiError(409, 'Cannot change config/accounts.json while a sync is running');
  }
  if (running === 'check') {
    throw new ApiError(409, 'Cannot change config/accounts.json while a balance check is running');
  }
}

/**
 * The document's credential plan. A file whose plan fails is broken, as one its schema refuses is:
 * `status` is 409 for the file on disk, which is left alone, and 400 for what the request makes.
 */
function planOrRefuse(doc: Record<string, unknown>, status: 400 | 409): PlannedLogin[] {
  try {
    return plannedLogins(doc);
  } catch (error) {
    if (!(error instanceof CredentialConfigError)) throw error;
    // The planner's own message quotes names from the file; `safeMessage` does not.
    throw new ApiError(
      status,
      error.safeMessage ?? 'config/accounts.json has an invalid credential configuration',
      {},
      { logAs: 'config/accounts.json has an invalid credential configuration' }
    );
  }
}

/** The JSON tokens whose spelling can differ for one value, and the space between tokens. */
const RESPELLED = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\s+/g;

/** A JSON number's digits and exponent, the same for every spelling of one value. */
function exactNumber(token: string): string {
  const [mantissa = '', exponent = '0'] = token.replace('-', '').toLowerCase().split('e');
  const [whole = '', fraction = ''] = mantissa.split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  const significant = digits.replace(/0+$/, '');
  if (significant === '') return '0';
  return `${significant}e${Number(exponent) - fraction.length + digits.length - significant.length}`;
}

/** How a save writes a token of the file, or the token itself when a save would change its value. */
function savedToken(token: string): string {
  if (token.trim() === '') return '';
  const saved = JSON.stringify(JSON.parse(token));
  return token.startsWith('"') || exactNumber(saved) === exactNumber(token) ? saved : token;
}

/**
 * Refuse a file that a save would change beyond the edit: a parsed object puts whole-number names
 * first and keeps only the last of a repeated name, and a parsed number keeps about 16 digits.
 */
function assertSavesAsWritten(text: string, doc: Record<string, unknown>): void {
  if (text.replace(RESPELLED, savedToken) === JSON.stringify(doc)) return;
  throw new ApiError(
    409,
    'config/accounts.json: a name in it is repeated, a name that is a whole number comes after ' +
      'another name, or a number is too long to keep, so saving would change entries you did not ' +
      'edit. Correct it by hand: remove the repeat, move the whole-number names first, in ' +
      'ascending order, or put the long number in quotes.'
  );
}

/**
 * Apply one validated mutation to `config/accounts.json` under the process-wide lock.
 * Refuses while a sync or check job is running, never overwrites a broken file, and validates
 * the resulting document with `config/accounts.schema.json` and `planCredentialSources` before
 * writing atomically.
 */
export async function mutateAccountsConfig(
  mutation: AccountsMutation
): Promise<AccountsMutationResult> {
  return withAccountsLock(async () => {
    assertNoRunningJob();

    const configDir = getConfigDir();
    let currentDoc: Record<string, unknown>;
    let current: PlannedLogin[] = [];
    try {
      const read = await readConfigFile(configDir, 'accounts');
      if (read.status === 'missing') {
        if (mutation.action === 'edit' || mutation.action === 'remove') {
          throw new ApiError(404, 'Account mapping not found');
        }
        if (mutation.action === 'setLogin' || mutation.action === 'removeLogin') {
          throw new ApiError(409, 'config/accounts.json is missing; add an account mapping first');
        }
        currentDoc = { mappings: [] };
      } else {
        if (!isPlainObject(read.doc)) {
          throw new ApiError(409, 'config/accounts.json must be a JSON object');
        }
        currentDoc = read.doc;
        assertSavesAsWritten(read.text, currentDoc);
        current = planOrRefuse(currentDoc, 409);
      }
    } catch (error) {
      if (isConfigFileError(error)) {
        throw new ApiError(
          409,
          error.message,
          {},
          {
            logAs: 'config/accounts.json could not be read or validated',
          }
        );
      }
      throw error;
    }

    const nextDoc = applyMutation(currentDoc, mutation);
    const { errors } = await checkConfigDocument('accounts', nextDoc);
    if (errors.length > 0) {
      const validationError = new ConfigFileError(
        'accounts',
        `does not match config/accounts.schema.json at ${summarizeIssues(errors)}`
      );
      throw new ApiError(
        400,
        validationError.message,
        {},
        {
          logAs: 'config/accounts.json does not match its schema',
        }
      );
    }

    const next = planOrRefuse(nextDoc, 400);
    assertNoTokenReuse(mutation, current, next);

    // Re-check after async read/validation in case a job started while this request waited.
    assertNoRunningJob();

    await writeJsonAtomic(path.join(configDir, 'accounts.json'), nextDoc);
    return { ok: true, reloadNeeded: isReloadNeeded(next) };
  });
}
