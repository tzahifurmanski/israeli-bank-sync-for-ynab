import { BALANCE_BASIS } from './provider-balance.js';
import { SYNC_PROVIDERS } from './sync-providers.js';
import {
  canCheckBalance,
  PROVIDER_KEYS,
  toProviderKey,
  deriveKind,
  deriveOwner,
  timeAgo,
  buildDashboardAccounts,
  type DashAccount,
  type DashMappingInput,
  type DashSessionInput,
} from './dashboard-view.js';

// Fixed clock so every time-dependent assertion is deterministic.
const NOW = Date.parse('2026-05-31T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const isoAgo = (ms: number): string => new Date(NOW - ms).toISOString();

function mapping(over: Partial<DashMappingInput> = {}): DashMappingInput {
  return { ynabAccountId: 'id-1', ynabAccountName: 'Acct 1', provider: 'max', ...over };
}
function session(over: Partial<DashSessionInput> = {}): DashSessionInput {
  return {
    ynabAccountId: 'id-1',
    ynabAccountName: 'Acct 1',
    provider: 'max',
    status: 'pending_review',
    createdAt: isoAgo(HOUR),
    stats: { new: 0, pendingMatches: 0 },
    ...over,
  };
}

// Most cases assert on a single account; unwrap with a clear failure instead of
// tripping noUncheckedIndexedAccess on `accounts[0]`.
function buildOne(args: Parameters<typeof buildDashboardAccounts>[0]): DashAccount {
  const [account] = buildDashboardAccounts(args);
  if (!account) throw new Error('expected buildDashboardAccounts to return ≥1 account');
  return account;
}

describe('canCheckBalance', () => {
  it('is false for exactly the providers whose balance basis is the card list', () => {
    const cardList = SYNC_PROVIDERS.filter((p) => BALANCE_BASIS[p] === 'cardList').map(
      (p) => PROVIDER_KEYS[p]
    );
    expect(cardList.sort()).toEqual(['amex', 'isracard']);
    for (const provider of SYNC_PROVIDERS) {
      expect(canCheckBalance(PROVIDER_KEYS[provider])).toBe(BALANCE_BASIS[provider] !== 'cardList');
    }
  });
});

describe('toProviderKey', () => {
  it('maps the canonical config provider values to normalized keys', () => {
    expect(toProviderKey('max')).toBe('max');
    expect(toProviderKey('hapoalim')).toBe('hapoalim');
    expect(toProviderKey('oneZero')).toBe('onezero');
    expect(toProviderKey('visaCal')).toBe('cal');
    expect(toProviderKey('isracard')).toBe('isracard');
    expect(toProviderKey('amex')).toBe('amex');
  });

  it('is case-insensitive', () => {
    expect(toProviderKey('VISACAL')).toBe('cal');
    expect(toProviderKey('OneZero')).toBe('onezero');
    expect(toProviderKey('MAX')).toBe('max');
    expect(toProviderKey('Isracard')).toBe('isracard');
  });

  it('returns null for unknown / unsupported providers', () => {
    expect(toProviderKey('leumi')).toBeNull();
    expect(toProviderKey('paypal')).toBeNull();
    expect(toProviderKey('')).toBeNull();
  });
});

describe('deriveKind', () => {
  it('uses an explicit kind when present (overriding the provider default)', () => {
    expect(deriveKind(mapping({ provider: 'hapoalim', kind: 'card' }))).toBe('card');
    expect(deriveKind(mapping({ provider: 'max', kind: 'bank' }))).toBe('bank');
  });

  it('derives bank for hapoalim / oneZero when kind is omitted', () => {
    expect(deriveKind(mapping({ provider: 'hapoalim' }))).toBe('bank');
    expect(deriveKind(mapping({ provider: 'oneZero' }))).toBe('bank');
  });

  it('derives card for every other provider when kind is omitted', () => {
    expect(deriveKind(mapping({ provider: 'max' }))).toBe('card');
    expect(deriveKind(mapping({ provider: 'visaCal' }))).toBe('card');
    expect(deriveKind(mapping({ provider: 'isracard' }))).toBe('card');
  });
});

describe('deriveOwner', () => {
  it('uses an explicit owner when present', () => {
    expect(deriveOwner(mapping({ owner: 'Sam' }))).toBe('Sam');
    expect(deriveOwner(mapping({ owner: 'Alex' }))).toBe('Alex');
  });

  it('takes any owner name from accounts.json, not a fixed list', () => {
    expect(deriveOwner(mapping({ owner: 'Dana' }))).toBe('Dana');
  });

  it('treats a non-text owner (a hand-edited accounts.json) as Shared instead of throwing', () => {
    expect(deriveOwner(mapping({ owner: 42 as unknown as string }))).toBe('Shared');
  });

  it('treats a blank owner as Shared', () => {
    expect(deriveOwner(mapping({ owner: '' }))).toBe('Shared');
    expect(deriveOwner(mapping({ owner: '   ' }))).toBe('Shared');
  });

  it('defaults to Shared when owner is omitted', () => {
    expect(deriveOwner(mapping())).toBe('Shared');
  });
});

describe('timeAgo', () => {
  it('returns "never" for null / undefined / empty input', () => {
    expect(timeAgo(null, NOW)).toBe('never');
    expect(timeAgo(undefined, NOW)).toBe('never');
    expect(timeAgo('', NOW)).toBe('never');
  });

  it('returns "just now" for anything under an hour', () => {
    expect(timeAgo(isoAgo(0), NOW)).toBe('just now');
    expect(timeAgo(isoAgo(30 * 60 * 1000), NOW)).toBe('just now');
    expect(timeAgo(isoAgo(59 * 60 * 1000), NOW)).toBe('just now');
  });

  it('formats hours with correct singular / plural', () => {
    expect(timeAgo(isoAgo(HOUR), NOW)).toBe('1 hour ago');
    expect(timeAgo(isoAgo(2 * HOUR), NOW)).toBe('2 hours ago');
    expect(timeAgo(isoAgo(23 * HOUR), NOW)).toBe('23 hours ago');
  });

  it('formats days with correct singular / plural at the 24h boundary', () => {
    expect(timeAgo(isoAgo(DAY), NOW)).toBe('1 day ago');
    expect(timeAgo(isoAgo(25 * HOUR), NOW)).toBe('1 day ago');
    expect(timeAgo(isoAgo(2 * DAY), NOW)).toBe('2 days ago');
    expect(timeAgo(isoAgo(5 * DAY), NOW)).toBe('5 days ago');
  });

  it('clamps a future timestamp to "just now"', () => {
    expect(timeAgo(new Date(NOW + 3 * HOUR).toISOString(), NOW)).toBe('just now');
  });

  it('returns "never" for an unparseable date string (not "NaN days ago")', () => {
    expect(timeAgo('not-a-date', NOW)).toBe('never');
  });
});

describe('buildDashboardAccounts', () => {
  it('preserves config order', () => {
    const accounts = buildDashboardAccounts({
      mappings: [
        mapping({ ynabAccountId: 'a', provider: 'max' }),
        mapping({ ynabAccountId: 'b', provider: 'hapoalim' }),
        mapping({ ynabAccountId: 'c', provider: 'isracard' }),
      ],
      sessions: [],
      now: NOW,
    });
    expect(accounts.map((a) => a.id)).toEqual(['a', 'b', 'c']);
  });

  it('joins by ynabAccountId → review state with summed pending', () => {
    const a = buildOne({
      mappings: [mapping({ ynabAccountId: 'id-1' })],
      sessions: [session({ ynabAccountId: 'id-1', stats: { new: 3, pendingMatches: 2 } })],
      now: NOW,
    });
    expect(a.state).toBe('review');
    expect(a.pending).toBe(5);
  });

  it('falls back to joining by ynabAccountName for sessions lacking an id', () => {
    const a = buildOne({
      mappings: [mapping({ ynabAccountId: 'id-1', ynabAccountName: 'VISA - 7103' })],
      sessions: [
        session({
          ynabAccountId: '',
          ynabAccountName: 'VISA - 7103',
          stats: { new: 2, pendingMatches: 0 },
        }),
      ],
      now: NOW,
    });
    expect(a.pending).toBe(2);
    expect(a.state).toBe('review');
  });

  it('counts only the LATEST open session (an older open one is superseded) and takes it for lastSync', () => {
    const a = buildOne({
      mappings: [mapping({ ynabAccountId: 'id-1' })],
      sessions: [
        session({ createdAt: isoAgo(3 * DAY), stats: { new: 1, pendingMatches: 0 } }),
        session({ createdAt: isoAgo(2 * HOUR), stats: { new: 2, pendingMatches: 1 } }),
      ],
      now: NOW,
    });
    expect(a.pending).toBe(3); // the newer session only — what /review loads
    expect(a.lastSync).toBe('2 hours ago'); // newest session drives lastSync
    expect(a.state).toBe('review');
  });

  it('reads zero when a NEWER session is done and an older one is still open', () => {
    const a = buildOne({
      mappings: [mapping({ ynabAccountId: 'id-1' })],
      sessions: [
        session({ createdAt: isoAgo(3 * DAY), stats: { new: 4, pendingMatches: 2 } }),
        session({
          status: 'imported',
          createdAt: isoAgo(2 * HOUR),
          stats: { new: 2, pendingMatches: 1 },
        }),
      ],
      now: NOW,
    });
    expect(a.pending).toBe(0);
    expect(a.state).toBe('fresh');
  });

  it('counts a partially_imported session by the rows still waiting, not its sync-time stats', () => {
    const a = buildOne({
      mappings: [mapping()],
      sessions: [
        session({
          status: 'partially_imported',
          stats: { new: 5, pendingMatches: 2 },
          waiting: { new: 1, pendingUpdates: 0 },
        }),
      ],
      now: NOW,
    });
    expect(a.pending).toBe(1);
  });

  it('counts partially_imported sessions toward pending', () => {
    const a = buildOne({
      mappings: [mapping()],
      sessions: [session({ status: 'partially_imported', stats: { new: 1, pendingMatches: 0 } })],
      now: NOW,
    });
    expect(a.pending).toBe(1);
    expect(a.state).toBe('review');
  });

  it('excludes CLOSED sessions from pending (review finished with nothing to import)', () => {
    // The stuck-review fix: skipping every row leaves the frozen stats non-zero, so the
    // account only goes calm once the session is closed.
    const a = buildOne({
      mappings: [mapping()],
      sessions: [
        session({
          status: 'closed',
          stats: { new: 0, pendingMatches: 2 },
          createdAt: isoAgo(HOUR),
        }),
      ],
      now: NOW,
    });
    expect(a.pending).toBe(0);
    expect(a.state).toBe('fresh'); // recent session, no work left
  });

  it('excludes a fully imported latest session from pending, and supersedes the older open one', () => {
    const a = buildOne({
      mappings: [mapping({ ynabAccountId: 'id-1' })],
      sessions: [
        session({
          status: 'imported',
          createdAt: isoAgo(2 * HOUR),
          stats: { new: 5, pendingMatches: 0 },
        }),
        session({
          status: 'pending_review',
          createdAt: isoAgo(3 * HOUR),
          stats: { new: 2, pendingMatches: 0 },
        }),
      ],
      now: NOW,
    });
    expect(a.pending).toBe(0); // imported is the latest: the older open session is superseded
    expect(a.state).toBe('fresh');
    expect(a.lastSync).toBe('2 hours ago'); // imported is newest
  });

  it('marks an account with no session as stale / never', () => {
    const a = buildOne({
      mappings: [mapping()],
      sessions: [],
      now: NOW,
    });
    expect(a.state).toBe('stale');
    expect(a.lastSync).toBe('never');
    expect(a.pending).toBe(0);
  });

  it('marks an account whose latest session is older than the threshold as stale', () => {
    const a = buildOne({
      mappings: [mapping()],
      sessions: [session({ createdAt: isoAgo(3 * DAY), stats: { new: 0, pendingMatches: 0 } })],
      now: NOW,
    });
    expect(a.state).toBe('stale');
    expect(a.lastSync).toBe('3 days ago');
  });

  it('marks a recently-synced account with no pending as fresh (imported)', () => {
    const a = buildOne({
      mappings: [mapping()],
      sessions: [
        session({
          status: 'imported',
          createdAt: isoAgo(HOUR),
          stats: { new: 0, pendingMatches: 0 },
        }),
      ],
      now: NOW,
    });
    expect(a.state).toBe('fresh');
    expect(a.lastSync).toBe('1 hour ago');
  });

  it('marks a recent pending_review session with zero pending as fresh', () => {
    const a = buildOne({
      mappings: [mapping()],
      sessions: [
        session({
          status: 'pending_review',
          createdAt: isoAgo(HOUR),
          stats: { new: 0, pendingMatches: 0 },
        }),
      ],
      now: NOW,
    });
    expect(a.state).toBe('fresh');
  });

  it('lets review beat stale (pending>0 wins even when the latest session is old)', () => {
    const a = buildOne({
      mappings: [mapping()],
      sessions: [session({ createdAt: isoAgo(5 * DAY), stats: { new: 1, pendingMatches: 0 } })],
      now: NOW,
    });
    expect(a.state).toBe('review');
  });

  it('respects a custom staleThresholdMs', () => {
    const a = buildOne({
      mappings: [mapping()],
      sessions: [
        session({
          status: 'imported',
          createdAt: isoAgo(HOUR),
          stats: { new: 0, pendingMatches: 0 },
        }),
      ],
      now: NOW,
      staleThresholdMs: 1000, // 1s → a 1h-old session is now "stale"
    });
    expect(a.state).toBe('stale');
  });

  it('treats an unparseable latest-session createdAt as never-synced (stale, not "fresh")', () => {
    // A corrupt/garbage createdAt must not silently read as a recent, healthy sync.
    const a = buildOne({
      mappings: [mapping()],
      sessions: [session({ createdAt: 'garbage', stats: { new: 0, pendingMatches: 0 } })],
      now: NOW,
    });
    expect(a.state).toBe('stale');
    expect(a.lastSync).toBe('never');
  });

  it('keeps an Amex account: a card on a tile of its own', () => {
    const a = buildOne({
      mappings: [mapping({ ynabAccountId: 'id-amex', ynabAccountName: 'Amex', provider: 'amex' })],
      sessions: [],
      now: NOW,
    });
    expect(a).toMatchObject({ id: 'id-amex', provider: 'amex', kind: 'card' });
  });

  it('drops mappings whose provider does not normalize (cannot render a tile)', () => {
    const accounts = buildDashboardAccounts({
      mappings: [
        mapping({ ynabAccountId: 'a', provider: 'max' }),
        mapping({ ynabAccountId: 'b', provider: 'leumi' }),
      ],
      sessions: [],
      now: NOW,
    });
    expect(accounts.map((a) => a.id)).toEqual(['a']);
  });

  it('derives the full DashAccount end-to-end', () => {
    const a = buildOne({
      mappings: [
        mapping({
          ynabAccountId: 'id-max',
          ynabAccountName: 'Max - 7101',
          provider: 'max',
          owner: 'Sam',
        }),
      ],
      sessions: [
        session({
          ynabAccountId: 'id-max',
          createdAt: isoAgo(2 * HOUR),
          stats: { new: 3, pendingMatches: 2 },
        }),
      ],
      now: NOW,
    });
    expect(a).toEqual({
      id: 'id-max',
      name: 'Max - 7101',
      provider: 'max',
      kind: 'card',
      owner: 'Sam',
      lastSync: '2 hours ago',
      state: 'review',
      pending: 5,
    });
  });
});
