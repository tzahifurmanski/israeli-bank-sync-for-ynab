import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newestMtimeMs, newestMtimeInDir, buildIdMtimeMs, treeContains } from './fs-scan.js';

function touch(path: string, mtimeMs: number): void {
  const date = new Date(mtimeMs);
  utimesSync(path, date, date);
}

/**
 * On Linux/ext4 a millisecond mtime set via `utimesSync` round-trips through
 * nanosecond storage + float64 conversion and can come back up to ~1ms short
 * (observed in CI: 1700000000123 -> 1700000000122.999) — macOS/APFS
 * round-trips exactly, which is why a plain `toBe` isn't portable here.
 */
function expectMtimeCloseTo(actual: number, expected: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);
}

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fs-scan-test-'));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('newestMtimeMs', () => {
  it('returns 0 for a path that does not exist', () => {
    expect(newestMtimeMs(join(base, 'does-not-exist'))).toBe(0);
  });

  it('returns the exact mtime of a single file', () => {
    const filePath = join(base, 'file.txt');
    writeFileSync(filePath, 'hello');
    const mtimeMs = 1700000000123;
    touch(filePath, mtimeMs);
    expectMtimeCloseTo(newestMtimeMs(filePath), mtimeMs);
  });

  it('returns the newest mtime found in a nested directory', () => {
    const topFile = join(base, 'top.txt');
    writeFileSync(topFile, 'top');
    touch(topFile, 1000);

    const subDir = join(base, 'sub');
    mkdirSync(subDir);
    const deepFile = join(subDir, 'deep.txt');
    writeFileSync(deepFile, 'deep');
    touch(deepFile, 5000);

    expectMtimeCloseTo(newestMtimeMs(base), 5000);
  });

  it('skips node_modules and .next subdirs, ignoring newer files inside them', () => {
    const keepFile = join(base, 'keep.txt');
    writeFileSync(keepFile, 'keep');
    touch(keepFile, 1000);

    const nodeModules = join(base, 'node_modules');
    mkdirSync(nodeModules);
    const nmFile = join(nodeModules, 'newer.txt');
    writeFileSync(nmFile, 'newer');
    touch(nmFile, 9000);

    const dotNext = join(base, '.next');
    mkdirSync(dotNext);
    const dotNextFile = join(dotNext, 'newer2.txt');
    writeFileSync(dotNextFile, 'newer2');
    touch(dotNextFile, 9000);

    expectMtimeCloseTo(newestMtimeMs(base), 1000);
  });

  it('tolerates a dangling symlink without throwing, contributing nothing', () => {
    const keepFile = join(base, 'keep.txt');
    writeFileSync(keepFile, 'keep');
    touch(keepFile, 1000);

    const brokenLink = join(base, 'broken');
    symlinkSync(join(base, 'does-not-exist-target'), brokenLink);

    expect(() => newestMtimeMs(base)).not.toThrow();
    expectMtimeCloseTo(newestMtimeMs(base), 1000);
  });

  it('does not infinitely recurse through a symlink pointing at an ancestor directory', () => {
    const childDir = join(base, 'child');
    mkdirSync(childDir);
    const loopLink = join(childDir, 'loop');
    symlinkSync(base, loopLink);

    // Set base's own mtime AFTER creating the symlink so it isn't bumped by
    // the write inside `child` (which only touches child's mtime, not base's).
    const baseMtimeMs = 4242000;
    touch(base, baseMtimeMs);

    expect(() => newestMtimeMs(base)).not.toThrow();
    // The symlink is stat-ed once (following it to `base`'s own mtime) but
    // never recursed into, since dirent.isDirectory() is false for a symlink.
    expectMtimeCloseTo(newestMtimeMs(base), baseMtimeMs);
  });
});

describe('newestMtimeInDir', () => {
  it('returns 0 for an empty directory', () => {
    expect(newestMtimeInDir(base)).toBe(0);
  });
});

describe('buildIdMtimeMs', () => {
  it('returns null when web/.next/BUILD_ID does not exist', () => {
    expect(buildIdMtimeMs(base)).toBeNull();
  });

  it("returns BUILD_ID's mtime when it exists", () => {
    const nextDir = join(base, '.next');
    mkdirSync(nextDir);
    const buildIdPath = join(nextDir, 'BUILD_ID');
    writeFileSync(buildIdPath, 'abc123');
    const mtimeMs = 1650000000456;
    touch(buildIdPath, mtimeMs);
    expectMtimeCloseTo(buildIdMtimeMs(base)!, mtimeMs);
  });
});

describe('treeContains', () => {
  it('finds a string in a .js file anywhere under the directory', () => {
    mkdirSync(join(base, 'server', 'chunks'), { recursive: true });
    writeFileSync(join(base, 'server', 'chunks', '1.js'), 'x="ynab-sync-demo-mode:supported:v1"');
    expect(treeContains(base, 'ynab-sync-demo-mode:supported:v1')).toBe(true);
    expect(treeContains(base, 'something-else')).toBe(false);
  });

  it('reads only .js files, and a missing directory contains nothing', () => {
    writeFileSync(join(base, 'notes.txt'), 'needle');
    expect(treeContains(base, 'needle')).toBe(false);
    expect(treeContains(join(base, 'missing'), 'needle')).toBe(false);
  });

  it('does not follow a symlinked directory', () => {
    const outside = mkdtempSync(join(tmpdir(), 'fs-scan-outside-'));
    try {
      writeFileSync(join(outside, 'a.js'), 'needle');
      symlinkSync(outside, join(base, 'link'));
      expect(treeContains(base, 'needle')).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
