/**
 * The app's side of OneZero's mTLS client certificate file (DECISIONS #119).
 *
 * The patched `israeli-bank-scrapers` reads the OneZero app's certificate and key from ONE local
 * PEM file the user supplies (`config/onezero-client.pem`, or `YNAB_SYNC_ONEZERO_CLIENT_PEM`);
 * the repository carries neither. This module is what the app's own code uses:
 *  - {@link pinOneZeroClientPemPath} (one copy, in the israeli-banks workspace) points the
 *    library at the file under a process's project root;
 *  - {@link loadOneZeroClientCertForApp} loads the pair for the in-app identity calls and
 *    registers the key with `redact()`, so no text this process logs or shows can echo it;
 *  - {@link isOneZeroClientCertError} recognises the library's one "not set up" error;
 *  - {@link oneZeroClientPemModeWarning} says when the file can be read by other users of the
 *    machine (it holds a private key; DECISIONS #130). It looks at the file's mode, never at
 *    its content, and never refuses.
 * Nothing here reads the file until a OneZero call asks for it.
 */
import { statSync } from 'node:fs';
import {
  ONE_ZERO_CLIENT_CERT_ERROR_CODE,
  loadOneZeroClientCert,
  type OneZeroClientCertError,
  type OneZeroClientCertificate,
} from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';
import { registerSecretValues } from './redact.js';

export {
  ONE_ZERO_CLIENT_PEM_ENV,
  pinOneZeroClientPemPath,
} from '../../mcp-servers/israeli-banks/src/onezero-client-pem.js';
export type { OneZeroClientCertError, OneZeroClientCertificate };

/** The key block whole, and each of its base64 lines, so a partial echo is caught too. */
function keySecrets(key: string): string[] {
  const lines = key
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('-----'));
  return [key, key.trim(), ...lines];
}

/**
 * The certificate and key from the PEM file (the library's loader: read on first use, again
 * only when the file changes), with the key registered for redaction. Throws the library's
 * `OneZeroClientCertError` when the file is missing, unreadable or not a matching pair.
 */
export function loadOneZeroClientCertForApp(): OneZeroClientCertificate {
  const pair = loadOneZeroClientCert();
  registerSecretValues(keySecrets(pair.key));
  return pair;
}

/**
 * True for the library's "OneZero client certificate is not set up" error. By its `code`, not
 * `instanceof`: a bundler may give the library module more than one copy.
 */
export function isOneZeroClientCertError(error: unknown): error is OneZeroClientCertError {
  return (
    error instanceof Error && (error as { code?: unknown }).code === ONE_ZERO_CLIENT_CERT_ERROR_CODE
  );
}

/** What the mode check reads: the file's metadata (never its content) and the platform. */
export interface PemModeDeps {
  stat: (path: string) => { isFile(): boolean; mode: number };
  platform: NodeJS.Platform;
}

const NODE_PEM_MODE_DEPS: PemModeDeps = {
  stat: (path) => statSync(path),
  platform: process.platform,
};

/**
 * The file's permission bits when the OneZero client certificate file can be read (or written)
 * by its group or by others (`mode & 0o077`), else undefined. Undefined, too, on Windows (no
 * Unix modes), for a path that is missing or is not a file, and when its metadata cannot be
 * read: the loader reports those. A symbolic link is judged by the file it points to.
 */
export function oneZeroClientPemOpenMode(
  pemPath: string,
  deps: PemModeDeps = NODE_PEM_MODE_DEPS
): number | undefined {
  if (deps.platform === 'win32') return undefined;
  let info: { isFile(): boolean; mode: number };
  try {
    info = deps.stat(pemPath);
  } catch {
    // silent-ok: the loader runs next and says what is wrong with the file.
    return undefined;
  }
  if (!info.isFile()) return undefined;
  const mode = info.mode & 0o777;
  return (mode & 0o077) === 0 ? undefined : mode;
}

/** The sentence for an open mode: the path, the mode and the fix. Never anything from the file. */
export function oneZeroClientPemModeSentence(pemPath: string, mode: number): string {
  const octal = mode.toString(8).padStart(4, '0');
  return (
    `The OneZero client certificate file ${pemPath} is open to other users of this computer ` +
    `(mode ${octal}), and it holds a private key. Run: chmod 600 "${pemPath}"`
  );
}

/** {@link oneZeroClientPemModeSentence} when the file's mode is open, else undefined. */
export function oneZeroClientPemModeWarning(
  pemPath: string,
  deps: PemModeDeps = NODE_PEM_MODE_DEPS
): string | undefined {
  const mode = oneZeroClientPemOpenMode(pemPath, deps);
  return mode === undefined ? undefined : oneZeroClientPemModeSentence(pemPath, mode);
}
