import path from 'path';
import { getProjectRoot } from './project-root';
import { sharedWriteLock } from './write-lock';
import { loadPreferences, savePreferences, type UserPreferences } from '@sync/preferences';

function getDataDir(): string {
  return path.join(getProjectRoot(), 'data');
}

const withPreferencesLock = sharedWriteLock('preferences');

export function getPreferences(): Promise<UserPreferences> {
  return loadPreferences(getDataDir());
}

export function updatePreferences(patch: Partial<UserPreferences>): Promise<UserPreferences> {
  return withPreferencesLock(async () => {
    const current = await loadPreferences(getDataDir());
    return savePreferences({ ...current, ...patch }, getDataDir());
  });
}
