import path from 'path';
import type { DashMappingInput } from '@sync/dashboard-view';
import {
  isConfigFileError,
  missingConfigMessage,
  readConfigFile,
  reportConfigFile,
  type ConfigFileReport,
} from '@sync/config-files';
import { getProjectRoot } from './project-root';

/** Shown in the dashboard header when the config omits a budgetName. */
const DEFAULT_BUDGET_NAME = 'YNAB';

export interface AccountsConfig {
  mappings: DashMappingInput[];
  budgetName: string;
  /** The file's state for the dashboard: ok, missing, or invalid with the reason. */
  status: ConfigFileReport;
}

/** The document once `config/accounts.schema.json` has accepted it. */
interface AccountsDocument {
  mappings: SyncAccountMapping[] & DashMappingInput[];
  budgetName?: string;
}

/**
 * Full account mapping for the real-sync pipeline — includes the
 * provider credential `itemName` + `providerAccountNumber` that the dashboard
 * subset (`DashMappingInput`) omits. Read server-side only.
 */
export interface SyncAccountMapping {
  ynabAccountId: string;
  ynabAccountName: string;
  provider: string;
  itemName?: string;
  providerAccountNumber?: string;
}

/** The project's config dir: `<project-root>/config/`. */
export function getConfigDir(): string {
  return path.join(getProjectRoot(), 'config');
}

export type SyncAccountsResult =
  | { ok: true; mappings: SyncAccountMapping[] }
  | { ok: false; reason: 'missing' | 'invalid'; message: string };

/**
 * Load account mappings + budget name for the dashboard, with the file's state. NEVER reads
 * the example seed: an absent `config/accounts.json` is an EMPTY config with status
 * `missing`, and a file the shared validator refuses (`@sync/config-files`: unreadable, not
 * JSON, against its schema) is an EMPTY config with status `invalid` and the reason, which the
 * dashboard shows (DECISIONS #122). An invalid file is never read in part. Only an
 * unresolvable project root (`getProjectRoot`) throws: the route renders it as one logged
 * 500.
 */
export async function loadAccountsConfig(): Promise<AccountsConfig> {
  let doc: AccountsDocument | undefined;
  const status = await reportConfigFile('accounts', async () => {
    const read = await readConfigFile(getConfigDir(), 'accounts');
    if (read.status === 'ok') doc = read.doc as AccountsDocument;
    return read;
  });
  return {
    mappings: doc?.mappings ?? [],
    budgetName: doc?.budgetName ?? DEFAULT_BUDGET_NAME,
    status,
  };
}

/**
 * The FULL mappings (credential `itemName` + `providerAccountNumber`) for the real-sync
 * pipeline. A missing or unusable file is `{ ok: false }` with a message the caller shows (it
 * names the file, what is wrong and the fix, never a value) — a sync must never run against
 * the example seed or a file read in part.
 */
export async function loadSyncAccounts(): Promise<SyncAccountsResult> {
  try {
    const read = await readConfigFile(getConfigDir(), 'accounts');
    if (read.status === 'missing') {
      return { ok: false, reason: 'missing', message: missingConfigMessage('accounts') };
    }
    return { ok: true, mappings: (read.doc as AccountsDocument).mappings };
  } catch (error) {
    if (isConfigFileError(error)) return { ok: false, reason: 'invalid', message: error.message };
    throw error;
  }
}
