/**
 * Where a loaded login was read from, against where `config/accounts.json` says it is now.
 *
 * The app keeps a OneZero token under its login's name alone, and `POST /api/accounts` can point
 * that name at another 1Password item while the running bundle still holds the old one. So a
 * sign-in is tied to the source it began with, and its token is saved only while the file, the
 * loaded bundle and the sign-in agree (DECISIONS #1082).
 *
 * SERVER-ONLY: references name vaults and items.
 */
import {
  planCredentialSources,
  type AccountsCredentialConfig,
  type PlannedLogin,
} from '@credentials/credential-plan';
import { resolveAppLocation } from '@credentials/op-location';
import { CredentialConfigError } from '@credentials/types';
import { isConfigFileError, readConfigFile } from '@sync/config-files';
import { getConfigDir } from './accounts-config';
import { getLoadedLogins, type LoadedLogin } from './credentials';
import { isPlainObject } from './sanitize-row-update';

/** The logins a document calls for, planned as the next credential load would plan them. */
export function plannedLogins(doc: Record<string, unknown>): PlannedLogin[] {
  // The schema has accepted `doc`, so `mappings` and `logins` match the plan's shape.
  const config: AccountsCredentialConfig = {
    mappings: Array.isArray(doc.mappings)
      ? (doc.mappings as AccountsCredentialConfig['mappings'])
      : [],
    logins: isPlainObject(doc.logins)
      ? (doc.logins as AccountsCredentialConfig['logins'])
      : undefined,
  };
  return planCredentialSources(config, resolveAppLocation()).logins;
}

/** Whether two logins are the same one: name, provider and every 1Password reference. */
export function sameLogin(a: LoadedLogin, b: LoadedLogin): boolean {
  if (a.itemName !== b.itemName || a.provider !== b.provider) return false;
  const [refsA, refsB] = [a.refs, b.refs];
  // A fake or demo bundle was read from nowhere, so it has no source to differ in.
  if (refsA === undefined || refsB === undefined) return refsA === refsB;
  const keys = Object.keys(refsA);
  return (
    keys.length === Object.keys(refsB).length && keys.every((key) => refsA[key] === refsB[key])
  );
}

/**
 * The loaded login `itemName`, or null when it is not loaded or `config/accounts.json` no longer
 * says it is where it was read from. A caller that saves something for it holds
 * `ACCOUNTS_CONFIG_LOCK` from this answer to the save.
 */
export async function unchangedLogin(itemName: string): Promise<LoadedLogin | null> {
  const loaded = getLoadedLogins()?.find((login) => login.itemName === itemName);
  if (loaded === undefined) return null;
  if (loaded.refs === undefined) return loaded;
  try {
    const read = await readConfigFile(getConfigDir(), 'accounts');
    if (read.status !== 'ok' || !isPlainObject(read.doc)) return null;
    return plannedLogins(read.doc).some((login) => sameLogin(login, loaded)) ? loaded : null;
  } catch (error) {
    // silent-ok: a file the app cannot use names no source, and the caller says it changed.
    if (isConfigFileError(error) || error instanceof CredentialConfigError) return null;
    throw error;
  }
}
