import { describe, it, expect } from '@jest/globals';
import {
  CHECK_FRESH_MS,
  RECONCILE_CHECK_SCHEMA_VERSION,
  buildReconcileCheck,
  isReconcileCheck,
  rematchCheck,
  reconcileState,
  isReconcileRecord,
  type ReconcileRecord,
  type ReconcileCheck,
  isCheckFresh,
} from './reconcile-check.js';
import { providerTx, ynabTx, itemAt } from './test-support/index.js';
import { buildDecisionLookup, EMPTY_DECISION_LOOKUP, isIgnored } from './sync-decisions.js';
import { providerKey } from './match-criteria.js';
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

describe('reconcileState', () => {
  const check = (overrides: Partial<ReconcileCheck> = {}): ReconcileCheck => ({
    ...build(),
    ...overrides,
  });

  it('is notChecked without a check', () => {
    expect(reconcileState({ check: null, record: null, liveClearedMilli: 0, now: NOW })).toEqual({
      state: 'notChecked',
      differenceMilli: null,
    });
  });

  it('is stale past the freshness window', () => {
    const result = reconcileState({
      check: check(),
      record: null,
      liveClearedMilli: 5_000_000,
      now: NOW + CHECK_FRESH_MS + 1,
    });

    expect(result).toEqual({ state: 'stale', differenceMilli: null });
  });

  it('is stale when the check is more than 5 minutes in the future, fresh within that', () => {
    const farFuture = reconcileState({
      check: check(),
      record: null,
      liveClearedMilli: 5_000_000,
      now: NOW - 5 * 60 * 1000 - 1,
    });
    const nearFuture = reconcileState({
      check: check(),
      record: null,
      liveClearedMilli: 5_000_000,
      now: NOW - 5 * 60 * 1000,
    });

    expect(farFuture).toEqual({ state: 'stale', differenceMilli: null });
    expect(nearFuture.state).toBe('matches');
  });

  it('is fresh exactly at the freshness limit', () => {
    const result = reconcileState({
      check: check(),
      record: null,
      liveClearedMilli: 5_000_000,
      now: NOW + CHECK_FRESH_MS,
    });

    expect(result.state).toBe('matches');
  });

  it('is noBalance when the provider gave none, never matches', () => {
    const result = reconcileState({
      check: check({ providerBalanceMilli: null }),
      record: null,
      liveClearedMilli: 0,
      now: NOW,
    });

    expect(result).toEqual({ state: 'noBalance', differenceMilli: null });
  });

  it('matches when the live cleared balance equals the provider balance', () => {
    expect(
      reconcileState({ check: check(), record: null, liveClearedMilli: 5_000_000, now: NOW })
    ).toEqual({
      state: 'matches',
      differenceMilli: 0,
    });
  });

  it('is a mismatch otherwise', () => {
    expect(
      reconcileState({ check: check(), record: null, liveClearedMilli: 4_900_000, now: NOW }).state
    ).toBe('mismatch');
  });

  it('difference is live minus provider', () => {
    expect(
      reconcileState({ check: check(), record: null, liveClearedMilli: 4_900_000, now: NOW })
    ).toEqual({
      state: 'mismatch',
      differenceMilli: -100_000,
    });
    expect(
      reconcileState({ check: check(), record: null, liveClearedMilli: 5_250_000, now: NOW })
        .differenceMilli
    ).toBe(250_000);
  });

  it('treats an unparseable checkedAt as stale', () => {
    const result = reconcileState({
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

  it('refuses another schemaVersion', () => {
    expect(isReconcileCheck({ ...build(), schemaVersion: 2 })).toBe(false);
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
    expect(reconcileState({ check, record: record(), liveClearedMilli: 5_000_000, now })).toEqual({
      state: 'reconciled',
      differenceMilli: 0,
    });
    expect(
      reconcileState({
        check,
        record: record({ reconciledAt: check.checkedAt }),
        liveClearedMilli: 5_000_000,
        now,
      }).state
    ).toBe('reconciled');
  });

  it('is reconciled with no check at all, and after the check went stale', () => {
    expect(
      reconcileState({ check: null, record: record(), liveClearedMilli: 5_000_000, now: NOW }).state
    ).toBe('reconciled');
    expect(
      reconcileState({
        check,
        record: record(),
        liveClearedMilli: 5_000_000,
        now: NOW + 2 * CHECK_FRESH_MS,
      }).state
    ).toBe('reconciled');
  });

  it('falls back to the check when the live balance moved off the record', () => {
    expect(
      reconcileState({ check, record: record(), liveClearedMilli: 4_900_000, now: NOW }).state
    ).toBe('mismatch');
  });

  it('falls back to the check when the check is newer than the record', () => {
    const result = reconcileState({
      check,
      record: record({ reconciledAt: '2026-12-19T09:00:00.000Z' }),
      liveClearedMilli: 5_000_000,
      now: NOW,
    });
    expect(result.state).toBe('matches');
  });

  it('falls back when the record time is unreadable', () => {
    expect(
      reconcileState({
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
