import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_PREFERENCES, loadPreferences, savePreferences } from './preferences.js';

describe('user preferences (data/preferences.json)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'prefs-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('defaults detailsInMemo to false when the file does not exist', async () => {
    await expect(loadPreferences(tmpDir)).resolves.toEqual(DEFAULT_PREFERENCES);
    await expect(loadPreferences(tmpDir)).resolves.toEqual({ detailsInMemo: false });
  });

  it('saves and reloads detailsInMemo', async () => {
    await savePreferences({ detailsInMemo: true }, tmpDir);
    await expect(loadPreferences(tmpDir)).resolves.toEqual({ detailsInMemo: true });

    await savePreferences({ detailsInMemo: false }, tmpDir);
    await expect(loadPreferences(tmpDir)).resolves.toEqual({ detailsInMemo: false });
  });

  it('falls back to default when the file is malformed or has an invalid shape', async () => {
    writeFileSync(path.join(tmpDir, 'preferences.json'), '{not-json');
    await expect(loadPreferences(tmpDir)).resolves.toEqual({ detailsInMemo: false });

    writeFileSync(path.join(tmpDir, 'preferences.json'), JSON.stringify({ detailsInMemo: 'yes' }));
    await expect(loadPreferences(tmpDir)).resolves.toEqual({ detailsInMemo: false });
  });
});
