import { describe, it, expect } from '@jest/globals';
import {
  collectSyncNotifications,
  formatProviderNames,
  providerLabel,
  type SyncNotification,
} from './notifications.js';
import { accountProgress as account, jobState as job } from './test-support/index.js';
import type { JobState } from './sync-events.js';

describe('providerLabel & formatProviderNames', () => {
  it('maps raw provider strings to human labels and deduplicates', () => {
    expect(providerLabel('hapoalim')).toBe('Bank Hapoalim');
    expect(providerLabel('visaCal')).toBe('Visa Cal');
    expect(providerLabel('oneZero')).toBe('One Zero');
    expect(providerLabel('isracard')).toBe('Isracard');
    expect(providerLabel('amex')).toBe('Amex');
    expect(providerLabel('max')).toBe('Max');
    expect(providerLabel('unknown-bank')).toBe('a bank');
    expect(formatProviderNames(['hapoalim', 'hapoalim', 'max'])).toBe('Bank Hapoalim, Max');
  });
});

describe('collectSyncNotifications', () => {
  describe('sign-in waiting for a person', () => {
    it('does not emit when an interactive provider only enters connect', () => {
      const prev = job({ accounts: [account({ provider: 'hapoalim', phase: 'queued' })] });
      const next = job({ accounts: [account({ provider: 'hapoalim', phase: 'connect' })] });
      expect(collectSyncNotifications(prev, next)).toEqual([]);
    });

    it('emits sign-in-waiting when an interactive provider marks signInWaiting', () => {
      const prev = job({ accounts: [account({ provider: 'hapoalim', phase: 'fetch' })] });
      const next = job({
        accounts: [account({ provider: 'hapoalim', phase: 'fetch', signInWaiting: true })],
      });

      expect(collectSyncNotifications(prev, next)).toEqual([
        {
          id: 'job-1:sign-in:0',
          kind: 'sign-in-waiting',
          title: 'Sign-in waiting',
          body: 'Bank Hapoalim is waiting for you in the browser window.',
          href: '/sync?job=job-1',
        },
      ]);
    });

    it('keeps same-provider tags distinct when accounts start waiting on separate ticks', () => {
      const first = account({ accountId: '12-345-67890', provider: 'hapoalim', phase: 'fetch' });
      const second = account({ accountId: '99887766', provider: 'hapoalim', phase: 'fetch' });
      const start = job({ accounts: [first, second] });
      const one = job({ accounts: [{ ...first, signInWaiting: true }, second] });
      const both = job({ accounts: one.accounts.map((a) => ({ ...a, signInWaiting: true })) });

      expect(collectSyncNotifications(start, one).map((note) => note.id)).toEqual([
        'job-1:sign-in:0',
      ]);
      expect(collectSyncNotifications(one, both).map((note) => note.id)).toEqual([
        'job-1:sign-in:1',
      ]);
    });

    it('emits for isracard and amex, includes kind=check on checks, and ignores headless or repeat ticks', () => {
      const prev = job({
        kind: 'check',
        accounts: [
          account({ accountId: 'a1', provider: 'isracard', phase: 'fetch' }),
          account({ accountId: 'a2', provider: 'amex', phase: 'fetch', signInWaiting: true }),
          account({ accountId: 'a3', provider: 'max', phase: 'fetch' }),
          account({ accountId: 'a4', provider: 'visaCal', phase: 'fetch' }),
          account({ accountId: 'a5', provider: 'oneZero', phase: 'fetch' }),
        ],
      });
      const next = job({
        kind: 'check',
        accounts: [
          account({ accountId: 'a1', provider: 'isracard', phase: 'fetch', signInWaiting: true }),
          account({ accountId: 'a2', provider: 'amex', phase: 'fetch', signInWaiting: true }),
          account({ accountId: 'a3', provider: 'max', phase: 'fetch', signInWaiting: true }),
          account({ accountId: 'a4', provider: 'visaCal', phase: 'fetch', signInWaiting: true }),
          account({ accountId: 'a5', provider: 'oneZero', phase: 'fetch', signInWaiting: true }),
        ],
      });

      const notes = collectSyncNotifications(prev, next);
      expect(notes).toHaveLength(1);
      expect(notes[0]?.body).toBe('Isracard is waiting for you in the browser window.');
      expect(notes[0]?.href).toBe('/sync?kind=check&job=job-1');
    });

    it('emits a second sign-in-waiting notification when a second window stalls after the first settles', () => {
      const s0 = job({
        accounts: [account({ accountId: 'a1', provider: 'isracard', phase: 'fetch' })],
      });
      const s1 = job({
        accounts: [
          account({ accountId: 'a1', provider: 'isracard', phase: 'fetch', signInWaiting: true }),
        ],
      });
      expect(collectSyncNotifications(s0, s1)).toHaveLength(1);

      // First sign-in settles (e.g. LOGIN_SUCCESS or waiting pause before next window).
      const s2 = job({
        accounts: [account({ accountId: 'a1', provider: 'isracard', phase: 'waiting' })],
      });
      expect(collectSyncNotifications(s1, s2)).toEqual([]);

      // Second window stalls in sign-in.
      const s3 = job({
        accounts: [
          account({ accountId: 'a1', provider: 'isracard', phase: 'fetch', signInWaiting: true }),
        ],
      });
      const secondNotes = collectSyncNotifications(s2, s3);
      expect(secondNotes).toHaveLength(1);
      expect(secondNotes[0]?.body).toBe('Isracard is waiting for you in the browser window.');
    });
  });

  describe('sync finished with N rows to review', () => {
    it('emits review-waiting counting new rows when pending is 0', () => {
      const prev = job({
        status: 'running',
        accounts: [account({ accountId: 'a1', provider: 'hapoalim', phase: 'categorize' })],
      });
      const next = job({
        status: 'done',
        accounts: [
          account({ accountId: 'a1', provider: 'hapoalim', phase: 'done', neu: 10, pending: 0 }),
        ],
      });

      expect(collectSyncNotifications(prev, next)).toEqual([
        {
          id: 'job-1:review',
          kind: 'review-waiting',
          title: 'Sync finished',
          body: '10 transactions waiting to review (Bank Hapoalim).',
          href: '/review?accounts=a1',
        },
      ]);
    });

    it('emits review-waiting with combined neu + pending count, provider names, and /review link', () => {
      const prev = job({
        status: 'running',
        accounts: [
          account({ accountId: 'a1', provider: 'hapoalim', phase: 'categorize' }),
          account({ accountId: 'a2', provider: 'max', phase: 'categorize' }),
          account({ accountId: 'a3', provider: 'visaCal', phase: 'done', neu: 0, pending: 0 }),
        ],
      });
      const next = job({
        status: 'done',
        accounts: [
          account({ accountId: 'a1', provider: 'hapoalim', phase: 'done', neu: 10, pending: 2 }),
          account({ accountId: 'a2', provider: 'max', phase: 'done', neu: 0, pending: 3 }),
          account({ accountId: 'a3', provider: 'visaCal', phase: 'done', neu: 0, pending: 0 }),
        ],
      });

      expect(collectSyncNotifications(prev, next)).toEqual([
        {
          id: 'job-1:review',
          kind: 'review-waiting',
          title: 'Sync finished',
          body: '15 transactions waiting to review (Bank Hapoalim, Max).',
          href: '/review?accounts=a1,a2',
        },
      ]);
    });

    const partly = account({
      accountId: 'a1',
      provider: 'visaCal',
      phase: 'error',
      neu: 4,
      pending: 1,
      sessionId: 's1',
      missingWindows: [{ start: '2026-02-01', end: '2026-05-31' }],
    });
    const texts = (accounts: JobState['accounts']): string[] =>
      collectSyncNotifications(job(), job({ status: 'done', accounts })).map(
        ({ title, body }) => `${title}: ${body}`
      );

    it('says a partly synced account is one, and counts the rows it saved', () => {
      expect(texts([partly])).toEqual([
        'Partly synced: 1 account partly synced (Visa Cal).',
        'Sync finished: 5 transactions waiting to review (Visa Cal).',
      ]);
    });

    it('tells a partly synced account from one that failed', () => {
      const failed = account({ accountId: 'a2', provider: 'max', phase: 'error', neu: 9 });
      expect(texts([partly, failed])).toEqual([
        'Sync failed: 1 account failed (Max), 1 account partly synced (Visa Cal).',
        'Sync finished: 5 transactions waiting to review (Visa Cal).',
      ]);
    });

    it('uses singular when 1 transaction is waiting', () => {
      const prev = job({ status: 'running', accounts: [account({ phase: 'categorize' })] });
      const next = job({
        status: 'done',
        accounts: [
          account({ accountId: 'a1', provider: 'max', phase: 'done', neu: 1, pending: 0 }),
        ],
      });
      const notes = collectSyncNotifications(prev, next);
      expect(notes[0]?.body).toBe('1 transaction waiting to review (Max).');
    });

    it('emits nothing when neu and pending are 0, for balance checks, or when cancelled', () => {
      const running = job({ status: 'running', accounts: [account({ phase: 'match' })] });
      expect(
        collectSyncNotifications(
          running,
          job({ status: 'done', accounts: [account({ phase: 'done', neu: 0, pending: 0 })] })
        )
      ).toEqual([]);
      expect(
        collectSyncNotifications(
          running,
          job({
            kind: 'check',
            status: 'done',
            accounts: [account({ phase: 'done', neu: 3, pending: 4 })],
          })
        )
      ).toEqual([]);
      expect(
        collectSyncNotifications(
          running,
          job({ status: 'cancelled', accounts: [account({ phase: 'error' })] })
        )
      ).toEqual([]);
    });
  });

  describe('sync failed', () => {
    it('emits sync-failed when accounts error, pointing to /sync?job=...', () => {
      const prev = job({
        status: 'running',
        accounts: [account({ accountId: 'a1', provider: 'visaCal', phase: 'fetch' })],
      });
      const next = job({
        status: 'done',
        accounts: [
          account({
            accountId: 'a1',
            provider: 'visaCal',
            phase: 'error',
            error: { type: 'auth', message: 'Wrong password for account 998877' },
          }),
        ],
      });

      expect(collectSyncNotifications(prev, next)).toEqual([
        {
          id: 'job-1:failed',
          kind: 'sync-failed',
          title: 'Sync failed',
          body: '1 account failed (Visa Cal).',
          href: '/sync?job=job-1',
        },
      ]);
    });

    it('emits sync-failed on a job-level error even with no accounts', () => {
      const prev = job({ status: 'running', accounts: [] });
      const next = job({
        status: 'error',
        accounts: [],
        error: { type: 'config', message: 'Payee Café Aroma -42.50 ILS' },
      });

      expect(collectSyncNotifications(prev, next)).toEqual([
        {
          id: 'job-1:failed',
          kind: 'sync-failed',
          title: 'Sync failed',
          body: 'Sync could not finish.',
          href: '/sync?job=job-1',
        },
      ]);
    });
  });

  describe('AC-2: notification text holds no payee, amount, account number or memo', () => {
    it('keeps private data out of browser tags, titles and bodies for all three events', () => {
      const sensitive = [
        'Supermarket Shufersal',
        '12-345-67890',
        '99887766',
        '-145.90',
        '145.90',
        '₪145.90',
        'Groceries memo note',
        'Alex Checking',
      ];
      const states: Array<[JobState, JobState]> = [
        [
          job({
            status: 'running',
            accounts: [
              account({
                accountId: '12-345-67890',
                name: 'Alex Checking 12-345-67890',
                provider: 'hapoalim',
                phase: 'queued',
              }),
            ],
          }),
          job({
            status: 'running',
            accounts: [
              account({
                accountId: '12-345-67890',
                name: 'Alex Checking 12-345-67890',
                provider: 'hapoalim',
                phase: 'fetch',
                signInWaiting: true,
              }),
            ],
          }),
        ],
        [
          job({
            status: 'running',
            accounts: [
              account({
                accountId: '99887766',
                name: 'Alex Checking 12-345-67890',
                provider: 'max',
                phase: 'categorize',
              }),
            ],
          }),
          job({
            status: 'done',
            accounts: [
              account({
                accountId: '99887766',
                name: 'Alex Checking 12-345-67890',
                provider: 'max',
                phase: 'done',
                neu: 5,
                pending: 2,
              }),
            ],
          }),
        ],
        [
          job({
            status: 'running',
            accounts: [
              account({
                accountId: '99887766',
                name: 'Alex Checking 12-345-67890',
                provider: 'visaCal',
                phase: 'fetch',
              }),
            ],
          }),
          job({
            status: 'error',
            accounts: [
              account({
                accountId: '99887766',
                name: 'Alex Checking 12-345-67890',
                provider: 'visaCal',
                phase: 'error',
                error: {
                  type: 'unknown',
                  message: 'Supermarket Shufersal -145.90 ₪145.90 Groceries memo note 99887766',
                },
              }),
            ],
            error: {
              type: 'unknown',
              message: 'Supermarket Shufersal -145.90 Groceries memo note 12-345-67890',
            },
          }),
        ],
      ];

      const emitted: SyncNotification[] = states.flatMap(([prev, next]) =>
        collectSyncNotifications(prev, next)
      );
      expect(emitted.map(({ title, body }) => ({ title, body }))).toEqual([
        {
          title: 'Sign-in waiting',
          body: 'Bank Hapoalim is waiting for you in the browser window.',
        },
        { title: 'Sync finished', body: '7 transactions waiting to review (Max).' },
        { title: 'Sync failed', body: '1 account failed (Visa Cal).' },
      ]);
      for (const note of emitted) {
        const text = `${note.id} ${note.title} ${note.body}`;
        for (const token of sensitive) {
          expect(text).not.toContain(token);
        }
      }
    });
  });
});
