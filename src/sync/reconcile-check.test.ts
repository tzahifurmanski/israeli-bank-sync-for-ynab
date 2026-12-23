import { describe, it, expect, jest } from '@jest/globals';
import {
  agreesWithBill,
  CHECK_FRESH_MS,
  RECONCILE_CHECK_SCHEMA_VERSION,
  buildReconcileCheck,
  isReconcileCheck,
  rematchCheck,
  syncedCheck,
  reconcileState,
  isReconcileRecord,
  type ReconcileRecord,
  type ReconcileCheck,
  isCheckFresh,
} from './reconcile-check.js';
import {
  providerTx,
  ynabTx,
  itemAt,
  providerBill,
  offCycleDebit,
  reconcileCheck,
} from './test-support/index.js';
import { buildDecisionLookup, EMPTY_DECISION_LOOKUP, isIgnored } from './sync-decisions.js';
import { providerKey, HISTORY_LOOKBACK_DAYS } from './match-criteria.js';
import { addDaysYmd } from './calendar.js';
import { toMilliunits } from './milliunits.js';
import type { ProviderTransaction, ResolvedRowDirective, YnabTransaction } from './types.js';

const NOW = Date.parse('2026-12-19T10:00:00.000Z');
const WINDOW = { start: '2026-12-01', end: '2026-12-19' };
const BALANCE = {
  basis: 'bankBalance',
  expectedClearedMilli: 5_000_000,
  balanceDate: null,
} as const;

function build(
  overrides: {
    providerRows?: ProviderTransaction[];
    ynabRows?: YnabTransaction[];
    decisions?: ReturnType<typeof buildDecisionLookup>;
    directives?: ReadonlyMap<ProviderTransaction, ResolvedRowDirective>;
  } = {}
): ReconcileCheck {
  return buildReconcileCheck({
    ynabAccountId: 'acct-1',
    provider: 'hapoalim',
    now: NOW,
    window: WINDOW,
    balance: BALANCE,
    ynabClearedMilli: 4_900_000,
    providerRows: overrides.providerRows ?? [],
    ynabRows: overrides.ynabRows ?? [],
    decisions: overrides.decisions ?? EMPTY_DECISION_LOOKUP,
    directives: overrides.directives ?? new Map(),
  });
}

describe('buildReconcileCheck', () => {
  it('records the header fields', () => {
    const check = build();

    expect(check).toMatchObject({
      schemaVersion: RECONCILE_CHECK_SCHEMA_VERSION,
      ynabAccountId: 'acct-1',
      provider: 'hapoalim',
      checkedAt: '2026-12-19T10:00:00.000Z',
      window: WINDOW,
      basis: 'bankBalance',
      providerBalanceMilli: 5_000_000,
      balanceDate: null,
      ynabClearedAtCheck: 4_900_000,
      transfersNotChecked: 0,
    });
  });

  it('lists a YNAB cleared row the bank does not show', () => {
    const extra = ynabTx({
      id: 'y-extra',
      date: '2026-12-10',
      amount: -42000,
      payee_name: 'Corner Shop',
      cleared: 'cleared',
    });

    const check = build({ ynabRows: [extra] });

    expect(check.clearedInYnabNotAtSource).toEqual([
      { ynabId: 'y-extra', date: '2026-12-10', amountMilli: -42000, payee: 'Corner Shop' },
    ]);
  });

  it('never lists a row within the edge margin', () => {
    const early = ynabTx({ id: 'y-early', date: '2026-12-03', cleared: 'cleared' });
    const edge = ynabTx({ id: 'y-edge', date: '2026-12-04', cleared: 'cleared' });

    const check = build({ ynabRows: [early, edge] });

    expect(check.clearedInYnabNotAtSource.map((r) => r.ynabId)).toEqual(['y-edge']);
  });

  it('never lists a row past the window end', () => {
    const late = ynabTx({ id: 'y-late', date: '2026-12-20', cleared: 'cleared' });

    expect(build({ ynabRows: [late] }).clearedInYnabNotAtSource).toEqual([]);
  });

  it('counts transfers apart', () => {
    const transfer = ynabTx({
      id: 'y-transfer',
      date: '2026-12-10',
      cleared: 'cleared',
      transfer_account_id: 'acct-7101',
    });

    const check = build({ ynabRows: [transfer] });

    expect(check.transfersNotChecked).toBe(1);
    expect(check.clearedInYnabNotAtSource).toEqual([]);
  });

  it('never lists a reconciled row', () => {
    const done = ynabTx({ id: 'y-done', date: '2026-12-10', cleared: 'reconciled' });

    const check = build({ ynabRows: [done] });

    expect(check.clearedInYnabNotAtSource).toEqual([]);
    expect(check.transfersNotChecked).toBe(0);
  });

  it('never lists an uncleared YNAB row as cleared', () => {
    const open = ynabTx({ id: 'y-open', date: '2026-12-10', cleared: 'uncleared' });

    expect(build({ ynabRows: [open] }).clearedInYnabNotAtSource).toEqual([]);
  });

  it('does not list a cleared YNAB row the bank shows', () => {
    const bank = providerTx({ date: '2026-12-10', amount: -42, description: 'Corner Shop' });
    const row = ynabTx({
      id: 'y-ok',
      date: '2026-12-10',
      amount: -42000,
      cleared: 'cleared',
    });

    const check = build({ providerRows: [bank], ynabRows: [row] });

    expect(check.clearedInYnabNotAtSource).toEqual([]);
    expect(check.atSourceNotInYnab).toEqual([]);
  });

  it('lists a bank row YNAB lacks, with the provider description', () => {
    const bank = providerTx({ date: '2026-12-11', amount: -15.5, description: 'Bakery' });

    const check = build({ providerRows: [bank] });

    expect(check.atSourceNotInYnab).toEqual([
      { date: '2026-12-11', amountMilli: -15500, payee: 'Bakery' },
    ]);
  });

  it('a weak-tier pending row does not hide a missing bank row', () => {
    const bank = providerTx({ date: '2026-12-10', amount: -100, description: 'Streaming Co' });
    const pendingGuess = ynabTx({
      id: 'y-guess',
      date: '2026-12-10',
      amount: -102000,
      payee_name: 'Streaming Co',
      cleared: 'uncleared',
    });

    const check = build({ providerRows: [bank], ynabRows: [pendingGuess] });

    expect(check.atSourceNotInYnab).toHaveLength(1);
  });

  it('labels an ignored bank row', () => {
    const bank = providerTx({ date: '2026-12-11', amount: -15.5, identifier: 'ref-9' });
    const decisions = buildDecisionLookup({
      schemaVersion: 1,
      decisions: [],
      ignored: [
        {
          ynabAccountId: 'acct-1',
          providerKey: providerKey(bank),
          bankAmount: toMilliunits(bank.amount),
          at: '2026-12-12T00:00:00.000Z',
        },
      ],
    });
    expect(isIgnored(decisions, 'acct-1', providerKey(bank), -15500)).toBe(true);

    const check = build({ providerRows: [bank], decisions });

    expect(itemAt(check.atSourceNotInYnab, 0).label).toBe('ignored');
  });

  it('labels a rule-skipped bank row', () => {
    const bank = providerTx({ date: '2026-12-11', amount: -15.5 });
    const directives = new Map<ProviderTransaction, ResolvedRowDirective>([
      [bank, { kind: 'skip', reason: 'rule' }],
    ]);

    const check = build({ providerRows: [bank], directives });

    expect(itemAt(check.atSourceNotInYnab, 0).label).toBe('skippedByRule');
  });

  it('lists a bank-pending row YNAB has cleared', () => {
    const bank = providerTx({
      date: '2026-12-10',
      amount: -42,
      description: 'Cafe',
      pending: true,
    });
    const row = ynabTx({
      id: 'y-p',
      date: '2026-12-10',
      amount: -42000,
      payee_name: 'Cafe',
      cleared: 'cleared',
    });

    const check = build({ providerRows: [bank], ynabRows: [row] });

    expect(check.pendingAtSource).toEqual([
      { ynabId: 'y-p', date: '2026-12-10', amountMilli: -42000, payee: 'Cafe' },
    ]);
    expect(check.clearedInYnabNotAtSource).toEqual([]);
    expect(check.atSourceNotInYnab).toEqual([]);
  });

  it('lists a bank-completed row YNAB has uncleared', () => {
    const bank = providerTx({ date: '2026-12-10', amount: -42, description: 'Cafe' });
    const row = ynabTx({
      id: 'y-u',
      date: '2026-12-10',
      amount: -42000,
      payee_name: 'Cafe',
      cleared: 'uncleared',
    });

    const check = build({ providerRows: [bank], ynabRows: [row] });

    expect(check.completedAtSourceUnclearedInYnab).toEqual([
      { ynabId: 'y-u', date: '2026-12-10', amountMilli: -42000, payee: 'Cafe' },
    ]);
    expect(check.atSourceNotInYnab).toEqual([]);
  });

  it('does not list a bank-pending row YNAB holds uncleared', () => {
    const bank = providerTx({ date: '2026-12-10', amount: -42, pending: true });
    const row = ynabTx({ id: 'y-q', date: '2026-12-10', amount: -42000, cleared: 'uncleared' });

    const check = build({ providerRows: [bank], ynabRows: [row] });

    expect(check.pendingAtSource).toEqual([]);
    expect(check.completedAtSourceUnclearedInYnab).toEqual([]);
  });
});

/** `reconcileState` of a check shown as stored; a test of one compared again says so. */
const storedState = (
  input: Omit<Parameters<typeof reconcileState>[0], 'comparedAgain'> & { comparedAgain?: boolean }
) => reconcileState({ comparedAgain: false, ...input });

describe('reconcileState', () => {
  const check = (overrides: Partial<ReconcileCheck> = {}): ReconcileCheck => ({
    ...build(),
    ...overrides,
  });

  it('is notChecked without a check', () => {
    expect(storedState({ check: null, record: null, liveClearedMilli: 0, now: NOW })).toEqual({
      state: 'notChecked',
      differenceMilli: null,
    });
  });

  it('is stale past the freshness window', () => {
    const result = storedState({
      check: check(),
      record: null,
      liveClearedMilli: 5_000_000,
      now: NOW + CHECK_FRESH_MS + 1,
    });

    expect(result).toEqual({ state: 'stale', differenceMilli: null });
  });

  it('is stale when the check is more than 5 minutes in the future, fresh within that', () => {
    const farFuture = storedState({
      check: check(),
      record: null,
      liveClearedMilli: 5_000_000,
      now: NOW - 5 * 60 * 1000 - 1,
    });
    const nearFuture = storedState({
      check: check(),
      record: null,
      liveClearedMilli: 5_000_000,
      now: NOW - 5 * 60 * 1000,
    });

    expect(farFuture).toEqual({ state: 'stale', differenceMilli: null });
    expect(nearFuture.state).toBe('matches');
  });

  it('is fresh exactly at the freshness limit', () => {
    const result = storedState({
      check: check(),
      record: null,
      liveClearedMilli: 5_000_000,
      now: NOW + CHECK_FRESH_MS,
    });

    expect(result.state).toBe('matches');
  });

  it('is noBalance when the provider gave none, never matches', () => {
    const result = storedState({
      check: check({ providerBalanceMilli: null }),
      record: null,
      liveClearedMilli: 0,
      now: NOW,
    });

    expect(result).toEqual({ state: 'noBalance', differenceMilli: null });
  });

  it('matches when the live cleared balance equals the provider balance', () => {
    expect(
      storedState({ check: check(), record: null, liveClearedMilli: 5_000_000, now: NOW })
    ).toEqual({
      state: 'matches',
      differenceMilli: 0,
    });
  });

  it('is a mismatch otherwise', () => {
    expect(
      storedState({ check: check(), record: null, liveClearedMilli: 4_900_000, now: NOW }).state
    ).toBe('mismatch');
  });

  it('difference is live minus provider', () => {
    expect(
      storedState({ check: check(), record: null, liveClearedMilli: 4_900_000, now: NOW })
    ).toEqual({
      state: 'mismatch',
      differenceMilli: -100_000,
    });
    expect(
      storedState({ check: check(), record: null, liveClearedMilli: 5_250_000, now: NOW })
        .differenceMilli
    ).toBe(250_000);
  });

  it('treats an unparseable checkedAt as stale', () => {
    const result = storedState({
      check: check({ checkedAt: 'not a date' }),
      record: null,
      liveClearedMilli: 5_000_000,
      now: NOW,
    });

    expect(result.state).toBe('stale');
  });
});

describe('buildReconcileCheck keeps the rows it compared', () => {
  it('stores each fetched row with its directive, a regular one where none was resolved', () => {
    const skipped = providerTx({ date: '2026-12-11', amount: -15.5, identifier: 'ref-1' });
    const plain = providerTx({ date: '2026-12-12', amount: -7, identifier: 'ref-2' });
    const directives = new Map<ProviderTransaction, ResolvedRowDirective>([
      [skipped, { kind: 'skip', reason: 'rule' }],
    ]);

    const check = build({ providerRows: [skipped, plain], directives });

    expect(check.source).toEqual({
      rows: [skipped, plain],
      directives: [{ kind: 'skip', reason: 'rule' }, { kind: 'regular' }],
    });
  });
});

describe('rematchCheck', () => {
  const bank = providerTx({ date: '2026-12-11', amount: -15.5, description: 'Bakery' });
  const imported = ynabTx({ id: 'y-new', date: '2026-12-11', amount: -15500, cleared: 'cleared' });

  it('drops a bank row YNAB has gained since the check, keeping every balance field', () => {
    const check = build({ providerRows: [bank] });
    expect(check.atSourceNotInYnab).toHaveLength(1);

    const again = rematchCheck(check, [imported], EMPTY_DECISION_LOOKUP);

    expect(again.atSourceNotInYnab).toEqual([]);
    expect(again).toMatchObject({
      checkedAt: check.checkedAt,
      window: check.window,
      providerBalanceMilli: check.providerBalanceMilli,
      ynabClearedAtCheck: check.ynabClearedAtCheck,
      source: check.source,
    });
  });

  it('lists a cleared YNAB row the bank does not show, as read now', () => {
    const extra = ynabTx({ id: 'y-extra', date: '2026-12-10', amount: -42000, cleared: 'cleared' });

    const again = rematchCheck(build(), [extra], EMPTY_DECISION_LOOKUP);

    expect(again.clearedInYnabNotAtSource.map((r) => r.ynabId)).toEqual(['y-extra']);
  });

  it('keeps a stored rule skip and labels a row ignored since the check', () => {
    const skipped = providerTx({ date: '2026-12-12', amount: -7, identifier: 'ref-2' });
    const check = build({
      providerRows: [bank, skipped],
      directives: new Map([[skipped, { kind: 'skip', reason: 'rule' }]]),
    });
    const decisions = buildDecisionLookup({
      schemaVersion: 1,
      decisions: [],
      ignored: [
        {
          ynabAccountId: 'acct-1',
          providerKey: providerKey(bank),
          bankAmount: toMilliunits(bank.amount),
          at: '2026-12-19T11:00:00.000Z',
        },
      ],
    });

    const again = rematchCheck(check, [], decisions);

    expect(again.atSourceNotInYnab.map((r) => r.label)).toEqual(['ignored', 'skippedByRule']);
  });

  it('ignores YNAB rows older than the lookback for a bank check', () => {
    const edge = addDaysYmd(WINDOW.start, -HISTORY_LOOKBACK_DAYS);
    const before = addDaysYmd(edge, -1);
    const check = build({
      providerRows: [
        providerTx({ identifier: 'ref-edge', date: edge, amount: -10 }),
        providerTx({ identifier: 'ref-before', date: before, amount: -20 }),
      ],
    });
    const rows = [
      ynabTx({ id: 'y-edge', date: edge, amount: -10_000, cleared: 'cleared' }),
      ynabTx({ id: 'y-before', date: before, amount: -20_000, cleared: 'cleared' }),
    ];

    const again = rematchCheck(check, rows, EMPTY_DECISION_LOOKUP);

    expect(again.atSourceNotInYnab.map((r) => r.date)).toEqual([before]);
  });

  it('returns a check stored without its rows as it was', () => {
    const { source: _drop, ...older } = build({ providerRows: [bank] });

    expect(rematchCheck(older, [imported], EMPTY_DECISION_LOOKUP)).toBe(older);
  });
});

describe('isReconcileCheck', () => {
  it('accepts a built check, with or without its stored rows', () => {
    const check = build({ providerRows: [providerTx({ identifier: 'ref-1', pending: true })] });
    expect(isReconcileCheck(check)).toBe(true);
    const { source: _drop, ...older } = check;
    expect(isReconcileCheck(older)).toBe(true);
  });

  it('refuses stored rows of the wrong shape or with a directive count that differs', () => {
    const check = build({ providerRows: [providerTx({ identifier: 'ref-1' })] });
    const source = check.source;
    if (source === undefined) throw new Error('no source');
    expect(isReconcileCheck({ ...check, source: { ...source, directives: [] } })).toBe(false);
    expect(isReconcileCheck({ ...check, source: { ...source, rows: [{ date: 1 }] } })).toBe(false);
    expect(
      isReconcileCheck({ ...check, source: { ...source, directives: [{ kind: 'guess' }] } })
    ).toBe(false);
    expect(isReconcileCheck({ ...check, source: null })).toBe(false);
  });

  it('accepts a check a sync saved or one with no savedBy, and refuses any other value of it', () => {
    const check = build();
    expect(check).not.toHaveProperty('savedBy');
    expect(isReconcileCheck({ ...check, savedBy: 'sync' })).toBe(true);
    for (const savedBy of ['check', '', null, true]) {
      expect(isReconcileCheck({ ...check, savedBy })).toBe(false);
    }
  });

  it('accepts the session id of a check a sync saved, or none, and refuses another type', () => {
    const check = { ...build(), savedBy: 'sync' };
    expect(isReconcileCheck({ ...check, sessionId: 's-1' })).toBe(true);
    for (const sessionId of [5, null, true]) {
      expect(isReconcileCheck({ ...check, sessionId })).toBe(false);
    }
  });

  it('refuses another schemaVersion, a version 1 file among them', () => {
    expect(isReconcileCheck({ ...build(), schemaVersion: 3 })).toBe(false);
    expect(isReconcileCheck({ ...build(), schemaVersion: 1 })).toBe(false);
  });

  it('refuses a non-object and a missing field', () => {
    expect(isReconcileCheck(null)).toBe(false);
    expect(isReconcileCheck('x')).toBe(false);
    const { atSourceNotInYnab: _drop, ...rest } = build();
    expect(isReconcileCheck(rest)).toBe(false);
  });

  it('refuses an unknown basis', () => {
    expect(isReconcileCheck({ ...build(), basis: 'guess' })).toBe(false);
  });

  it('refuses a wrongly typed balance', () => {
    expect(isReconcileCheck({ ...build(), providerBalanceMilli: '5' })).toBe(false);
  });
});

describe('reconcileState with a reconcile record', () => {
  const record = (over: Partial<ReconcileRecord> = {}): ReconcileRecord => ({
    schemaVersion: 1,
    ynabAccountId: 'acct-1',
    reconciledAt: '2026-12-19T10:30:00.000Z',
    clearedBalanceMilli: 5_000_000,
    ...over,
  });
  const check = build();

  it('is reconciled when the live balance equals the record and the record is not older than the check', () => {
    const now = NOW + 5 * 60_000;
    expect(storedState({ check, record: record(), liveClearedMilli: 5_000_000, now })).toEqual({
      state: 'reconciled',
      differenceMilli: 0,
    });
    expect(
      storedState({
        check,
        record: record({ reconciledAt: check.checkedAt }),
        liveClearedMilli: 5_000_000,
        now,
      }).state
    ).toBe('reconciled');
  });

  it('is reconciled with no check at all, and after the check went stale', () => {
    expect(
      storedState({ check: null, record: record(), liveClearedMilli: 5_000_000, now: NOW }).state
    ).toBe('reconciled');
    expect(
      storedState({
        check,
        record: record(),
        liveClearedMilli: 5_000_000,
        now: NOW + 2 * CHECK_FRESH_MS,
      }).state
    ).toBe('reconciled');
  });

  it('falls back to the check when the live balance moved off the record', () => {
    expect(
      storedState({ check, record: record(), liveClearedMilli: 4_900_000, now: NOW }).state
    ).toBe('mismatch');
  });

  it('falls back to the check when the check is newer than the record', () => {
    const result = storedState({
      check,
      record: record({ reconciledAt: '2026-12-19T09:00:00.000Z' }),
      liveClearedMilli: 5_000_000,
      now: NOW,
    });
    expect(result.state).toBe('matches');
  });

  it('falls back when the record time is unreadable', () => {
    expect(
      storedState({
        check: null,
        record: record({ reconciledAt: 'soon' }),
        liveClearedMilli: 5_000_000,
        now: NOW,
      }).state
    ).toBe('notChecked');
  });
});

describe('isReconcileRecord', () => {
  const ok = {
    schemaVersion: 1,
    ynabAccountId: 'acct-1',
    reconciledAt: '2026-12-19T10:30:00.000Z',
    clearedBalanceMilli: 5_000_000,
  };
  it('accepts what the commit writes', () => {
    expect(isReconcileRecord(ok)).toBe(true);
  });
  it('refuses another schema, a missing or mistyped field and a non-object', () => {
    expect(isReconcileRecord({ ...ok, schemaVersion: 2 })).toBe(false);
    expect(isReconcileRecord({ ...ok, clearedBalanceMilli: '5' })).toBe(false);
    expect(isReconcileRecord({ ...ok, reconciledAt: 5 })).toBe(false);
    expect(isReconcileRecord({ ...ok, ynabAccountId: undefined })).toBe(false);
    expect(isReconcileRecord(null)).toBe(false);
  });
});

describe('isCheckFresh', () => {
  const now = Date.parse('2026-12-19T12:00:00.000Z');
  const at = (offsetMs: number): string => new Date(now + offsetMs).toISOString();

  it('is true from the skew allowance ahead to exactly the freshness window back', () => {
    expect(isCheckFresh(at(0), now)).toBe(true);
    expect(isCheckFresh(at(-CHECK_FRESH_MS), now)).toBe(true);
    expect(isCheckFresh(at(5 * 60_000), now)).toBe(true);
  });

  it('is false past the window, beyond the skew ahead, or for a time that is not a date', () => {
    expect(isCheckFresh(at(-CHECK_FRESH_MS - 1), now)).toBe(false);
    expect(isCheckFresh(at(5 * 60_000 + 1), now)).toBe(false);
    expect(isCheckFresh('not-a-date', now)).toBe(false);
  });
});

describe("isReconcileCheck and a row's billingDate", () => {
  const withBilling = (billingDate: unknown): unknown => {
    const check = build({ providerRows: [providerTx({ identifier: 'ref-1' })] });
    const source = check.source;
    if (source === undefined) throw new Error('no source');
    return {
      ...check,
      source: { ...source, rows: source.rows.map((r) => ({ ...r, billingDate })) },
    };
  };

  it('accepts an optional string billingDate and refuses another type', () => {
    expect(isReconcileCheck(withBilling('2027-01-10'))).toBe(true);
    expect(isReconcileCheck(withBilling(undefined))).toBe(true);
    expect(isReconcileCheck(withBilling(5))).toBe(false);
  });
});

// The bill basis (decision 0163): card 7103, today 19 December 2026, so the 10 December bill is
// the last one charged. One purchase of ₪100 on it, at the card company and in YNAB.
const BILL_TX = providerTx({
  identifier: 'a-7103',
  date: '2026-11-20',
  amount: -100,
  description: 'Card 7103 shop A',
  billingDate: '2026-12-10',
});
const BILL_YNAB = ynabTx({ id: 'y-a', date: '2026-11-20', amount: -100_000, cleared: 'cleared' });

function buildBill(
  overrides: {
    bills?: ReturnType<typeof providerBill>[];
    offCycleDebits?: ReturnType<typeof offCycleDebit>[];
    providerRows?: ProviderTransaction[];
    ynabRows?: YnabTransaction[];
  } = {}
): ReconcileCheck {
  return buildReconcileCheck({
    ynabAccountId: 'acct-1',
    provider: 'isracard',
    now: NOW,
    window: { start: '2026-11-01', end: '2026-12-19' },
    balance: { basis: 'bill', expectedClearedMilli: null, balanceDate: null },
    ynabClearedMilli: -100_000,
    providerRows: overrides.providerRows ?? [BILL_TX],
    ynabRows: overrides.ynabRows ?? [BILL_YNAB],
    decisions: EMPTY_DECISION_LOOKUP,
    directives: new Map(),
    bills: overrides.bills ?? [providerBill({ billingDate: '2026-12-10', shekel: 100 })],
    offCycleDebits: overrides.offCycleDebits ?? [],
    today: '2026-12-19',
  });
}

describe('buildReconcileCheck with a bill basis', () => {
  it('stores the bill it compared, and its balance is the bill signed as YNAB signs a card', () => {
    const check = buildBill();

    expect(check.schemaVersion).toBe(2);
    expect(check.basis).toBe('bill');
    expect(check.bill).toEqual({
      billingDate: '2026-12-10',
      amountMilli: 100_000,
      upToMilli: -100_000,
    });
    expect(check.providerBalanceMilli).toBe(-100_000);
    expect(check.billCandidates).toEqual([
      {
        billingDate: '2026-12-10',
        amountMilli: 100_000,
        upToMilli: -100_000,
        pendingPaymentsMilli: 0,
      },
    ]);
    expect(check.paymentsToClear).toEqual([]);
    expect(check.reconcileIds).toEqual([{ id: 'y-a', amountMilli: -100_000 }]);
    expect(check.laterBillReconciledIds).toEqual([]);
    expect(check.laterBillCleared).toBe(0);
    expect(check.paymentsNotCleared).toBe(0);
  });

  it('fills the lists from the evaluation: rows on a later bill stay cleared', () => {
    const later = providerTx({
      identifier: 'c-7103',
      date: '2026-12-10',
      amount: -40,
      billingDate: '2027-01-10',
    });
    const laterYnab = ynabTx({
      id: 'y-c',
      date: '2026-12-10',
      amount: -40_000,
      cleared: 'cleared',
    });

    const check = buildBill({
      providerRows: [BILL_TX, later],
      ynabRows: [BILL_YNAB, laterYnab],
      bills: [
        providerBill({ billingDate: '2026-12-10', shekel: 100 }),
        providerBill({ billingDate: '2027-01-10', shekel: 40 }),
      ],
    });

    // The upcoming bill (₪40) does not match the rows up to it; the last charged one does.
    expect(check.bill?.billingDate).toBe('2026-12-10');
    expect(check.reconcileIds).toEqual([{ id: 'y-a', amountMilli: -100_000 }]);
    expect(check.laterBillCleared).toBe(1);
    expect(check.billCandidates.map((c) => c.billingDate)).toEqual(['2027-01-10', '2026-12-10']);
  });

  it('stores an uncleared payment the bill waits for, and the bill that matches once it clears', () => {
    // The bill is off by exactly an uncleared payment near an earlier billing date.
    const pay = ynabTx({
      id: 'y-pay',
      date: '2026-11-11',
      amount: 90_000,
      payee_name: 'Transfer : Bank',
      cleared: 'uncleared',
      transfer_account_id: 'acct-bank',
    });
    const earlier = providerTx({
      identifier: 'e-7103',
      date: '2026-10-20',
      amount: -90,
      description: 'Card 7103 shop E',
      billingDate: '2026-11-10',
    });
    const earlierYnab = ynabTx({
      id: 'y-e',
      date: '2026-10-20',
      amount: -90_000,
      cleared: 'cleared',
    });

    const check = buildBill({
      providerRows: [earlier, BILL_TX],
      ynabRows: [earlierYnab, BILL_YNAB, pay],
    });

    expect(check.bill).toEqual({
      billingDate: '2026-12-10',
      amountMilli: 100_000,
      upToMilli: -190_000,
    });
    expect(check.paymentsToClear).toEqual([
      { id: 'y-pay', date: '2026-11-11', amountMilli: 90_000, payee: 'Transfer : Bank' },
    ]);
    // The state counts the payment: it matches once the payment is cleared.
    expect(
      storedState({ check, record: null, liveClearedMilli: 0, now: NOW }).differenceMilli
    ).toBe(0);
  });

  it('stores bill null and no balance when the card company gave no bill', () => {
    const check = buildBill({ bills: [] });

    expect(check.bill).toBeNull();
    expect(check.providerBalanceMilli).toBeNull();
    expect(check.billCandidates).toEqual([]);
    expect(check.reconcileIds).toEqual([]);
  });

  it('keeps empty bill fields for a bank or Max check', () => {
    const check = build();

    expect(check.bill).toBeNull();
    expect(check.billCandidates).toEqual([]);
    expect(check.reconcileIds).toEqual([]);
    expect(check.laterBillReconciledIds).toEqual([]);
    expect(check.laterBillCleared).toBe(0);
    expect(check.paymentsNotCleared).toBe(0);
    expect(check.paymentsToClear).toEqual([]);
  });

  it('stores the bills and off-cycle debits it compared with', () => {
    const bills = [providerBill({ billingDate: '2026-12-10', shekel: 100 })];
    const offCycleDebits = [offCycleDebit()];

    const check = buildBill({ bills, offCycleDebits });

    expect(check.source?.bills).toEqual(bills);
    expect(check.source?.offCycleDebits).toEqual(offCycleDebits);
    expect(build().source).not.toHaveProperty('bills');
    expect(build().source).not.toHaveProperty('offCycleDebits');
  });
});

describe('rematchCheck of a bill check', () => {
  const stateOf = (check: ReconcileCheck) =>
    storedState({ check, record: null, liveClearedMilli: 0, now: NOW }).state;

  it('recomputes the bill fields from YNAB as it is now', () => {
    const check = buildBill({ ynabRows: [] });
    expect(stateOf(check)).toBe('mismatch');

    const again = rematchCheck(check, [BILL_YNAB], EMPTY_DECISION_LOOKUP);

    expect(again.reconcileIds).toEqual([{ id: 'y-a', amountMilli: -100_000 }]);
    expect(again.bill?.upToMilli).toBe(-100_000);
    expect(again.billCandidates.map((c) => c.upToMilli)).toEqual([-100_000]);
    expect(again.providerBalanceMilli).toBe(-100_000);
    expect(again.atSourceNotInYnab).toEqual([]);
    expect(stateOf(again)).toBe('matches');
  });

  it('a payment cleared since moves from paymentsToClear to reconcileIds', () => {
    const earlier = providerTx({
      identifier: 'e-7103',
      date: '2026-10-20',
      amount: -90,
      description: 'Card 7103 shop E',
      billingDate: '2026-11-10',
    });
    const earlierYnab = ynabTx({
      id: 'y-e',
      date: '2026-10-20',
      amount: -90_000,
      cleared: 'cleared',
    });
    const pay = ynabTx({
      id: 'y-pay',
      date: '2026-11-11',
      amount: 90_000,
      cleared: 'uncleared',
      transfer_account_id: 'acct-bank',
    });
    const check = buildBill({
      providerRows: [earlier, BILL_TX],
      ynabRows: [earlierYnab, BILL_YNAB, pay],
    });
    expect(check.paymentsToClear.map((p) => p.id)).toEqual(['y-pay']);

    const again = rematchCheck(
      check,
      [earlierYnab, BILL_YNAB, { ...pay, cleared: 'cleared' }],
      EMPTY_DECISION_LOOKUP
    );

    expect(again.paymentsToClear).toEqual([]);
    expect(again.reconcileIds.map((r) => r.id)).toEqual(['y-e', 'y-a', 'y-pay']);
    expect(stateOf(again)).toBe('matches');
  });

  it('picks the bills as of the check day', () => {
    const check = buildBill({
      bills: [
        providerBill({ billingDate: '2026-12-10', shekel: 100 }),
        providerBill({ billingDate: '2026-12-20', shekel: 40 }),
      ],
    });
    jest.useFakeTimers({ now: Date.parse('2027-02-01T10:00:00.000Z') });
    try {
      const again = rematchCheck(check, [BILL_YNAB], EMPTY_DECISION_LOOKUP);
      // 23:00 UTC is already 20 December in Israel, when the 20 December bill is charged.
      const nextDay = rematchCheck(
        { ...check, checkedAt: '2026-12-19T23:00:00.000Z' },
        [BILL_YNAB],
        EMPTY_DECISION_LOOKUP
      );

      expect(again.billCandidates.map((c) => c.billingDate)).toEqual(['2026-12-20', '2026-12-10']);
      expect(nextDay.billCandidates.map((c) => c.billingDate)).toEqual(['2026-12-20']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the whole history, rows from long before the window included', () => {
    const old = ynabTx({ id: 'y-old', date: '2025-01-05', amount: -5_000, cleared: 'cleared' });

    const again = rematchCheck(buildBill(), [old, BILL_YNAB], EMPTY_DECISION_LOOKUP);

    expect(again.reconcileIds.map((r) => r.id)).toEqual(['y-old', 'y-a']);
  });

  it('keeps the stored bill fields of a check without its bills', () => {
    const check = buildBill();
    const source = check.source;
    if (source === undefined) throw new Error('no source');
    const { bills: _bills, offCycleDebits: _debits, ...rows } = source;

    const again = rematchCheck({ ...check, source: rows }, [], EMPTY_DECISION_LOOKUP);

    expect(again.atSourceNotInYnab).toHaveLength(1);
    expect(again.bill).toEqual(check.bill);
    expect(again.billCandidates).toEqual(check.billCandidates);
    expect(again.reconcileIds).toEqual(check.reconcileIds);
    expect(again.providerBalanceMilli).toBe(-100_000);
  });
});

describe('syncedCheck', () => {
  const skip: ResolvedRowDirective = { kind: 'skip', reason: 'a rule' };
  const regular: ResolvedRowDirective = { kind: 'regular' };
  const bankRow = providerTx({ identifier: 'ref-1', date: '2026-12-10', amount: -42 });
  const skipped = providerTx({ identifier: 'ref-2', date: '2026-12-11', amount: -7 });
  const cases = [
    {
      kind: 'a bank',
      input: {
        ynabAccountId: 'acct-1',
        provider: 'hapoalim',
        now: NOW,
        window: WINDOW,
        balance: BALANCE,
        ynabClearedMilli: 4_900_000,
        providerRows: [bankRow, skipped],
        directives: [regular, skip],
      },
      ynabRows: [ynabTx({ id: 'y-extra', date: '2026-12-12', amount: -1000, cleared: 'cleared' })],
    },
    {
      kind: 'a card',
      input: {
        ynabAccountId: 'acct-1',
        provider: 'isracard',
        now: NOW,
        window: { start: '2026-11-01', end: '2026-12-19' },
        balance: { basis: 'bill', expectedClearedMilli: null, balanceDate: null } as const,
        ynabClearedMilli: -100_000,
        providerRows: [BILL_TX],
        directives: [regular],
        bills: [providerBill({ billingDate: '2026-12-10', shekel: 100 })],
        offCycleDebits: [offCycleDebit()],
      },
      ynabRows: [BILL_YNAB],
    },
  ];

  it.each(cases)('$kind: passes isReconcileCheck after a JSON round trip', ({ input }) => {
    const check = syncedCheck(input);

    expect(check.savedBy).toBe('sync');
    const stored: unknown = JSON.parse(JSON.stringify(check));
    expect(stored).toEqual(check);
    expect(isReconcileCheck(stored)).toBe(true);
  });

  it.each(cases)('$kind: says nothing of YNAB before it is compared', ({ input }) => {
    expect(syncedCheck(input)).toMatchObject({
      bill: null,
      billCandidates: [],
      reconcileIds: [],
      paymentsToClear: [],
      atSourceNotInYnab: [],
      clearedInYnabNotAtSource: [],
      pendingAtSource: [],
      completedAtSourceUnclearedInYnab: [],
      transfersNotChecked: 0,
    });
  });

  it.each(cases)(
    '$kind: compared again, it is the check a check job would have stored',
    ({ input, ynabRows }) => {
      const built = buildReconcileCheck({
        ...input,
        ynabRows,
        decisions: EMPTY_DECISION_LOOKUP,
        directives: new Map(
          input.providerRows.map((tx, i) => [tx, itemAt<ResolvedRowDirective>(input.directives, i)])
        ),
        today: '2026-12-19',
      });
      // Not empty, so the comparison below has something to compare.
      expect(built.clearedInYnabNotAtSource.length + built.reconcileIds.length).toBeGreaterThan(0);

      const { savedBy, ...again } = rematchCheck(
        syncedCheck(input),
        ynabRows,
        EMPTY_DECISION_LOOKUP
      );
      expect(savedBy).toBe('sync');
      expect(again).toStrictEqual(built);
    }
  );
});

describe('isReconcileCheck with the bill fields', () => {
  it('accepts a bill check and refuses a wrongly shaped bill field', () => {
    const check = buildBill();
    expect(isReconcileCheck(check)).toBe(true);
    expect(isReconcileCheck({ ...check, bill: { billingDate: 5 } })).toBe(false);
    expect(isReconcileCheck({ ...check, billCandidates: [{ billingDate: '2026-12-10' }] })).toBe(
      false
    );
    expect(isReconcileCheck({ ...check, reconcileIds: [{ id: 5, amountMilli: 1 }] })).toBe(false);
    expect(isReconcileCheck({ ...check, laterBillReconciledIds: [5] })).toBe(false);
    expect(isReconcileCheck({ ...check, laterBillCleared: '1' })).toBe(false);
    const { paymentsNotCleared: _drop, ...rest } = check;
    expect(isReconcileCheck(rest)).toBe(false);
  });

  it('refuses a wrongly shaped paymentsToClear', () => {
    const check = buildBill();
    const pay = { id: 'y-pay', date: '2026-11-11', amountMilli: 1, payee: 'Transfer : Bank' };
    expect(isReconcileCheck({ ...check, paymentsToClear: [pay] })).toBe(true);
    expect(isReconcileCheck({ ...check, paymentsToClear: [{ ...pay, id: 5 }] })).toBe(false);
    expect(isReconcileCheck({ ...check, paymentsToClear: [{ ...pay, payee: undefined }] })).toBe(
      false
    );
    expect(isReconcileCheck({ ...check, paymentsToClear: 'y-pay' })).toBe(false);
  });

  it('refuses wrongly shaped stored bills or debits and accepts a file without them', () => {
    const check = buildBill({ offCycleDebits: [offCycleDebit()] });
    const source = check.source;
    if (source === undefined) throw new Error('no source');
    const { bills: _bills, offCycleDebits: _debits, ...rows } = source;
    const withSource = (extra: object): unknown => ({ ...check, source: { ...source, ...extra } });

    expect(isReconcileCheck(check)).toBe(true);
    expect(isReconcileCheck({ ...check, source: rows })).toBe(true);
    expect(isReconcileCheck(withSource({ bills: [{ billingDate: 1 }] }))).toBe(false);
    expect(isReconcileCheck(withSource({ bills: [{ ...providerBill(), euro: '0' }] }))).toBe(false);
    expect(isReconcileCheck(withSource({ bills: 'none' }))).toBe(false);
    expect(isReconcileCheck(withSource({ offCycleDebits: [{ date: '2026-12-15' }] }))).toBe(false);
  });

  it('accepts a skipped candidate and refuses an unknown skip reason', () => {
    const check = buildBill();
    const skipped = {
      billingDate: '2026-12-10',
      amountMilli: 1,
      upToMilli: null,
      pendingPaymentsMilli: 0,
    };
    expect(
      isReconcileCheck({
        ...check,
        billCandidates: [{ ...skipped, pendingPaymentsMilli: 0, skipped: 'foreignCurrency' }],
      })
    ).toBe(true);
    expect(isReconcileCheck({ ...check, billCandidates: [{ ...skipped, skipped: 'guess' }] })).toBe(
      false
    );
  });
});

describe('reconcileState for a bill check', () => {
  const billCheck = (over: Partial<ReconcileCheck> = {}): ReconcileCheck =>
    reconcileCheck({
      basis: 'bill',
      provider: 'isracard',
      checkedAt: '2026-12-19T10:00:00.000Z',
      providerBalanceMilli: -100_000,
      bill: { billingDate: '2026-12-10', amountMilli: 100_000, upToMilli: -100_000 },
      ...over,
    });
  const billRecord = (over: Partial<ReconcileRecord> = {}): ReconcileRecord => ({
    schemaVersion: 1,
    ynabAccountId: 'acct-1',
    reconciledAt: '2026-12-19T10:30:00.000Z',
    clearedBalanceMilli: -100_000,
    billingDate: '2026-12-10',
    ...over,
  });
  // The live balance is never compared for a bill check: this one is far from the bill.
  const LIVE = 7_777_000;

  it('matches when the rows up to the bill sum to the bill, whatever the live balance', () => {
    expect(
      storedState({ check: billCheck(), record: null, liveClearedMilli: LIVE, now: NOW })
    ).toEqual({ state: 'matches', differenceMilli: 0 });
  });

  it('is a mismatch with the rows up to the bill plus the bill as the difference', () => {
    const check = billCheck({
      bill: { billingDate: '2026-12-10', amountMilli: 100_000, upToMilli: -90_000 },
    });

    expect(storedState({ check, record: null, liveClearedMilli: LIVE, now: NOW })).toEqual({
      state: 'mismatch',
      differenceMilli: 10_000,
    });
  });

  it('counts the payments still to clear in the difference', () => {
    const pay = { id: 'y-pay', date: '2026-12-01', amountMilli: 10_000, payee: 'Transfer : Bank' };
    const check = billCheck({
      bill: { billingDate: '2026-12-10', amountMilli: 100_000, upToMilli: -110_000 },
      paymentsToClear: [pay],
    });
    expect(storedState({ check, record: null, liveClearedMilli: LIVE, now: NOW })).toEqual({
      state: 'matches',
      differenceMilli: 0,
    });

    const off = billCheck({
      bill: { billingDate: '2026-12-10', amountMilli: 100_000, upToMilli: -115_000 },
      paymentsToClear: [pay],
    });
    expect(storedState({ check: off, record: null, liveClearedMilli: LIVE, now: NOW })).toEqual({
      state: 'mismatch',
      differenceMilli: -5_000,
    });
  });

  it('is noBalance when the check found no bill', () => {
    const check = billCheck({ bill: null, providerBalanceMilli: null });

    expect(storedState({ check, record: null, liveClearedMilli: LIVE, now: NOW })).toEqual({
      state: 'noBalance',
      differenceMilli: null,
    });
  });

  it('is notChecked with no check and no bill record, and stale after the freshness window', () => {
    expect(storedState({ check: null, record: null, liveClearedMilli: LIVE, now: NOW }).state).toBe(
      'notChecked'
    );
    expect(
      storedState({
        check: billCheck(),
        record: null,
        liveClearedMilli: LIVE,
        now: NOW + CHECK_FRESH_MS + 1,
      }).state
    ).toBe('stale');
  });

  it('is reconciled by a record with a billing date not older than the check, no live comparison', () => {
    expect(
      storedState({
        check: billCheck(),
        record: billRecord(),
        liveClearedMilli: LIVE,
        now: NOW,
      })
    ).toEqual({ state: 'reconciled', differenceMilli: 0 });
  });

  it('is reconciled with no check, and after the check went stale, while the record has a bill', () => {
    expect(
      storedState({ check: null, record: billRecord(), liveClearedMilli: LIVE, now: NOW }).state
    ).toBe('reconciled');
    expect(
      storedState({
        check: billCheck(),
        record: billRecord(),
        liveClearedMilli: LIVE,
        now: NOW + 2 * CHECK_FRESH_MS,
      }).state
    ).toBe('reconciled');
  });

  it('falls back to the check when it is newer than the record', () => {
    expect(
      storedState({
        check: billCheck(),
        record: billRecord({ reconciledAt: '2026-12-19T09:00:00.000Z' }),
        liveClearedMilli: LIVE,
        now: NOW,
      }).state
    ).toBe('matches');
  });

  it('is not reconciled by a record with no billing date, even when its balance equals the live one', () => {
    const { billingDate: _none, ...balanceRecord } = billRecord({ clearedBalanceMilli: LIVE });
    expect(
      storedState({
        check: billCheck(),
        record: balanceRecord,
        liveClearedMilli: LIVE,
        now: NOW,
      }).state
    ).toBe('matches');
  });

  describe('compared with YNAB again, under a newer record', () => {
    const again = (check: ReconcileCheck, record: ReconcileRecord = billRecord()) =>
      storedState({ check, record, liveClearedMilli: LIVE, now: NOW, comparedAgain: true });
    const nextBill = { billingDate: '2027-01-10', amountMilli: 100_000, upToMilli: -100_000 };

    it('is reconciled while its bill is the recorded one and adds up', () => {
      expect(again(billCheck())).toEqual({ state: 'reconciled', differenceMilli: 0 });
    });

    it('is the state of the check once another bill is the one compared, though it is equal', () => {
      expect(again(billCheck({ bill: nextBill }))).toEqual({
        state: 'matches',
        differenceMilli: 0,
      });
    });

    it('is a mismatch when the recorded bill no longer adds up', () => {
      const bill = { billingDate: '2026-12-10', amountMilli: 100_000, upToMilli: -60_000 };
      expect(again(billCheck({ bill }))).toEqual({ state: 'mismatch', differenceMilli: 40_000 });
    });

    it('is the state of the check while the recorded bill waits for a payment', () => {
      const pay = { id: 'y-pay', date: '2026-12-01', amountMilli: 10_000, payee: 'Transfer' };
      const bill = { billingDate: '2026-12-10', amountMilli: 100_000, upToMilli: -110_000 };
      expect(again(billCheck({ bill, paymentsToClear: [pay] })).state).toBe('matches');
    });

    it('is noBalance when no bill can be compared now', () => {
      expect(again(billCheck({ bill: null, providerBalanceMilli: null }))).toEqual({
        state: 'noBalance',
        differenceMilli: null,
      });
    });

    it('stays reconciled by the record when the check was not compared again', () => {
      expect(
        storedState({
          check: billCheck({ bill: nextBill }),
          record: billRecord(),
          liveClearedMilli: LIVE,
          now: NOW,
          comparedAgain: false,
        })
      ).toEqual({ state: 'reconciled', differenceMilli: 0 });
    });

    it('changes nothing for a bank account', () => {
      const check = reconcileCheck({
        basis: 'bankBalance',
        checkedAt: '2026-12-19T10:00:00.000Z',
        providerBalanceMilli: 1_000,
      });
      const { billingDate: _none, ...record } = billRecord({ clearedBalanceMilli: LIVE });
      expect(again(check, record)).toEqual({ state: 'reconciled', differenceMilli: 0 });
    });
  });
});

describe('reconcileState while review rows wait', () => {
  const bank = (over: Partial<ReconcileCheck> = {}) =>
    reconcileCheck({
      basis: 'bankBalance',
      provider: 'hapoalim',
      checkedAt: '2026-12-19T10:00:00.000Z',
      providerBalanceMilli: 5_000_000,
      ...over,
    });
  const card = (over: Partial<ReconcileCheck> = {}) =>
    bank({
      basis: 'bill',
      provider: 'isracard',
      providerBalanceMilli: -100_000,
      bill: { billingDate: '2026-12-10', amountMilli: 100_000, upToMilli: -100_000 },
      ...over,
    });
  const waiting = (
    check: ReconcileCheck | null,
    over: Partial<Parameters<typeof storedState>[0]> = {}
  ) =>
    storedState({
      check,
      record: null,
      liveClearedMilli: 5_000_000,
      now: NOW,
      waitingRows: true,
      ...over,
    });
  const HIDDEN = { state: 'waitingReview', differenceMilli: null };

  it.each([
    ['a bank check that would match', bank()],
    ['a bank check that would be off', bank({ providerBalanceMilli: 1 })],
    ['a bank check with no balance', bank({ providerBalanceMilli: null })],
    ['a sync-saved bank check', bank({ savedBy: 'sync' })],
    ['a card check that would match', card()],
    ['a card check with no bill', card({ bill: null })],
    ['a sync-saved card check', card({ savedBy: 'sync', bill: null })],
  ])('hides %s, with no difference', (_name, check) => {
    expect(waiting(check)).toEqual(HIDDEN);
  });

  it('comes after notChecked and stale', () => {
    expect(waiting(null).state).toBe('notChecked');
    const now = NOW + CHECK_FRESH_MS + 1;
    expect(waiting(bank(), { now }).state).toBe('stale');
    expect(waiting(card(), { now }).state).toBe('stale');
  });

  it('comes after reconciled: a record newer than the check still wins', () => {
    const record: ReconcileRecord = {
      schemaVersion: 1,
      ynabAccountId: 'acct-1',
      reconciledAt: '2026-12-19T10:30:00.000Z',
      clearedBalanceMilli: 5_000_000,
    };
    expect(waiting(bank(), { record }).state).toBe('reconciled');
    expect(waiting(card(), { record: { ...record, billingDate: '2026-12-10' } }).state).toBe(
      'reconciled'
    );
  });

  it('changes nothing when no row waits', () => {
    expect(waiting(bank(), { waitingRows: false }).state).toBe('matches');
    expect(waiting(card(), { waitingRows: false }).state).toBe('matches');
  });
});

describe('reconcileState for a sync-saved check newer than the reconcile record', () => {
  const BILL = { billingDate: '2026-12-10', amountMilli: 100_000, upToMilli: -100_000 };
  const record = (over: Partial<ReconcileRecord> = {}): ReconcileRecord => ({
    schemaVersion: 1,
    ynabAccountId: 'acct-1',
    reconciledAt: '2026-12-18T09:00:00.000Z',
    clearedBalanceMilli: 5_000_000,
    ...over,
  });

  describe.each(['bankBalance', 'creditUsed'] as const)('of basis %s', (basis) => {
    const synced = (over: Partial<ReconcileCheck> = {}) =>
      reconcileCheck({
        basis,
        checkedAt: '2026-12-19T10:00:00.000Z',
        providerBalanceMilli: 5_000_000,
        savedBy: 'sync',
        ...over,
      });
    const state = (over: Partial<Parameters<typeof storedState>[0]> = {}) =>
      storedState({
        check: synced(),
        record: record(),
        liveClearedMilli: 5_000_000,
        now: NOW,
        ...over,
      });

    it('stays reconciled while its balance, the record and YNAB are all equal', () => {
      expect(state()).toEqual({ state: 'reconciled', differenceMilli: 0 });
    });

    it('stays so after it goes stale, and while review rows wait', () => {
      expect(state({ now: NOW + 2 * CHECK_FRESH_MS }).state).toBe('reconciled');
      expect(state({ waitingRows: true }).state).toBe('reconciled');
    });

    it('matches, not reconciled, when the balance moved off the record with YNAB', () => {
      expect(state({ record: record({ clearedBalanceMilli: 4_000_000 }) }).state).toBe('matches');
    });

    it('is a mismatch when the bank moved and YNAB did not', () => {
      expect(state({ check: synced({ providerBalanceMilli: 4_000_000 }) })).toEqual({
        state: 'mismatch',
        differenceMilli: 1_000_000,
      });
    });

    it('is a mismatch when YNAB moved and the bank did not', () => {
      expect(state({ liveClearedMilli: 4_000_000 }).state).toBe('mismatch');
    });

    it('is noBalance when the bank gave none, whatever the record says', () => {
      expect(state({ check: synced({ providerBalanceMilli: null }) }).state).toBe('noBalance');
    });

    it('is not reconciled by a record whose time is unreadable', () => {
      expect(state({ record: record({ reconciledAt: 'soon' }) }).state).toBe('matches');
    });

    it('is stale once old when the balances differ', () => {
      expect(
        state({
          check: synced({ providerBalanceMilli: 4_000_000 }),
          now: NOW + 2 * CHECK_FRESH_MS,
        }).state
      ).toBe('stale');
    });

    it('leaves a check job’s own check as it was: a newer one matches, an old one is stale', () => {
      const { savedBy: _sync, ...dedicated } = synced();
      expect(state({ check: dedicated }).state).toBe('matches');
      expect(state({ check: dedicated, now: NOW + 2 * CHECK_FRESH_MS }).state).toBe('stale');
    });
  });

  describe('of a card', () => {
    const synced = (over: Partial<ReconcileCheck> = {}) =>
      reconcileCheck({
        basis: 'bill',
        provider: 'isracard',
        checkedAt: '2026-12-19T10:00:00.000Z',
        providerBalanceMilli: -100_000,
        bill: BILL,
        savedBy: 'sync',
        ...over,
      });
    const billRecord = record({ clearedBalanceMilli: -100_000, billingDate: BILL.billingDate });
    const state = (over: Partial<Parameters<typeof storedState>[0]> = {}) =>
      storedState({
        check: synced(),
        record: billRecord,
        liveClearedMilli: 7,
        now: NOW,
        comparedAgain: true,
        ...over,
      });

    it('stays reconciled when compared again, of the recorded bill, with nothing left to lock', () => {
      expect(state()).toEqual({ state: 'reconciled', differenceMilli: 0 });
    });

    it('matches while a row of that bill is still to lock', () => {
      const check = synced({ reconcileIds: [{ id: 'y-a', amountMilli: -100_000 }] });
      expect(state({ check }).state).toBe('matches');
    });

    it('matches while a payment is still to clear', () => {
      const pay = { id: 'y-pay', date: '2026-12-01', amountMilli: 10_000, payee: 'Transfer' };
      const check = synced({ bill: { ...BILL, upToMilli: -110_000 }, paymentsToClear: [pay] });
      expect(state({ check }).state).toBe('matches');
    });

    it('matches when another bill is the one compared', () => {
      const check = synced({ bill: { ...BILL, billingDate: '2027-01-10' } });
      expect(state({ check }).state).toBe('matches');
    });

    it('is a mismatch when the recorded bill no longer adds up', () => {
      const check = synced({ bill: { ...BILL, upToMilli: -90_000 } });
      expect(state({ check }).state).toBe('mismatch');
    });

    it('is not reconciled by a record that names no bill, or whose time is unreadable', () => {
      expect(state({ record: record({ clearedBalanceMilli: 7 }) }).state).toBe('matches');
      expect(state({ record: { ...billRecord, reconciledAt: 'soon' } }).state).toBe('matches');
    });

    it('is stale once old, because its rows were not compared', () => {
      const over = { comparedAgain: false, now: NOW + CHECK_FRESH_MS + 1 };
      expect(state({ check: synced({ bill: null }), ...over }).state).toBe('stale');
      expect(state(over).state).toBe('stale');
    });

    it('waits for review, never reconciled by the older record, while rows wait', () => {
      const check = synced({ bill: null, providerBalanceMilli: null });
      expect(state({ check, comparedAgain: false, waitingRows: true })).toEqual({
        state: 'waitingReview',
        differenceMilli: null,
      });
    });

    it('leaves a check job’s own check as it was: a newer one matches', () => {
      const { savedBy: _sync, ...dedicated } = synced();
      expect(state({ check: dedicated }).state).toBe('matches');
    });
  });
});

describe('agreesWithBill', () => {
  const bill = { billingDate: '2026-12-10', amountMilli: 100_000, upToMilli: -100_000 };
  const pay = { id: 'y-pay', date: '2026-12-01', amountMilli: 0, payee: 'Transfer' };
  const recorded = { billingDate: '2026-12-10' };

  it('needs the recorded bill, an exact sum and no payment to clear', () => {
    expect(agreesWithBill({ bill, paymentsToClear: [] }, recorded)).toBe(true);
    expect(agreesWithBill({ bill: null, paymentsToClear: [] }, recorded)).toBe(false);
    expect(agreesWithBill({ bill, paymentsToClear: [] }, { billingDate: '2027-01-10' })).toBe(
      false
    );
    expect(agreesWithBill({ bill, paymentsToClear: [] }, { billingDate: null })).toBe(false);
    expect(agreesWithBill({ bill, paymentsToClear: [] }, {})).toBe(false);
    expect(
      agreesWithBill({ bill: { ...bill, upToMilli: -99_999 }, paymentsToClear: [] }, recorded)
    ).toBe(false);
    expect(agreesWithBill({ bill, paymentsToClear: [pay] }, recorded)).toBe(false);
  });
});

describe('isReconcileRecord and its billing date', () => {
  const ok = {
    schemaVersion: 1,
    ynabAccountId: 'acct-1',
    reconciledAt: '2026-12-19T10:30:00.000Z',
    clearedBalanceMilli: -100_000,
  };
  it('accepts a string billing date or none, and refuses another type', () => {
    expect(isReconcileRecord({ ...ok, billingDate: '2026-12-10' })).toBe(true);
    expect(isReconcileRecord(ok)).toBe(true);
    expect(isReconcileRecord({ ...ok, billingDate: 5 })).toBe(false);
    expect(isReconcileRecord({ ...ok, billingDate: null })).toBe(false);
  });
});
