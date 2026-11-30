// @vitest-environment node
/**
 * Real-filesystem tests for `captureAliases` — the capture path never
 * exercised the actual `config/payee-aliases.json` round trip before this: every consumer
 * mocked this module wholesale. Uses a real `mkdtempSync` root (via the `@/lib/project-root`
 * seam) and never mocks `node:fs`.
 */
import {
  chmodSync,
  mkdirSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const current = vi.hoisted(() => ({ root: '' }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));

import { captureAliases } from './payee-aliases-store';

let root: string;

function aliasFile(): string {
  return path.join(root, 'config', 'payee-aliases.json');
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ibs-aliases-'));
  current.root = root;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('captureAliases', () => {
  it('writes config/payee-aliases.json with exactly the upserted entries', async () => {
    const changed = await captureAliases([
      { description: 'בי דראגסטורס', payeeName: 'BE' },
      { description: 'Cafe Aroma', payeeName: 'Aroma' },
    ]);

    expect(changed).toBe(2);
    expect(JSON.parse(readFileSync(aliasFile(), 'utf-8'))).toEqual({
      aliases: { 'בי דראגסטורס': 'BE', 'Cafe Aroma': 'Aroma' },
    });
  });

  it('does not create a file for an empty input', async () => {
    const changed = await captureAliases([]);

    expect(changed).toBe(0);
    expect(existsSync(aliasFile())).toBe(false);
  });

  it('does not write for a trivial rename (description already normalizes to the payee name)', async () => {
    const changed = await captureAliases([{ description: 'ארומה', payeeName: 'ארומה' }]);

    expect(changed).toBe(0);
    expect(existsSync(aliasFile())).toBe(false);
  });

  it('does not write for a blank description or a blank payee name', async () => {
    const changed = await captureAliases([
      { description: '', payeeName: 'BE' },
      { description: 'Foo', payeeName: '   ' },
    ]);

    expect(changed).toBe(0);
    expect(existsSync(aliasFile())).toBe(false);
  });

  it('preserves existing live-file entries not touched by this capture', async () => {
    mkdirSync(path.join(root, 'config'), { recursive: true });
    writeFileSync(aliasFile(), JSON.stringify({ aliases: { שילב: 'Shilav' } }));

    const changed = await captureAliases([{ description: 'בי דראגסטורס', payeeName: 'BE' }]);

    expect(changed).toBe(1);
    expect(JSON.parse(readFileSync(aliasFile(), 'utf-8'))).toEqual({
      aliases: { שילב: 'Shilav', 'בי דראגסטורס': 'BE' },
    });
  });

  it('lands both entries from two concurrent captures (write lock serializes them)', async () => {
    const [c1, c2] = await Promise.all([
      captureAliases([{ description: 'בי דראגסטורס', payeeName: 'BE' }]),
      captureAliases([{ description: 'Cafe Aroma', payeeName: 'Aroma' }]),
    ]);

    expect(c1).toBe(1);
    expect(c2).toBe(1);
    expect(JSON.parse(readFileSync(aliasFile(), 'utf-8'))).toEqual({
      aliases: { 'בי דראגסטורס': 'BE', 'Cafe Aroma': 'Aroma' },
    });
  });
});

// `captureAliases` loaded the live file, got NO aliases for a file it could not read
// or parse, and wrote the new alias over everything the owner had taught the app.
describe('the live alias file is never replaced by a near-empty one', () => {
  const NOW = Date.parse('2026-06-01T12:00:00.000Z');
  const backupsDir = () => path.join(root, 'config', 'backups');
  const SET_ASIDE = 'payee-aliases.set-aside-2026-06-01T12-00-00-000Z.json';
  const NOT_JSON = '{ "aliases": { "בי דראגסטורס": "BE", } }';
  const pair = { description: 'Cafe Aroma', payeeName: 'Aroma' };

  function seedLive(content: string): void {
    mkdirSync(path.join(root, 'config'), { recursive: true });
    writeFileSync(aliasFile(), content);
  }

  it('moves a live file that is not JSON aside, byte for byte, and starts a new one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    seedLive(NOT_JSON);

    await captureAliases([pair], NOW);

    expect(readdirSync(backupsDir())).toEqual([SET_ASIDE]);
    expect(readFileSync(path.join(backupsDir(), SET_ASIDE), 'utf-8')).toBe(NOT_JSON);
    expect(JSON.parse(readFileSync(aliasFile(), 'utf-8'))).toEqual({
      aliases: { 'Cafe Aroma': 'Aroma' },
    });
  });

  // A real permission error. Root reads through the mode bits, so this cannot run as root
  // (same guard as accounts-config.test.ts).
  it.skipIf(process.getuid?.() === 0)(
    'FAILS, and leaves the live file untouched, when it is there and cannot be read',
    async () => {
      await captureAliases([pair], NOW - 1000);
      const good = readFileSync(aliasFile(), 'utf-8');
      chmodSync(aliasFile(), 0o000);

      try {
        // The old loader read this as "no aliases" and the capture wrote a one-alias file
        // over it: a rename needs no permission on the file it replaces.
        await expect(
          captureAliases([{ description: 'Roladin TLV', payeeName: 'Roladin' }], NOW)
        ).rejects.toThrow('payee-aliases.json');
      } finally {
        chmodSync(aliasFile(), 0o600);
      }

      expect(readFileSync(aliasFile(), 'utf-8')).toBe(good);
      expect(readdirSync(path.join(root, 'config'))).toEqual(['payee-aliases.json']);
    }
  );

  it('the first capture of a day keeps the aliases as they were before it', async () => {
    const yesterday = NOW - 24 * 60 * 60 * 1000;
    await captureAliases([pair], yesterday);
    const before = readFileSync(aliasFile(), 'utf-8');

    await captureAliases([{ description: 'Roladin TLV', payeeName: 'Roladin' }], NOW);

    expect(readdirSync(backupsDir())).toEqual(['payee-aliases.2026-06-01.json']);
    expect(readFileSync(path.join(backupsDir(), 'payee-aliases.2026-06-01.json'), 'utf-8')).toBe(
      before
    );
  });

  it('two copies of this module (two routes under `next dev`) do not lose each other’s alias', async () => {
    vi.resetModules();
    const one = await import('./payee-aliases-store');
    vi.resetModules();
    const other = await import('./payee-aliases-store');
    expect(one.captureAliases).not.toBe(other.captureAliases); // really two copies

    await Promise.all([
      one.captureAliases([pair], NOW),
      other.captureAliases([{ description: 'Roladin TLV', payeeName: 'Roladin' }], NOW),
    ]);

    expect(JSON.parse(readFileSync(aliasFile(), 'utf-8'))).toEqual({
      aliases: { 'Cafe Aroma': 'Aroma', 'Roladin TLV': 'Roladin' },
    });
  });
});
