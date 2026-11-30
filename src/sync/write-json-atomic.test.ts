import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from './write-json-atomic.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'ibs-atomic-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('writeJsonAtomic', () => {
  it('writes pretty-printed JSON, creating the directory, and leaves no temp file behind', async () => {
    const filePath = path.join(dir, 'nested', 'doc.json');
    await writeJsonAtomic(filePath, { a: 1, b: ['x'] });

    expect(await readFile(filePath, 'utf-8')).toBe(JSON.stringify({ a: 1, b: ['x'] }, null, 2));
    expect(await readdir(path.dirname(filePath))).toEqual(['doc.json']);
  });

  it('creates the file owner-only (0600) — it holds personal financial data', async () => {
    const filePath = path.join(dir, 'doc.json');
    await writeJsonAtomic(filePath, { a: 1 });
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
  });

  it('a failed write leaves the previous document intact and no temp file', async () => {
    const filePath = path.join(dir, 'doc.json');
    await writeFile(filePath, '{"previous":true}', 'utf-8');

    // BigInt has no JSON representation — JSON.stringify throws.
    await expect(writeJsonAtomic(filePath, { big: 1n })).rejects.toThrow();

    expect(await readFile(filePath, 'utf-8')).toBe('{"previous":true}');
    expect(await readdir(dir)).toEqual(['doc.json']);
  });

  // The race the first e2e CI run hit: a reader overlapping a plain `writeFile` saw a
  // truncated file. With write-then-rename every read is a complete document. The document
  // is ~1 MB so a truncate-then-write would have a real window for the reader to fall into
  // (the plain-writeFile version fails this with "Unterminated string in JSON at position …").
  it('a reader overlapping the write never sees a partial document', async () => {
    const filePath = path.join(dir, 'doc.json');
    const doc = { rows: Array.from({ length: 2500 }, (_, i) => ({ i, pad: 'x'.repeat(400) })) };
    await writeJsonAtomic(filePath, doc);

    const reader = (async () => {
      for (let i = 0; i < 100; i++) JSON.parse(await readFile(filePath, 'utf-8'));
    })();
    const writer = (async () => {
      for (let i = 0; i < 10; i++) await writeJsonAtomic(filePath, { ...doc, version: i });
    })();
    await Promise.all([reader, writer]);
  });
});
