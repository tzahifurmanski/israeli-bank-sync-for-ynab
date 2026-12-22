import { describe, it, expect } from '@jest/globals';
import { matchTransactions } from './match-transactions.js';
import { generateImportId } from './import-id.js';
import { providerKey } from './match-criteria.js';
import { buildDecisionLookup } from './sync-decisions.js';
import { decisionStore, providerTx, syncDecision, ynabTx } from './test-support/index.js';
import type { ProviderTransaction } from './types.js';

/**
 * The ORDER of the tiers (`PASS_1` and `PASS_2` in `match-transactions.ts`). Each case below
 * gives one bank row a YNAB row in each of two adjacent tiers and pins which one it takes, so
 * swapping the two tiers goes red. The per-tier suites in `matcher.test.ts` pin what each tier
 * accepts, and the first two pairs (1 before 1.5, 1.5 before 2); before these, a swap of any of
 * these six pairs left every test green.
 */
describe('matchTransactions — the tiers run in their documented order', () => {
  const OPTS = { provider: 'hapoalim' } as const;
  const transferTo7101 = (bank: ProviderTransaction) =>
    new Map([
      [
        bank,
        {
          kind: 'transfer' as const,
          transferPayeeId: 'tp-7101',
          transferAccountId: 'acct-7101',
          transferAccountName: 'Card 7101',
        },
      ],
    ]);
  const placeholderFor7101 = (date: string) =>
    ynabTx({
      id: 'y-placeholder',
      date,
      amount: 0,
      payee_name: 'Transfer : Card 7101',
      cleared: 'uncleared',
      transfer_account_id: 'acct-7101',
    });

  it('takes a cleared date+amount row (2) before a pending one (3)', () => {
    const bank = providerTx({ date: '2026-08-10', amount: -80 });
    const pending = ynabTx({
      id: 'y-pending',
      date: '2026-08-10',
      amount: -80000,
      cleared: 'uncleared',
    });
    const cleared = ynabTx({
      id: 'y-cleared',
      date: '2026-08-10',
      amount: -80000,
      cleared: 'cleared',
    });

    const result = matchTransactions([bank], [pending, cleared], OPTS);

    expect(result.matchedTransactions).toEqual([{ provider: bank, ynab: cleared }]);
    expect(result.matchedBy).toEqual([{ ynabId: 'y-cleared', rule: 'clearedDateAmount' }]);
    expect(result.pendingMatches).toEqual([]);
  });

  it('repairs a restated import (3.25) before a legacy id on date alone (3.3)', () => {
    const bank = providerTx({ date: '2026-08-05', amount: -412.36, identifier: '30000370' });
    const asImported = { ...bank, amount: -405.1 };
    const restated = ynabTx({
      id: 'y-restated',
      date: '2026-08-05',
      amount: -405100,
      import_id: generateImportId(asImported, 'hapoalim') ?? null,
      cleared: 'cleared',
      category_id: 'cat-1',
    });
    const legacy = ynabTx({
      id: 'y-legacy',
      date: '2026-08-05',
      amount: -399000,
      import_id: 'ys:hapoalim:30000370',
      cleared: 'cleared',
      category_id: 'cat-1',
    });

    const result = matchTransactions([bank], [legacy, restated], OPTS);

    expect(result.matchedTransactions).toEqual([{ provider: bank, ynab: restated }]);
    expect(result.matchedBy).toEqual([{ ynabId: 'y-restated', rule: 'restatementRepair' }]);
  });

  it("takes a legacy id on date alone (3.3) before a rule transfer's placeholder (3.5)", () => {
    const bank = providerTx({ date: '2026-08-01', amount: -600, identifier: '7101' });
    const legacy = ynabTx({
      id: 'y-legacy',
      date: '2026-08-02',
      amount: -599000, // another amount, or tier 1 takes it by the same id
      import_id: 'ys:hapoalim:7101',
      cleared: 'cleared',
      category_id: 'cat-1',
    });
    const placeholder = placeholderFor7101('2026-08-01');

    const result = matchTransactions([bank], [placeholder, legacy], {
      ...OPTS,
      directives: transferTo7101(bank),
    });

    expect(result.matchedTransactions).toEqual([{ provider: bank, ynab: legacy }]);
    expect(result.matchedBy).toEqual([{ ynabId: 'y-legacy', rule: 'legacyIdDateOnly' }]);
    expect(result.pendingMatches).toEqual([]);
  });

  it("takes a rule transfer's placeholder (3.5) before a pending same-payee row (4)", () => {
    const bank = providerTx({ date: '2026-08-01', amount: -600, description: 'Card 7101' });
    const samePayee = ynabTx({
      id: 'y-same-payee',
      date: '2026-08-03',
      amount: -600000,
      payee_name: 'Card 7101',
      cleared: 'uncleared',
    });
    const placeholder = placeholderFor7101('2026-08-01');

    const result = matchTransactions([bank], [samePayee, placeholder], {
      ...OPTS,
      directives: transferTo7101(bank),
    });

    expect(result.pendingMatches).toEqual([{ provider: bank, ynab: placeholder }]);
    expect(result.matchedBy).toEqual([{ ynabId: 'y-placeholder', rule: 'transferPlaceholder' }]);
  });

  it('takes a same-payee row at the exact amount (4) before one within ±400 ILS (5)', () => {
    const bank = providerTx({ date: '2026-08-10', amount: -100, description: 'Streaming Co' });
    const near = ynabTx({
      id: 'y-near',
      date: '2026-08-10',
      amount: -102000,
      payee_name: 'Streaming Co',
      cleared: 'uncleared',
    });
    const exact = ynabTx({
      id: 'y-exact',
      date: '2026-08-12',
      amount: -100000,
      payee_name: 'Streaming Co',
      cleared: 'uncleared',
    });

    const result = matchTransactions([bank], [near, exact], OPTS);

    expect(result.pendingMatches).toEqual([{ provider: bank, ynab: exact }]);
    expect(result.matchedBy).toEqual([{ ynabId: 'y-exact', rule: 'pendingPayee' }]);
  });

  it('takes a same-payee row within ±400 ILS (5) before a schedule-merged row (5.5)', () => {
    const bank = providerTx({ date: '2026-08-10', amount: -100, description: 'Music Co' });
    const merged = ynabTx({
      id: 'y-merged',
      date: '2026-08-18',
      amount: -100000,
      payee_name: 'Music Co',
      cleared: 'cleared',
      matched_transaction_id: 'y-hidden',
    });
    const near = ynabTx({
      id: 'y-near',
      date: '2026-08-11',
      amount: -103000,
      payee_name: 'Music Co',
      cleared: 'uncleared',
    });

    const result = matchTransactions([bank], [merged, near], OPTS);

    expect(result.pendingMatches).toEqual([{ provider: bank, ynab: near }]);
    expect(result.matchedBy).toEqual([{ ynabId: 'y-near', rule: 'pendingFuzzyPayee' }]);
    expect(result.matchedTransactions).toEqual([]);
  });
});

describe('matchTransactions — the rule behind each match', () => {
  const OPTS = { provider: 'hapoalim' } as const;
  const bank = providerTx({ date: '2026-08-10', amount: -100, description: 'Music Co' });
  const row = (over: Parameters<typeof ynabTx>[0]) =>
    ynabTx({ id: 'y-1', date: '2026-08-10', amount: -100_000, payee_name: 'Music Co', ...over });

  it.each([
    [
      'importId',
      row({ import_id: generateImportId({ ...bank, identifier: '7' }, 'hapoalim') ?? null }),
    ],
    ['pendingDateAmount', row({ cleared: 'uncleared' })],
    [
      'scheduleMerged',
      row({ date: '2026-08-18', cleared: 'cleared', matched_transaction_id: 'y-hidden' }),
    ],
  ])('names %s', (rule, ynab) => {
    const result = matchTransactions([{ ...bank, identifier: '7' }], [ynab], OPTS);
    expect(result.matchedBy).toEqual([{ ynabId: 'y-1', rule }]);
  });

  it('names ledger', () => {
    const tx = { ...bank, identifier: '7' };
    const ynab = row({ amount: -95_000, cleared: 'uncleared' });
    const decisions = buildDecisionLookup(
      decisionStore([
        syncDecision({
          ynabTransactionId: 'y-1',
          providerKey: providerKey(tx),
        }),
      ])
    );
    const result = matchTransactions([tx], [ynab], { ...OPTS, decisions });
    expect(result.matchedBy).toEqual([{ ynabId: 'y-1', rule: 'ledger' }]);
  });

  it('names nothing for a new row', () => {
    expect(matchTransactions([bank], [], OPTS).matchedBy).toEqual([]);
  });
});

describe('matchTransactions — exactOnly', () => {
  const OPTS = { provider: 'hapoalim' } as const;
  const bank = providerTx({ date: '2026-08-10', amount: -100, description: 'Streaming Co' });
  const near = ynabTx({
    id: 'y-near',
    date: '2026-08-10',
    amount: -102000,
    payee_name: 'Streaming Co',
    cleared: 'uncleared',
  });

  it('exactOnly leaves a weak-tier row new', () => {
    const result = matchTransactions([bank], [near], { ...OPTS, exactOnly: true });

    expect(result.newTransactions).toEqual([bank]);
    expect(result.pendingMatches).toEqual([]);
    expect(result.matchedTransactions).toEqual([]);
  });

  it('claims the same row as a pending match without it', () => {
    const result = matchTransactions([bank], [near], OPTS);

    expect(result.pendingMatches).toEqual([{ provider: bank, ynab: near }]);
    expect(result.newTransactions).toEqual([]);
  });
});
