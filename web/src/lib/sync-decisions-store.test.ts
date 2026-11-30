// @vitest-environment node
/**
 * Real-filesystem tests for `captureDecisions` — the sync-decisions ledger's
 * capture path never exercised the actual `data/sync-decisions.json` round trip before this:
 * every consumer mocked this module wholesale. Uses a real `mkdtempSync` root (via the
 * `@/lib/project-root` seam) and never mocks `node:fs`.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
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

import { DECISION_SCHEMA_VERSION } from '@sync/sync-decisions';
import { captureDecisions, captureIgnores, releaseIgnore } from './sync-decisions-store';

// 365 days — the ledger's DEFAULT_DECISION_MAX_AGE_MS, hardcoded per the "no re-derivation
// from production constants" rule.
const MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-06-01T12:00:00.000Z');

let root: string;

function decisionsFile(): string {
  return path.join(root, 'data', 'sync-decisions.json');
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ibs-decisions-'));
  current.root = root;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('captureDecisions', () => {
  it('writes data/sync-decisions.json with at = the ISO of the injected now', async () => {
    const count = await captureDecisions(
      [{ ynabAccountId: 'acct-1', providerKey: 'pk-1', ynabTransactionId: 'y-1' }],
      NOW
    );

    expect(count).toBe(1);
    expect(JSON.parse(readFileSync(decisionsFile(), 'utf-8'))).toEqual({
      schemaVersion: DECISION_SCHEMA_VERSION,
      decisions: [
        {
          ynabAccountId: 'acct-1',
          providerKey: 'pk-1',
          ynabTransactionId: 'y-1',
          at: '2026-06-01T12:00:00.000Z',
        },
      ],
    });
  });

  it('does not create a file for an empty input', async () => {
    const count = await captureDecisions([], NOW);

    expect(count).toBe(0);
    expect(existsSync(decisionsFile())).toBe(false);
  });

  it('a second capture for the same slot replaces it (idempotent per slot)', async () => {
    await captureDecisions(
      [{ ynabAccountId: 'acct-1', providerKey: 'pk-1', ynabTransactionId: 'y-1' }],
      NOW
    );
    const laterNow = NOW + 60_000;

    const count = await captureDecisions(
      [{ ynabAccountId: 'acct-1', providerKey: 'pk-1', ynabTransactionId: 'y-1' }],
      laterNow
    );

    expect(count).toBe(1);
    expect(JSON.parse(readFileSync(decisionsFile(), 'utf-8'))).toEqual({
      schemaVersion: DECISION_SCHEMA_VERSION,
      decisions: [
        {
          ynabAccountId: 'acct-1',
          providerKey: 'pk-1',
          ynabTransactionId: 'y-1',
          at: '2026-06-01T12:01:00.000Z',
        },
      ],
    });
  });

  it('prunes an entry older than DEFAULT_DECISION_MAX_AGE_MS relative to the injected now', async () => {
    mkdirSync(path.join(root, 'data'), { recursive: true });
    const staleAt = new Date(NOW - MAX_AGE_MS - 1000).toISOString();
    writeFileSync(
      decisionsFile(),
      JSON.stringify({
        schemaVersion: DECISION_SCHEMA_VERSION,
        decisions: [
          {
            ynabAccountId: 'acct-old',
            providerKey: 'pk-old',
            ynabTransactionId: 'y-old',
            at: staleAt,
          },
        ],
      })
    );

    await captureDecisions(
      [{ ynabAccountId: 'acct-new', providerKey: 'pk-new', ynabTransactionId: 'y-new' }],
      NOW
    );

    expect(JSON.parse(readFileSync(decisionsFile(), 'utf-8'))).toEqual({
      schemaVersion: DECISION_SCHEMA_VERSION,
      decisions: [
        {
          ynabAccountId: 'acct-new',
          providerKey: 'pk-new',
          ynabTransactionId: 'y-new',
          at: '2026-06-01T12:00:00.000Z',
        },
      ],
    });
  });

  it('keeps an entry younger than DEFAULT_DECISION_MAX_AGE_MS relative to the injected now', async () => {
    mkdirSync(path.join(root, 'data'), { recursive: true });
    const freshAt = new Date(NOW - MAX_AGE_MS + 1000).toISOString();
    writeFileSync(
      decisionsFile(),
      JSON.stringify({
        schemaVersion: DECISION_SCHEMA_VERSION,
        decisions: [
          {
            ynabAccountId: 'acct-fresh',
            providerKey: 'pk-fresh',
            ynabTransactionId: 'y-fresh',
            at: freshAt,
          },
        ],
      })
    );

    await captureDecisions(
      [{ ynabAccountId: 'acct-new', providerKey: 'pk-new', ynabTransactionId: 'y-new' }],
      NOW
    );

    const parsed = JSON.parse(readFileSync(decisionsFile(), 'utf-8')) as {
      decisions: Array<{ ynabTransactionId: string }>;
    };
    expect(parsed.decisions.map((d) => d.ynabTransactionId).sort()).toEqual(['y-fresh', 'y-new']);
  });

  it('writes the ledger 2-space pretty-printed (the documented escape-hatch contract)', async () => {
    await captureDecisions(
      [{ ynabAccountId: 'acct-1', providerKey: 'pk-1', ynabTransactionId: 'y-1' }],
      NOW
    );

    const raw = readFileSync(decisionsFile(), 'utf-8');
    expect(raw).toBe(
      '{\n' +
        `  "schemaVersion": ${DECISION_SCHEMA_VERSION},\n` +
        '  "decisions": [\n' +
        '    {\n' +
        '      "ynabAccountId": "acct-1",\n' +
        '      "providerKey": "pk-1",\n' +
        '      "ynabTransactionId": "y-1",\n' +
        '      "at": "2026-06-01T12:00:00.000Z"\n' +
        '    }\n' +
        '  ]\n' +
        '}'
    );
  });
});

describe('captureIgnores / releaseIgnore (Skip = Ignore)', () => {
  const readLedger = () =>
    JSON.parse(readFileSync(decisionsFile(), 'utf-8')) as {
      decisions: unknown[];
      ignored?: Array<{ providerKey: string }>;
    };

  const fee = {
    ynabAccountId: 'acct-7103',
    providerKey: '30000000799|2026-09-06',
    bankAmount: 0,
    description: 'דמי כרטיס',
  };

  it('records ignores beside existing reconciliations, stamped with the injected now', async () => {
    await captureDecisions(
      [{ ynabAccountId: 'acct-1', providerKey: 'pk-1', ynabTransactionId: 'y-1' }],
      NOW
    );
    expect(await captureIgnores([fee], NOW)).toBe(1);

    const parsed = readLedger();
    expect(parsed.decisions).toHaveLength(1);
    expect(parsed.ignored).toEqual([{ ...fee, at: '2026-06-01T12:00:00.000Z' }]);
  });

  it('does not create a file for an empty input', async () => {
    expect(await captureIgnores([], NOW)).toBe(0);
    expect(existsSync(decisionsFile())).toBe(false);
  });

  it('keeps ignores when a later reconciliation capture rewrites the file', async () => {
    await captureIgnores([fee], NOW);
    await captureDecisions(
      [{ ynabAccountId: 'acct-1', providerKey: 'pk-1', ynabTransactionId: 'y-1' }],
      NOW
    );
    expect(readLedger().ignored).toHaveLength(1);
  });

  it('releaseIgnore removes exactly that entry and reports whether it existed', async () => {
    const other = { ...fee, providerKey: 'other|2026-09-07' };
    await captureIgnores([fee, other], NOW);

    expect(await releaseIgnore(fee)).toBe(true);
    expect(await releaseIgnore(fee)).toBe(false);
    expect(readLedger().ignored?.map((e) => e.providerKey)).toEqual(['other|2026-09-07']);
  });
});

// Every writer here loaded the ledger, got an EMPTY store for a file it could not
// read or parse, and wrote that over the only copy. The ledger's ignores exist nowhere else.
describe('the ledger on disk is never replaced by an empty one', () => {
  const backupsDir = () => path.join(root, 'data', 'backups');
  const SET_ASIDE = 'sync-decisions.set-aside-2026-06-01T12-00-00-000Z.json';
  const NOT_JSON = '{ "schemaVersion": 3, "decisions": [ { "providerKey": "a|2026-05-01", ] }';
  const draft = { ynabAccountId: 'acct-1', providerKey: 'pk-1', ynabTransactionId: 'y-1' };
  const ignore = { ynabAccountId: 'acct-1', providerKey: 'pk-9', bankAmount: -1000 };

  function seedLedger(content: string): void {
    mkdirSync(path.join(root, 'data'), { recursive: true });
    writeFileSync(decisionsFile(), content);
  }

  it.each([
    ['captureDecisions', () => captureDecisions([draft], NOW)],
    ['captureIgnores', () => captureIgnores([ignore], NOW)],
  ])('%s moves a ledger that is not JSON aside, byte for byte', async (_name, write) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    seedLedger(NOT_JSON);

    await write();

    expect(readdirSync(backupsDir())).toEqual([SET_ASIDE]);
    expect(readFileSync(path.join(backupsDir(), SET_ASIDE), 'utf-8')).toBe(NOT_JSON);
  });

  it('releaseIgnore finds nothing in a ledger that is not JSON, and leaves the file where it is', async () => {
    seedLedger(NOT_JSON);

    expect(await releaseIgnore(ignore, NOW)).toBe(false);

    // It has nothing to write, so nothing threatens the file.
    expect(readFileSync(decisionsFile(), 'utf-8')).toBe(NOT_JSON);
    expect(readdirSync(path.join(root, 'data'))).toEqual(['sync-decisions.json']);
  });

  it('a capture after that starts a new ledger holding the new decision', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    seedLedger(NOT_JSON);

    await captureDecisions([draft], NOW);

    const ledger = JSON.parse(readFileSync(decisionsFile(), 'utf-8')) as {
      decisions: Array<{ providerKey: string }>;
    };
    expect(ledger.decisions.map((d) => d.providerKey)).toEqual(['pk-1']);
  });

  // A real permission error. Root reads through the mode bits, so this cannot run as root
  // (same guard as accounts-config.test.ts).
  it.skipIf(process.getuid?.() === 0)(
    'a capture FAILS, and the ledger is untouched, when it is there and cannot be read',
    async () => {
      await captureDecisions([draft], NOW - 1000);
      const good = readFileSync(decisionsFile(), 'utf-8');
      chmodSync(decisionsFile(), 0o000);

      try {
        // The old loader read this as "no ledger" and the capture wrote a one-entry file
        // over it: a rename needs no permission on the file it replaces.
        await expect(
          captureDecisions([{ ...draft, providerKey: 'pk-2', ynabTransactionId: 'y-2' }], NOW)
        ).rejects.toThrow('sync-decisions.json');
      } finally {
        chmodSync(decisionsFile(), 0o600);
      }

      expect(readFileSync(decisionsFile(), 'utf-8')).toBe(good);
      expect(readdirSync(path.join(root, 'data'))).toEqual(['sync-decisions.json']);
    }
  );

  // Each writer hands ITS time to the write: the snapshot is named for the injected day
  // (1 June), not for the day the test happens to run on.
  it.each([
    [
      'captureDecisions',
      () => captureDecisions([{ ...draft, providerKey: 'pk-2', ynabTransactionId: 'y-2' }], NOW),
    ],
    ['captureIgnores', () => captureIgnores([{ ...ignore, providerKey: 'pk-8' }], NOW)],
    ['releaseIgnore', () => releaseIgnore(ignore, NOW)],
  ])('the first %s of a day keeps the ledger as it was before it', async (_name, write) => {
    const yesterday = NOW - 24 * 60 * 60 * 1000;
    await captureDecisions([draft], yesterday);
    await captureIgnores([ignore], yesterday);
    const before = readFileSync(decisionsFile(), 'utf-8');

    await write();

    expect(readFileSync(decisionsFile(), 'utf-8')).not.toBe(before); // it did write
    // Yesterday's two seeding writes left yesterday's snapshot; today's is the new one.
    expect(readdirSync(backupsDir()).sort()).toEqual([
      'sync-decisions.2026-05-31.json',
      'sync-decisions.2026-06-01.json',
    ]);
    expect(readFileSync(path.join(backupsDir(), 'sync-decisions.2026-06-01.json'), 'utf-8')).toBe(
      before
    );
  });

  it('two copies of this module (two routes under `next dev`) do not lose each other’s capture', async () => {
    vi.resetModules();
    const importRoute = await import('./sync-decisions-store');
    vi.resetModules();
    const closeRoute = await import('./sync-decisions-store');
    expect(importRoute.captureDecisions).not.toBe(closeRoute.captureDecisions); // really two copies

    await Promise.all([
      importRoute.captureDecisions([draft], NOW),
      closeRoute.captureDecisions(
        [{ ...draft, providerKey: 'pk-2', ynabTransactionId: 'y-2' }],
        NOW
      ),
    ]);

    const ledger = JSON.parse(readFileSync(decisionsFile(), 'utf-8')) as {
      decisions: Array<{ providerKey: string }>;
    };
    // With a lock per copy, both read the ledger before either wrote, and the second write
    // dropped the first one's decision.
    expect(ledger.decisions.map((d) => d.providerKey).sort()).toEqual(['pk-1', 'pk-2']);
  });
});
