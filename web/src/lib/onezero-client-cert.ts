/**
 * The web server's OneZero client certificate step (DECISIONS #119).
 *
 * The OTP routes' identity calls present the OneZero app's certificate and key, which the patched
 * library reads from a local PEM file. This server runs from `web/` (and the library's default
 * is under the working directory), so the path is pinned from the project root first. Both OTP
 * routes call {@link prepareOneZeroClientCert} before they reach OneZero; the request route
 * calls it before it arms its throttle, so a missing file places no call and costs no wait.
 * `startSyncJob` calls it before it takes a single-use OneZero token, so a missing file never
 * spends one (the worker would fail after its first event, DECISIONS #76).
 *
 * The file holds a private key, so the same step warns when its mode lets other users of the
 * machine open it (DECISIONS #130): one `config.file_open` record per process for each
 * path and mode, never a refusal. The setup messages that report the file's state carry the
 * same sentence (`oneZeroClientPemModeWarning`).
 */
import path from 'path';
import {
  loadOneZeroClientCertForApp,
  oneZeroClientPemOpenMode,
  oneZeroClientPemModeSentence,
  pinOneZeroClientPemPath,
} from '@sync/onezero-client-pem';
import { logEvent } from '@sync/log-file';
import { getProjectRoot } from './project-root';

const globalForPemWarnings = globalThis as typeof globalThis & {
  /** `<path>\0<mode>` of every open-mode warning already logged by this process. */
  __oneZeroPemModeWarned?: Set<string>;
};

/** Test-only: forget which warnings this process has logged. */
export function __resetOneZeroPemModeWarningsForTests(): void {
  delete globalForPemWarnings.__oneZeroPemModeWarned;
}

/**
 * Logs the open-mode sentence once per process for each path and mode: not on every sync, and
 * again only after the file's mode changes to another open one. On `globalThis`, because Next
 * bundles the routes and the job registry separately, each with its own copy of this module.
 */
function warnOnceIfOpen(pemPath: string): void {
  const mode = oneZeroClientPemOpenMode(pemPath);
  if (mode === undefined) return;
  const warned = (globalForPemWarnings.__oneZeroPemModeWarned ??= new Set());
  const key = `${pemPath}\0${mode}`;
  if (warned.has(key)) return;
  warned.add(key);
  logEvent('config.file_open', {
    msg: `[onezero] ${oneZeroClientPemModeSentence(pemPath, mode)}`,
    code: 'CONFIG_FILE_OPEN',
    attrs: { file: path.basename(pemPath) },
  });
}

/**
 * Pins `YNAB_SYNC_ONEZERO_CLIENT_PEM` from the project root (unless the user set it), warns once
 * when the file is open to other users, and loads the pair. Throws the library's
 * `OneZeroClientCertError` when the file cannot be used.
 */
export function prepareOneZeroClientCert(): void {
  const pemPath = pinOneZeroClientPemPath(getProjectRoot());
  warnOnceIfOpen(pemPath);
  loadOneZeroClientCertForApp();
}
