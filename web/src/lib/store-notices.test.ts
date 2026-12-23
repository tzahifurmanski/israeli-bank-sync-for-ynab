import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { StoreNotice } from '@sync/types';

// An empty root stands for one that cannot be resolved: the real `getProjectRoot` throws then.
const current = vi.hoisted(() => ({ root: '/srv/israeli-bank-sync-for-ynab' }));
vi.mock('./project-root', () => ({
  getProjectRoot: () => {
    if (!current.root) throw new Error('no project root');
    return current.root;
  },
}));

import { captureWithNotices, relativeToProjectRoot } from './store-notices';

beforeEach(() => {
  current.root = '/srv/israeli-bank-sync-for-ynab';
});
afterEach(() => vi.restoreAllMocks());

const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

describe('relativeToProjectRoot', () => {
  it('names a file under the root by its path from the root, with forward slashes', () => {
    expect(
      relativeToProjectRoot(
        '/srv/israeli-bank-sync-for-ynab/data/backups/sync-decisions.set-aside-x.json',
        '/srv/israeli-bank-sync-for-ynab'
      )
    ).toBe('data/backups/sync-decisions.set-aside-x.json');
  });

  it('never gives an absolute path or one that climbs out of the root: the file name only', () => {
    expect(
      relativeToProjectRoot('/elsewhere/backups/copy.json', '/srv/israeli-bank-sync-for-ynab')
    ).toBe('copy.json');
    expect(
      relativeToProjectRoot('/srv/israeli-bank-sync-for-ynab', '/srv/israeli-bank-sync-for-ynab')
    ).toBe('israeli-bank-sync-for-ynab');
  });
});

describe('captureWithNotices', () => {
  it('resolves with what the capture returned, and adds nothing when there is nothing to say', async () => {
    const notices: StoreNotice[] = [];

    expect(
      await captureWithNotices(
        'ledger',
        notices,
        { msg: '[t] failed', sessionId: 's1' },
        async () => 3
      )
    ).toBe(3);
    expect(notices).toEqual([]);
  });

  it('turns each copy the write kept aside into a notice with its path from the project root', async () => {
    const notices: StoreNotice[] = [];

    await captureWithNotices(
      'aliases',
      notices,
      { msg: '[t] failed', sessionId: 's1' },
      async (onKept) => {
        onKept({
          kind: 'set-aside',
          path: '/srv/israeli-bank-sync-for-ynab/config/backups/payee-aliases.set-aside-x.json',
        });
        onKept({
          kind: 'before-drop',
          path: '/srv/israeli-bank-sync-for-ynab/config/backups/payee-aliases.before-drop-y.json',
        });
        return 1;
      }
    );

    expect(notices).toEqual([
      {
        store: 'aliases',
        kind: 'set-aside',
        keptPath: 'config/backups/payee-aliases.set-aside-x.json',
      },
      {
        store: 'aliases',
        kind: 'before-drop',
        keptPath: 'config/backups/payee-aliases.before-drop-y.json',
      },
    ]);
    expect(JSON.stringify(notices)).not.toContain('/srv/');
  });

  it('turns a failure into one capture-failed notice per store, logs it, and never throws', async () => {
    const error = quiet();
    const notices: StoreNotice[] = [];
    const fail = async (): Promise<number> => {
      throw new Error(
        'EACCES: permission denied, open /srv/israeli-bank-sync-for-ynab/data/sync-decisions.json'
      );
    };

    expect(
      await captureWithNotices(
        'ledger',
        notices,
        { msg: '[t] decisions failed', sessionId: 's1' },
        fail
      )
    ).toBe(undefined);
    expect(
      await captureWithNotices(
        'ledger',
        notices,
        { msg: '[t] ignores failed', sessionId: 's1' },
        fail
      )
    ).toBe(undefined);

    expect(notices).toEqual([{ store: 'ledger', kind: 'capture-failed' }]);
    const logged = error.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('[t] decisions failed');
    expect(logged).toContain('[t] ignores failed');
    // The notice carries no part of the error: the log has it, the browser does not.
    expect(JSON.stringify(notices)).not.toContain('EACCES');
  });

  it('keeps a set-aside notice when the write after the move then fails', async () => {
    quiet();
    const notices: StoreNotice[] = [];

    await captureWithNotices(
      'ledger',
      notices,
      { msg: '[t] failed', sessionId: 's1' },
      async (onKept) => {
        onKept({
          kind: 'set-aside',
          path: '/srv/israeli-bank-sync-for-ynab/data/backups/sync-decisions.s.json',
        });
        throw new Error('ENOSPC');
      }
    );

    expect(notices).toEqual([
      { store: 'ledger', kind: 'set-aside', keptPath: 'data/backups/sync-decisions.s.json' },
      { store: 'ledger', kind: 'capture-failed' },
    ]);
  });

  it('falls back to the file name when the project root cannot be resolved', async () => {
    const notices: StoreNotice[] = [];
    current.root = '';

    await captureWithNotices(
      'ledger',
      notices,
      { msg: '[t] failed', sessionId: 's1' },
      async (onKept) => {
        onKept({
          kind: 'before-drop',
          path: '/srv/israeli-bank-sync-for-ynab/data/backups/sync-decisions.b.json',
        });
        return 1;
      }
    );

    expect(notices[0]?.keptPath).toBe('sync-decisions.b.json');
  });
});
