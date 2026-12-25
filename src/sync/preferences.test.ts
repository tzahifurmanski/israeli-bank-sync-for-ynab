import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { configureLogFile, flushLogFile } from './log-file.js';
import { DEFAULT_PREFERENCES, loadPreferences, savePreferences } from './preferences.js';

describe('user preferences (data/preferences.json)', () => {
  let tmpDir: string;
  let logDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'prefs-test-'));
    logDir = path.join(tmpDir, 'logs');
    configureLogFile({ dir: logDir });
  });

  afterEach(() => {
    configureLogFile(null);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function readLoggedEvents(): Promise<
    Array<{ event: string; error?: { code?: string }; attrs?: Record<string, unknown> }>
  > {
    await flushLogFile();
    try {
      return readFileSync(path.join(logDir, 'events.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              event: string;
              error?: { code?: string };
              attrs?: Record<string, unknown>;
            }
        );
    } catch {
      return [];
    }
  }

  it('defaults detailsInMemo to false quietly when the file does not exist', async () => {
    await expect(loadPreferences(tmpDir)).resolves.toEqual(DEFAULT_PREFERENCES);
    await expect(loadPreferences(tmpDir)).resolves.toEqual({ detailsInMemo: false });
    expect(await readLoggedEvents()).toEqual([]);
  });

  it('saves and reloads detailsInMemo', async () => {
    await savePreferences({ detailsInMemo: true }, tmpDir);
    await expect(loadPreferences(tmpDir)).resolves.toEqual({ detailsInMemo: true });

    await savePreferences({ detailsInMemo: false }, tmpDir);
    await expect(loadPreferences(tmpDir)).resolves.toEqual({ detailsInMemo: false });
  });

  it('logs store.file_unusable and falls back to default when the file cannot be read', async () => {
    mkdirSync(path.join(tmpDir, 'preferences.json'));
    await expect(loadPreferences(tmpDir)).resolves.toEqual({ detailsInMemo: false });

    const records = await readLoggedEvents();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      event: 'store.file_unusable',
      error: { code: 'STORE_FILE_UNUSABLE' },
      attrs: { file: 'preferences.json', problem: 'unreadable' },
    });
  });

  it('logs store.file_unusable and falls back to default when the file is malformed or has an invalid shape', async () => {
    writeFileSync(path.join(tmpDir, 'preferences.json'), '{not-json');
    await expect(loadPreferences(tmpDir)).resolves.toEqual({ detailsInMemo: false });

    writeFileSync(path.join(tmpDir, 'preferences.json'), JSON.stringify({ detailsInMemo: 'yes' }));
    await expect(loadPreferences(tmpDir)).resolves.toEqual({ detailsInMemo: false });

    const records = await readLoggedEvents();
    expect(records).toHaveLength(2);
    for (const r of records) {
      expect(r).toMatchObject({
        event: 'store.file_unusable',
        error: { code: 'STORE_FILE_UNUSABLE' },
        attrs: { file: 'preferences.json', problem: 'unusable' },
      });
    }
  });
});
