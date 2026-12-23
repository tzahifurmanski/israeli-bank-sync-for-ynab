/**
 * YNAB's third-party notice, acknowledged once (DECISIONS #158).
 *
 * YNAB's Terms of Service ("Third-Party Applications", https://www.ynab.com/terms) ask every
 * program that uses YNAB's API to show a fixed notice at least once, and to have the user
 * acknowledge it before the program works. The text is `YNAB_THIRD_PARTY_ACKNOWLEDGEMENT` in
 * `@sync/product`; the screen is `components/ynab-acknowledgement-gate.tsx`.
 *
 * The acknowledgement is one small file under the project root, `data/ynab-acknowledgement.json`
 * (gitignored with the rest of `data/`), holding when it was given and the SHA-256 of the text
 * it was given for. A different text (YNAB changed theirs) is not acknowledged, so the screen
 * comes back.
 *
 * SERVER-ONLY (node:fs, node:crypto). The server enforces it in two places, so nothing reaches
 * YNAB before it, the screen or not: `getYnabToken()` in `./credentials` (every YNAB call takes
 * the token there) and `startSyncJob()` in `./sync-jobs` (a job would otherwise turn the refusal
 * into an `auth` failure). Demo mode skips it: the demo never talks to YNAB's API, only to its
 * stand-in on this machine.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isDemoMode } from '@sync/demo-mode';
import { YNAB_THIRD_PARTY_ACKNOWLEDGEMENT } from '@sync/product';
import { logEvent } from '@sync/log-file';
import { writeJsonAtomic } from '@sync/write-json-atomic';
import { ApiError } from './api-errors';
import { getProjectRoot } from './project-root';
import { isPlainObject } from './sanitize-row-update';

/** Where the acknowledgement lives, relative to the project root. */
export const ACKNOWLEDGEMENT_RELATIVE_PATH = path.join('data', 'ynab-acknowledgement.json');

/** The status a YNAB-bound request gets before the acknowledgement: 428 Precondition Required. */
export const ACKNOWLEDGEMENT_REQUIRED_STATUS = 428;

/** The fixed text that status carries. */
export const ACKNOWLEDGEMENT_REQUIRED_MESSAGE = "Acknowledge the notice about YNAB's terms first";

/** The record on disk. */
export interface YnabAcknowledgementRecord {
  schemaVersion: 1;
  acknowledgedAt: string;
  textSha256: string;
}

/** SHA-256 (hex) of the notice the app shows now. */
export function acknowledgementTextSha256(): string {
  return createHash('sha256').update(YNAB_THIRD_PARTY_ACKNOWLEDGEMENT, 'utf8').digest('hex');
}

function recordPath(root: string): string {
  return path.join(root, ACKNOWLEDGEMENT_RELATIVE_PATH);
}

/**
 * Whether the notice the app shows now has been acknowledged. Always true in demo mode.
 * Otherwise the file is read on every call, with no cache: it is a few bytes, and a removed
 * file (a test, or a person who wants to see the notice again) takes effect at once. A missing,
 * unreadable or malformed file, or one recorded for another text, is "not acknowledged".
 * An unresolvable project root throws, as it does for every other file the server reads.
 */
export function isYnabAcknowledged(root: string = getProjectRoot()): boolean {
  if (isDemoMode()) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(recordPath(root), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    logEvent('store.file_unusable', {
      msg: `[ynab] could not read ${ACKNOWLEDGEMENT_RELATIVE_PATH}, so the notice is shown again`,
      error,
      code: 'STORE_FILE_UNUSABLE',
      attrs: { file: ACKNOWLEDGEMENT_RELATIVE_PATH, problem: 'unreadable' },
    });
    return false;
  }
  return (
    isPlainObject(parsed) &&
    parsed.schemaVersion === 1 &&
    parsed.textSha256 === acknowledgementTextSha256()
  );
}

/** Record that the notice the app shows now was acknowledged, at `now`. */
export async function recordYnabAcknowledgement(
  now: Date = new Date(),
  root: string = getProjectRoot()
): Promise<YnabAcknowledgementRecord> {
  const record: YnabAcknowledgementRecord = {
    schemaVersion: 1,
    acknowledgedAt: now.toISOString(),
    textSha256: acknowledgementTextSha256(),
  };
  await writeJsonAtomic(recordPath(root), record);
  return record;
}

/**
 * Throw `ApiError(428)` with the fixed message unless the notice is acknowledged. A route's
 * `errorResponse` renders it as is. 428, not 409: several routes already give 409 a meaning
 * (a running job to attach to, a configuration message), and this must not be read as either.
 */
export function requireYnabAcknowledged(): void {
  if (!isYnabAcknowledged()) {
    throw new ApiError(ACKNOWLEDGEMENT_REQUIRED_STATUS, ACKNOWLEDGEMENT_REQUIRED_MESSAGE);
  }
}
