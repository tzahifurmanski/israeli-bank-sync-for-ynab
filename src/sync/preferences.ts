import { readFile } from 'node:fs/promises';
import path from 'node:path';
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
 * Load user preferences from `data/preferences.json`. Missing, unreadable or invalid files fall
 * back to `DEFAULT_PREFERENCES` (`detailsInMemo: false`) without throwing.
 */
export async function loadPreferences(dataDir?: string): Promise<UserPreferences> {
  try {
    const raw = await readFile(preferencesPath(dataDir), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).detailsInMemo === 'boolean'
    ) {
      return { detailsInMemo: (parsed as Record<string, unknown>).detailsInMemo as boolean };
    }
    return { ...DEFAULT_PREFERENCES };
  } catch {
    // silent-ok: missing or malformed preferences file falls back to defaults.
    return { ...DEFAULT_PREFERENCES };
  }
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
