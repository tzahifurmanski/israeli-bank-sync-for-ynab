import { describe, it, expect } from '@jest/globals';
import {
  collectSyncNotifications,
  formatProviderNames,
  providerLabel,
  type SyncNotification,
} from './notifications.js';
import type { AccountProgress, JobState } from './sync-events.js';

function account(overrides: Partial<AccountProgress> = {}): AccountProgress {
  return {
    accountId: 'acc-1',
    name: 'Alex Checking 12-345-67890',
    provider: 'hapoalim',
    phase: 'queued',
    fetched: 0,
    ...overrides,
  };
}

function job(overrides: Partial<JobState> = {}): JobState {
  return {
    jobId: 'job-1',
    status: 'running',
    accounts: [account()],
    ...overrides,
  };
}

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
    it('emits sign-in-waiting when an interactive provider enters connect', () => {
      const prev = job({ accounts: [account({ provider: 'hapoalim', phase: 'queued' })] });
      const next = job({ accounts: [account({ provider: 'hapoalim', phase: 'connect' })] });

      expect(collectSyncNotifications(prev, next)).toEqual([
        {
          id: 'job-1:sign-in:acc-1',
          kind: 'sign-in-waiting',
          title: 'Sign-in waiting',
          body: 'Bank Hapoalim is waiting for you in the browser window.',
          href: '/sync',
        },
      ]);
    });

    it('emits for isracard and amex, but not for headless providers or repeat connect ticks', () => {
      const prev = job({
        accounts: [
          account({ accountId: 'a1', provider: 'isracard', phase: 'waiting' }),
          account({ accountId: 'a2', provider: 'amex', phase: 'connect' }),
          account({ accountId: 'a3', provider: 'max', phase: 'queued' }),
          account({ accountId: 'a4', provider: 'visaCal', phase: 'queued' }),
          account({ accountId: 'a5', provider: 'oneZero', phase: 'queued' }),
        ],
      });
      const next = job({
        accounts: [
          account({ accountId: 'a1', provider: 'isracard', phase: 'connect' }),
          account({ accountId: 'a2', provider: 'amex', phase: 'connect' }),
          account({ accountId: 'a3', provider: 'max', phase: 'connect' }),
          account({ accountId: 'a4', provider: 'visaCal', phase: 'connect' }),
          account({ accountId: 'a5', provider: 'oneZero', phase: 'connect' }),
        ],
      });

      const notes = collectSyncNotifications(prev, next);
      expect(notes).toHaveLength(1);
      expect(notes[0]?.body).toBe('Isracard is waiting for you in the browser window.');
      expect(notes[0]?.href).toBe('/sync');
    });
  });

  describe('sync finished with N rows to review', () => {
    it('emits review-waiting with total pending count, provider names, and /review link', () => {
      const prev = job({
        status: 'running',
        accounts: [
          account({ accountId: 'a1', provider: 'hapoalim', phase: 'categorize' }),
          account({ accountId: 'a2', provider: 'max', phase: 'categorize' }),
          account({ accountId: 'a3', provider: 'visaCal', phase: 'done', pending: 0 }),
        ],
      });
      const next = job({
        status: 'done',
        accounts: [
          account({ accountId: 'a1', provider: 'hapoalim', phase: 'done', pending: 3 }),
          account({ accountId: 'a2', provider: 'max', phase: 'done', pending: 2 }),
          account({ accountId: 'a3', provider: 'visaCal', phase: 'done', pending: 0 }),
        ],
      });

      expect(collectSyncNotifications(prev, next)).toEqual([
        {
          id: 'job-1:review',
          kind: 'review-waiting',
          title: 'Sync finished',
          body: '5 transactions waiting to review (Bank Hapoalim, Max).',
          href: '/review?accounts=a1,a2',
        },
      ]);
    });

    it('uses singular when 1 transaction is waiting', () => {
      const prev = job({ status: 'running', accounts: [account({ phase: 'categorize' })] });
      const next = job({
        status: 'done',
        accounts: [account({ accountId: 'a1', provider: 'max', phase: 'done', pending: 1 })],
      });
      const notes = collectSyncNotifications(prev, next);
      expect(notes[0]?.body).toBe('1 transaction waiting to review (Max).');
    });

    it('emits nothing when pending is 0, for balance checks, or when cancelled', () => {
      const running = job({ status: 'running', accounts: [account({ phase: 'match' })] });
      expect(
        collectSyncNotifications(
          running,
          job({ status: 'done', accounts: [account({ phase: 'done', pending: 0 })] })
        )
      ).toEqual([]);
      expect(
        collectSyncNotifications(
          running,
          job({
            kind: 'check',
            status: 'done',
            accounts: [account({ phase: 'done', pending: 4 })],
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
    it('emits sync-failed when accounts error, pointing to /sync', () => {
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
          href: '/sync',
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
          href: '/sync',
        },
      ]);
    });
  });

  describe('AC-2: notification text holds no payee, amount, account number or memo', () => {
    it('never leaks account name, account number, payee, amount, or memo in title or body', () => {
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
                phase: 'connect',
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
                pending: 7,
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
      expect(emitted).toHaveLength(3);
      for (const note of emitted) {
        const text = `${note.title} ${note.body}`;
        for (const token of sensitive) {
          expect(text).not.toContain(token);
        }
      }
    });
  });
});
