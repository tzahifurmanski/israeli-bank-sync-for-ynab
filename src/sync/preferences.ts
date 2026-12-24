import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { logEvent } from './log-file.js';
import { writeJsonAtomic } from './write-json-atomic.js';

export interface UserPreferences {
  /** Put original currency/amount and instalment position into new review row memos (off by default). */
  detailsInMemo: boolean;
}

export const DEFAULT_PREFERENCES: UserPreferences = {
  detailsInMemo: false,
};

const PREFERENCES_FILE = 'preferences.json';

function preferencesPath(dataDir?: string): string {
  return path.join(dataDir ?? path.join(process.cwd(), 'data'), PREFERENCES_FILE);
}

/**
 * Load user preferences from `data/preferences.json`. Missing (`ENOENT`) files fall back to
 * `DEFAULT_PREFERENCES` (`detailsInMemo: false`) quietly; any other read failure or invalid file
 * logs `store.file_unusable` and falls back to the default.
 */
export async function loadPreferences(dataDir?: string): Promise<UserPreferences> {
  let raw: string;
  try {
    raw = await readFile(preferencesPath(dataDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ...DEFAULT_PREFERENCES };
    }
    logEvent('store.file_unusable', {
      msg: `[store] could not read ${PREFERENCES_FILE}. Using default preferences. The file is left as it is.`,
      error,
      code: 'STORE_FILE_UNUSABLE',
      attrs: { file: PREFERENCES_FILE, problem: 'unreadable' },
    });
    return { ...DEFAULT_PREFERENCES };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    logEvent('store.file_unusable', {
      msg: `[store] ${PREFERENCES_FILE} cannot be used: invalid JSON. Using default preferences. The file is left as it is.`,
      error,
      code: 'STORE_FILE_UNUSABLE',
      attrs: { file: PREFERENCES_FILE, problem: 'unusable' },
    });
    return { ...DEFAULT_PREFERENCES };
  }

  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    typeof (parsed as Record<string, unknown>).detailsInMemo === 'boolean'
  ) {
    return { detailsInMemo: (parsed as Record<string, unknown>).detailsInMemo as boolean };
  }

  logEvent('store.file_unusable', {
    msg: `[store] ${PREFERENCES_FILE} cannot be used: invalid shape. Using default preferences. The file is left as it is.`,
    code: 'STORE_FILE_UNUSABLE',
    attrs: { file: PREFERENCES_FILE, problem: 'unusable' },
  });
  return { ...DEFAULT_PREFERENCES };
}

/** Persist user preferences atomically to `data/preferences.json`. */
export async function savePreferences(
  prefs: UserPreferences,
  dataDir?: string
): Promise<UserPreferences> {
  const clean: UserPreferences = { detailsInMemo: Boolean(prefs.detailsInMemo) };
  await writeJsonAtomic(preferencesPath(dataDir), clean);
  return clean;
}
