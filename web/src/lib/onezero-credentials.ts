/**
 * Shared resolution for the two `/api/onezero/otp/*` routes: find the oneZero
 * account mapping in `config/accounts.json`, resolve its 1Password credential
 * item name (same `resolveCredentialItemName` path `sync-jobs.ts` uses when
 * building JobCredentials), and look that item up in the loaded in-memory
 * credential bundle.
 *
 * Returns a discriminated union instead of throwing so both routes surface the
 * same clear, secret-free failure messages with the same status codes:
 *  - 400 — a config problem the user fixes in a file (no oneZero account
 *    mapped; its login not loaded, or since pointed elsewhere → restart the app).
 *  - 503 — the credential store isn't `ready` (locked 1Password at boot);
 *    recoverable via the gate's "Unlock 1Password & Retry".
 */

import { loadSyncAccounts } from './accounts-config';
import { getBankCredentialsMap, type LoadedLogin } from './credentials';
import { unchangedLogin } from './login-source';
import { CredentialsNotLoadedError } from '@credentials/types';
import { resolveCredentialItemName } from '../../../mcp-servers/israeli-banks/src/types.js';

/**
 * Bundle field names on the OneZero credential item, shared by the two OTP
 * routes (request READS the phone; verify WRITES the token and, on first-run
 * capture, the phone). One constant per field — a typo'd write key would
 * silently store under a new bundle field.
 */
export const ONEZERO_PHONE_FIELD = 'phone';
export const ONEZERO_TOKEN_FIELD = 'otpLongTermToken';

export type OneZeroItemResolution =
  | { ok: true; itemName: string; login: LoadedLogin; fields: Record<string, string> }
  | { ok: false; status: 400 | 503; error: string };

export async function resolveOneZeroCredentialItem(): Promise<OneZeroItemResolution> {
  const loaded = await loadSyncAccounts();
  if (!loaded.ok) return { ok: false, status: 400, error: loaded.message };
  const mapping = loaded.mappings.find((m) => m.provider === 'oneZero');
  if (!mapping) {
    return {
      ok: false,
      status: 400,
      error: 'No oneZero account is configured in config/accounts.json',
    };
  }

  const itemName = resolveCredentialItemName('oneZero', mapping.itemName);

  let bankMap: Record<string, Record<string, string>>;
  try {
    bankMap = getBankCredentialsMap();
  } catch (error) {
    if (error instanceof CredentialsNotLoadedError) {
      return {
        ok: false,
        status: 503,
        error: 'Credentials are not loaded — unlock 1Password from the gate and retry',
      };
    }
    throw error;
  }

  const fields = bankMap[itemName];
  if (!fields) {
    return {
      ok: false,
      status: 400,
      error: `The 1Password login "${itemName}" is not loaded: restart the app so it reads config/accounts.json again`,
    };
  }

  const login = await unchangedLogin(itemName);
  if (login === null) {
    return {
      ok: false,
      status: 400,
      error:
        'config/accounts.json changed since the logins were loaded: restart the app so it reads the file again',
    };
  }

  return { ok: true, itemName, login, fields };
}
