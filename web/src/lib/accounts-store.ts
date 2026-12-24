/**
 * Locked, schema-validated writer for `config/accounts.json`.
 *
 * `POST /api/accounts` is the app's ONLY writer of a config file: every other config file is
 * hand-edited or learned-only (`config/payee-aliases.json`). Writes serialize behind
 * `sharedWriteLock('accounts-config')`, refuse while a sync or check job is running, validate
 * the resulting document against `config/accounts.schema.json` via `@sync/config-files`, and
 * persist through `writeJsonAtomic` (mode 0600, atomic rename).
 */
import path from 'node:path';
import {
  checkConfigDocument,
  ConfigFileError,
  isConfigFileError,
  readConfigFile,
  summarizeIssues,
} from '@sync/config-files';
import { isSyncProvider, SYNC_PROVIDERS, type SyncProvider } from '@sync/sync-providers';
import { writeJsonAtomic } from '@sync/write-json-atomic';
import { resolveCredentialItemName } from '../../../mcp-servers/israeli-banks/src/types.js';
import { getConfigDir } from './accounts-config';
import { ApiError } from './api-errors';
import { getCredentialStatus } from './credentials';
import { isPlainObject } from './sanitize-row-update';
import { runningJobKind } from './sync-jobs';
import { sharedWriteLock } from './write-lock';

export interface AccountMappingInput {
  ynabAccountId: string;
  ynabAccountName: string;
  provider: SyncProvider;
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

const withAccountsLock = sharedWriteLock('accounts-config');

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
  if (typeof raw.provider !== 'string' || !isSyncProvider(raw.provider)) {
    throw new ApiError(400, `provider must be one of: ${SYNC_PROVIDERS.join(', ')}`);
  }

  const out: AccountMappingInput = {
    ynabAccountId,
    ynabAccountName: raw.ynabAccountName,
    provider: raw.provider,
  };
  if (raw.itemName !== undefined) {
    if (typeof raw.itemName !== 'string') {
      throw new ApiError(400, 'mapping.itemName must be a string');
    }
    out.itemName = raw.itemName;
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
        itemName: assertSafeKey(body.itemName, 'itemName'),
        login: parseLogin(body.login),
      };
    case 'removeLogin':
      assertAllowedKeys(body, new Set(['action', 'itemName']), 'body');
      return {
        action: 'removeLogin',
        itemName: assertSafeKey(body.itemName, 'itemName'),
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

function isLoginReloadNeeded(mutation: AccountsMutation): boolean {
  if (mutation.action === 'setLogin' || mutation.action === 'removeLogin') return true;
  if (mutation.action === 'remove') return false;
  const itemName = resolveCredentialItemName(mutation.mapping.provider, mutation.mapping.itemName);
  const status = getCredentialStatus();
  return status.status !== 'ready' || !(status.bankItemNames ?? []).includes(itemName);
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
    const nextMappings = existingMappings.map((m, i) => (i === idx ? mutation.mapping : m));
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

  if (!Object.prototype.hasOwnProperty.call(existingLogins, mutation.itemName)) {
    throw new ApiError(404, 'Login entry not found');
  }
  const nextLogins: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(existingLogins)) {
    if (key !== mutation.itemName) nextLogins[key] = value;
  }
  if (Object.keys(nextLogins).length === 0) {
    const nextDoc: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(doc)) {
      if (key !== 'logins') nextDoc[key] = value;
    }
    return nextDoc;
  }
  return { ...doc, logins: nextLogins };
}

/**
 * Apply one validated mutation to `config/accounts.json` under the process-wide lock.
 * Refuses while a sync or check job is running, never overwrites a broken file, and validates
 * the resulting document with `config/accounts.schema.json` before writing atomically.
 */
export async function mutateAccountsConfig(
  mutation: AccountsMutation
): Promise<AccountsMutationResult> {
  return withAccountsLock(async () => {
    const running = runningJobKind();
    if (running === 'sync') {
      throw new ApiError(409, 'Cannot change config/accounts.json while a sync is running');
    }
    if (running === 'check') {
      throw new ApiError(
        409,
        'Cannot change config/accounts.json while a balance check is running'
      );
    }

    const configDir = getConfigDir();
    let currentDoc: Record<string, unknown>;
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
      }
    } catch (error) {
      if (isConfigFileError(error)) {
        throw new ApiError(409, error.message);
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
      throw new ApiError(400, validationError.message);
    }

    await writeJsonAtomic(path.join(configDir, 'accounts.json'), nextDoc);
    return { ok: true, reloadNeeded: isLoginReloadNeeded(mutation) };
  });
}
