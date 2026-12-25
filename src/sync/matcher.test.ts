import {
  toMilliunits,
  fromMilliunits,
  matchTransactions,
  generateImportId,
  importIdCandidates,
  toYnabTransactions,
  toYnabUpdateTransactions,
  toYnabTransferTransactions,
  toYnabTransferUpdates,
  writesBankTruth,
  isTransferRow,
  isTransferPayeeName,
  transferPayeeLabel,
  healStaleTransferPayee,
  rowIsApprovable,
  isAutoApprovable,
  expectedTotalMilliunits,
  parseProviderDate,
  normalizeProviderTransaction,
  normalizePayeeName,
  buildPayeeCategoryMap,
  findPayeeCategory,
  buildSplitShapeMap,
  findSplitShape,
  isPendingTransaction,
  payeeNamesMatch,
  providerKey,
  stripUnassignableCategories,
  assignableCategoryIds,
  withApprovalDemotion,
  composeRowUpdate,
  SCHEDULE_MATCH_DRIFT_DAYS,
} from './matcher.js';
import { addDaysYmd as addDays } from './calendar.js';
import {
  buildDecisionLookup,
  DECISION_SCHEMA_VERSION,
  EMPTY_DECISION_LOOKUP,
  type SyncDecision,
} from './sync-decisions.js';
import { PENDING_SPLIT_CONVERSION_SUPPORTED, CLEAR_SPLIT, CLEAR_TRANSFER } from './splits.js';
import {
  providerTx as createProviderTx,
  ynabTx as createYnabTx,
  itemAt,
  subTx,
  splitLine,
  syncDecision,
  candidateRow,
  RTA_ID,
  RTA_NAME,
  policyCategories,
} from './test-support/index.js';
import { REVIEW_STATUSES } from './types.js';
import type {
  ProviderTransaction,
  YnabTransaction,
  YnabUpdateTransaction,
  YnabSubTransaction,
  ReviewStatus,
  RowUpdate,
} from './types.js';

/** Default `MatchOptions` for tests that don't care which provider's import_id form is used —
 *  matches the `ys:bank:...` fixtures every `createYnabTx`/`createProviderTx` import_id test
 *  already used before `provider` became required. */
const OPTS = { provider: 'bank' } as const;

// Category snapshot for the split income-only-policy tests below.
const CATEGORIES = policyCategories();

describe('toMilliunits', () => {
  it('converts positive amounts correctly', () => {
    expect(toMilliunits(100)).toBe(100000);
    expect(toMilliunits(1.5)).toBe(1500);
    expect(toMilliunits(0.01)).toBe(10);
  });

  it('converts negative amounts correctly', () => {
    expect(toMilliunits(-50)).toBe(-50000);
    expect(toMilliunits(-123.45)).toBe(-123450);
  });

  it('rounds to avoid floating point issues', () => {
    expect(toMilliunits(19.99)).toBe(19990);
    expect(toMilliunits(-0.001)).toBe(-1);
  });

  it('rounds half away from zero, symmetric across sign', () => {
    expect(toMilliunits(1.2345)).toBe(1235);
    expect(toMilliunits(-1.2345)).toBe(-1235); // today -1234
    expect(toMilliunits(-0.0005)).toBe(-1);
    expect(toMilliunits(-0.0001)).toBe(0);
    expect(Object.is(toMilliunits(-0.0001), 0)).toBe(true); // +0, never -0
    expect(toMilliunits(-100)).toBe(-100000);
    expect(toMilliunits(12.34)).toBe(12340);
  });
});

describe('fromMilliunits', () => {
  it('converts milliunits back to currency units', () => {
    expect(fromMilliunits(100000)).toBe(100);
    expect(fromMilliunits(-50000)).toBe(-50);
    expect(fromMilliunits(1500)).toBe(1.5);
  });
});

// `delete`, not `createProviderTx({ identifier: undefined })` — `exactOptionalPropertyTypes`
// forbids assigning `undefined` to an optional property. Same form as the other identifier-less
// fixtures in this file and in `sync-decisions.test.ts`, so the builder's defaults still apply.
const NO_IDENTIFIER: ProviderTransaction = createProviderTx({
  date: '2026-08-05',
  amount: -1187.42,
});
delete (NO_IDENTIFIER as { identifier?: string }).identifier;

describe('generateImportId — unique per TRANSACTION, not per identifier', () => {
  const tx = (o: Partial<ProviderTransaction> = {}) =>
    createProviderTx({ date: '2026-08-05', amount: -1187.42, identifier: '40000404', ...o });

  it('is `ys:<provider>:<yymmdd>.<identifier>.<milliunits>`', () => {
    expect(generateImportId(tx(), 'hapoalim')).toBe('ys:hapoalim:260805.40000404.-1187420');
  });

  it('separates two rows that share an identifier on the same date (the same-payee pair)', () => {
    // One Hapoalim fetch can carry identifier 40000404 on BOTH the -1187.42 and the -362.18
    // row. Under the identifier-only id they were one string, so YNAB could only ever
    // create one of them and rejected the other as a duplicate — on every sync, forever.
    expect(generateImportId(tx({ amount: -1187.42 }), 'hapoalim')).not.toBe(
      generateImportId(tx({ amount: -362.18 }), 'hapoalim')
    );
  });

  it('separates the same recurring payment in two different months', () => {
    // Hapoalim's identifier is a counterparty/agreement reference, so July's ביטוח רכב and
    // August's carry the SAME one. July's create reserved the id; August's could never land.
    const july = generateImportId(
      createProviderTx({ date: '2026-07-19', amount: 318, identifier: '40000101' }),
      'hapoalim'
    );
    const august = generateImportId(
      createProviderTx({ date: '2026-08-20', amount: 318, identifier: '40000101' }),
      'hapoalim'
    );
    expect(july).not.toBe(august);
  });

  it('depends ONLY on identifier, date and amount — never on description or memo', () => {
    // Stability is the whole contract: a different id on a later sync re-creates the row.
    const base = generateImportId(tx(), 'hapoalim');
    expect(generateImportId(tx({ description: 'renamed' }), 'hapoalim')).toBe(base);
    expect(generateImportId(tx({ memo: 'note' }), 'hapoalim')).toBe(base);
    expect(generateImportId(tx({ type: 'installments' }), 'hapoalim')).toBe(base);
  });

  it('never exceeds 36 chars, for the longest provider key and a huge amount', () => {
    // `beyahadBishvilha` is the longest provider key the scraper library knows (CREDENTIAL_FIELDS).
    const id = generateImportId(
      createProviderTx({ date: '2026-08-05', amount: -1000000, identifier: '1'.repeat(20) }),
      'beyahadBishvilha'
    )!;
    expect(id.length).toBeLessThanOrEqual(36);
    expect(id.endsWith('.-1000000000')).toBe(true);
  });

  it('truncates the identifier from the LEFT, keeping the date and amount intact', () => {
    const id = generateImportId(
      createProviderTx({ date: '2026-09-01', amount: -10000, identifier: '481726354' }),
      'hapoalim'
    )!;
    expect(id).toBe('ys:hapoalim:260901.1726354.-10000000');
    expect(id).toHaveLength(36);
  });

  it('gives up rather than emit an over-cap id for an absurd amount', () => {
    // The amount is never truncated (a cut amount would be a WRONG amount), so dropping the
    // identifier tail is not always enough. `undefined` degrades to "create without an
    // import_id", which both callers already handle — better than an id YNAB rejects outright.
    expect(
      generateImportId(
        createProviderTx({ date: '2026-08-05', amount: -1e17, identifier: '12345' }),
        'hapoalim'
      )
    ).toBeUndefined();
  });

  it('returns undefined without a usable identifier, sentinels included', () => {
    expect(generateImportId(NO_IDENTIFIER, 'max')).toBeUndefined();
    expect(generateImportId(createProviderTx({ identifier: '   ' }), 'max')).toBeUndefined();
    expect(generateImportId(createProviderTx({ identifier: 'undefined' }), 'max')).toBeUndefined();
    expect(generateImportId(createProviderTx({ identifier: 'null' }), 'max')).toBeUndefined();
  });

  it('trims the identifier', () => {
    expect(generateImportId(tx({ identifier: ' 40000404 ' }), 'hapoalim')).toBe(
      'ys:hapoalim:260805.40000404.-1187420'
    );
  });
});

describe('importIdCandidates', () => {
  const tx = createProviderTx({ date: '2026-08-05', amount: -1187.42, identifier: 'x' });

  it('separates the unguarded exact form from the date-guarded legacy forms', () => {
    expect(importIdCandidates(tx, 'oneZero')).toEqual({
      exact: 'ys:oneZero:260805.x.-1187420',
      legacy: ['ys:oneZero:x', 'ys:onezr:x'],
    });
    expect(importIdCandidates(tx, 'isracard')).toEqual({
      exact: 'ys:isracard:260805.x.-1187420',
      legacy: ['ys:isracard:x', 'ys:isrcrd:x'],
    });
    expect(importIdCandidates(tx, 'max')).toEqual({
      exact: 'ys:max:260805.x.-1187420',
      legacy: ['ys:max:x'],
    });
  });

  it('is empty without an identifier', () => {
    expect(importIdCandidates(NO_IDENTIFIER, 'max')).toEqual({ exact: undefined, legacy: [] });
  });
});

describe('parseProviderDate — Israel wall-clock, not a hardcoded +2h', () => {
  it('winter: 22:00Z is already the next day in Israel (+2h)', () => {
    expect(parseProviderDate('2025-01-15T22:00:00.000Z')).toBe('2025-01-16');
  });

  it("summer: the scraper's local-midnight instant for May 10 (2026-05-09T21:00Z, +3h) is May 10 — NOT May 9", () => {
    // Every scraper stamps `moment(<bank date>).toISOString()` = the scraping host's local
    // midnight. The old +2h read this as 23:00Z May 9 and dated every summer row a day early.
    expect(parseProviderDate('2026-05-09T21:00:00.000Z')).toBe('2026-05-10');
  });

  it('summer: 21:30Z is 00:30 IDT the next day', () => {
    expect(parseProviderDate('2025-06-10T21:30:00.000Z')).toBe('2025-06-11');
  });

  it('DST edges: the last IDT midnight (2026-10-24T21:00Z) is Oct 25; the first IST midnight (2026-10-25T22:00Z) is Oct 26', () => {
    expect(parseProviderDate('2026-10-24T21:00:00.000Z')).toBe('2026-10-25');
    expect(parseProviderDate('2026-10-25T22:00:00.000Z')).toBe('2026-10-26');
  });

  it('handles midday and early-morning UTC times', () => {
    expect(parseProviderDate('2025-06-10T12:00:00.000Z')).toBe('2025-06-10');
    expect(parseProviderDate('2025-03-20T05:00:00.000Z')).toBe('2025-03-20');
  });

  it('throws on an unparseable instant', () => {
    expect(() => parseProviderDate('not-a-date')).toThrow('Invalid date: not-a-date');
  });
});

describe('normalizeProviderTransaction', () => {
  it('normalizes a basic transaction', () => {
    const raw = {
      date: '2025-01-15T22:00:00.000Z',
      chargedAmount: -50.5,
      description: 'Test Store',
      identifier: 'tx123',
    };

    const result = normalizeProviderTransaction(raw);

    expect(result.date).toBe('2025-01-16');
    expect(result.amount).toBe(-50.5);
    expect(result.description).toBe('Test Store');
    expect(result.identifier).toBe('tx123');
    expect(result.type).toBe('normal');
  });

  it('preserves memo when present', () => {
    const raw = {
      date: '2025-01-15T12:00:00.000Z',
      chargedAmount: -100,
      description: 'Store',
      identifier: 'tx456',
      memo: 'Payment 1 of 3',
    };

    const result = normalizeProviderTransaction(raw);
    expect(result.memo).toBe('Payment 1 of 3');
  });

  it('sets type to installments when specified', () => {
    const raw = {
      date: '2025-01-15T12:00:00.000Z',
      chargedAmount: -100,
      description: 'Store',
      identifier: 'tx789',
      type: 'installments',
    };

    const result = normalizeProviderTransaction(raw);
    expect(result.type).toBe('installments');
  });

  it('preserves provider category when present', () => {
    const raw = {
      date: '2025-01-15T12:00:00.000Z',
      chargedAmount: -100,
      description: 'Grocery Store',
      identifier: 'tx101',
      category: 'מזון וצריכה',
    };

    const result = normalizeProviderTransaction(raw);
    expect(result.providerCategory).toBe('מזון וצריכה');
  });
});

describe('matchTransactions', () => {
  it('matches transactions by import_id', () => {
    const provider = [createProviderTx({ identifier: 'unique-id-123' })];
    const ynab = [createYnabTx({ import_id: 'ys:bank:unique-id-123' })];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.stats.matched).toBe(1);
    expect(result.stats.new).toBe(0);
    expect(result.matchedTransactions).toHaveLength(1);
    expect(result.matchedTransactions[0]?.provider.identifier).toBe('unique-id-123');
  });

  it('matches transactions by date and amount (same day)', () => {
    const provider = [createProviderTx({ date: '2025-03-10', amount: -75.5 })];
    const ynab = [createYnabTx({ date: '2025-03-10', amount: -75500 })];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.stats.matched).toBe(1);
    expect(result.stats.new).toBe(0);
  });

  it('matches transactions with ±1 day date tolerance', () => {
    const provider = [createProviderTx({ date: '2025-03-10', amount: -50 })];
    const ynab = [createYnabTx({ date: '2025-03-11', amount: -50000 })];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.stats.matched).toBe(1);
  });

  it('matches when YNAB date is one day before', () => {
    const provider = [createProviderTx({ date: '2025-03-10', amount: -50 })];
    const ynab = [createYnabTx({ date: '2025-03-09', amount: -50000 })];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.stats.matched).toBe(1);
  });

  it('does not match when date difference is more than 1 day', () => {
    const provider = [createProviderTx({ date: '2025-03-10', amount: -50 })];
    const ynab = [createYnabTx({ date: '2025-03-12', amount: -50000 })];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.stats.matched).toBe(0);
    expect(result.stats.new).toBe(1);
  });

  it('does not match when amounts differ', () => {
    const provider = [createProviderTx({ date: '2025-03-10', amount: -50 })];
    const ynab = [createYnabTx({ date: '2025-03-10', amount: -51000 })];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.stats.matched).toBe(0);
    expect(result.stats.new).toBe(1);
  });

  it('identifies new transactions not in YNAB', () => {
    const provider = [
      createProviderTx({ identifier: 'new-tx-1' }),
      createProviderTx({ identifier: 'new-tx-2', date: '2025-02-01', amount: -200 }),
    ];
    const ynab: YnabTransaction[] = [];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.stats.new).toBe(2);
    expect(result.newTransactions).toHaveLength(2);
  });

  it('avoids double-matching the same YNAB transaction', () => {
    // Two provider transactions with same date/amount
    const provider = [
      createProviderTx({ identifier: 'tx-1', date: '2025-03-10', amount: -50 }),
      createProviderTx({ identifier: 'tx-2', date: '2025-03-10', amount: -50 }),
    ];
    // Only one YNAB transaction
    const ynab = [createYnabTx({ id: 'ynab-1', date: '2025-03-10', amount: -50000 })];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.stats.matched).toBe(1);
    expect(result.stats.new).toBe(1);
  });

  it('handles mixed matched and new transactions', () => {
    const provider = [
      createProviderTx({ identifier: 'matched-1', date: '2025-01-10', amount: -100 }),
      createProviderTx({ identifier: 'new-1', date: '2025-01-20', amount: -200 }),
      createProviderTx({ identifier: 'matched-2', date: '2025-01-30', amount: -300 }),
    ];
    const ynab = [
      createYnabTx({ id: 'y1', date: '2025-01-10', amount: -100000 }),
      createYnabTx({ id: 'y2', date: '2025-01-30', amount: -300000 }),
    ];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.stats.total).toBe(3);
    expect(result.stats.matched).toBe(2);
    expect(result.stats.new).toBe(1);
    expect(result.newTransactions[0]?.identifier).toBe('new-1');
  });

  // ── Settled pairs (sync-decisions ledger) ───────────────────────────────────
  // Regression cover for the real VISA-7102 case: a YNAB pending row stays uncleared
  // with no import_id after we update it, so without the ledger it is re-offered as a
  // pending update on every single sync.
  describe('with a settled-decisions lookup', () => {
    /** The 07-18 YNAB row that matched the 07-19 bank charge only via the fuzzy tier. */
    const pendingYnab = () =>
      createYnabTx({
        id: 'ynab-partner',
        date: '2026-07-18',
        amount: -191330,
        payee_name: 'פרטנר',
        cleared: 'uncleared',
        import_id: null,
      });
    const bankTx = () =>
      createProviderTx({
        identifier: '30000000950',
        date: '2026-07-19',
        amount: -187.36,
        description: 'פרטנר',
      });

    const lookupWith = (decisions: SyncDecision[]) =>
      buildDecisionLookup({ schemaVersion: DECISION_SCHEMA_VERSION, decisions });

    /** A schema-1 store, whose dismissal entries this version must drop. See sync-decisions.ts. */
    const legacyLookup = (decisions: Array<Partial<SyncDecision> & { outcome: string }>) =>
      buildDecisionLookup({ schemaVersion: 1, decisions: decisions as unknown as SyncDecision[] });

    it('re-offers the pending update when there is no ledger (documents the bug)', () => {
      const result = matchTransactions([bankTx()], [pendingYnab()], OPTS);
      expect(result.stats.pending).toBe(1);
    });

    it('counts a settled pair as MATCHED instead of a pending update', () => {
      const settled = lookupWith([
        {
          ynabAccountId: 'acct-1',
          providerKey: providerKey(bankTx()),
          ynabTransactionId: 'ynab-partner',
          at: '2026-07-24T15:37:00.000Z',
        },
      ]);

      const result = matchTransactions([bankTx()], [pendingYnab()], {
        ...OPTS,
        decisions: settled,
      });

      expect(result.stats.pending).toBe(0);
      expect(result.stats.matched).toBe(1);
      expect(result.stats.new).toBe(0);
      expect(result.matchedTransactions[0]?.ynab.id).toBe('ynab-partner');
    });

    it('re-offers a pending row the user REJECTED under the old schema (skip = not now)', () => {
      const legacy = legacyLookup([
        {
          ynabAccountId: 'acct-1',
          providerKey: providerKey(bankTx()),
          ynabTransactionId: 'ynab-partner',
          outcome: 'rejected',
          at: '2026-07-25T04:20:00.000Z',
        },
      ]);

      const result = matchTransactions([bankTx()], [pendingYnab()], { ...OPTS, decisions: legacy });

      expect(result.stats.pending).toBe(1);
      expect(result.stats.matched).toBe(0);
    });

    it('never lets a DIFFERENT bank transaction claim an already-settled YNAB row', () => {
      const settled = lookupWith([
        {
          ynabAccountId: 'acct-1',
          providerKey: providerKey(bankTx()),
          ynabTransactionId: 'ynab-partner',
          at: '2026-07-24T15:37:00.000Z',
        },
      ]);

      // A second, genuinely different charge that would otherwise fuzzy-match the same row.
      const other = createProviderTx({
        identifier: '99999999999',
        date: '2026-07-19',
        amount: -187.36,
        description: 'פרטנר',
      });

      const result = matchTransactions([other], [pendingYnab()], { ...OPTS, decisions: settled });

      expect(result.stats.pending).toBe(0);
      expect(result.stats.new).toBe(1); // surfaced for review, not silently merged
    });

    it('leaves an unrelated pending row alone', () => {
      const settled = lookupWith([
        {
          ynabAccountId: 'acct-1',
          providerKey: providerKey(bankTx()),
          ynabTransactionId: 'ynab-partner',
          at: '2026-07-24T15:37:00.000Z',
        },
      ]);

      const otherPending = createYnabTx({
        id: 'ynab-other',
        date: '2026-07-19',
        amount: -6450,
        payee_name: 'פרטנר',
        cleared: 'uncleared',
      });
      const otherBank = createProviderTx({
        identifier: '30000000949',
        date: '2026-07-19',
        amount: -6.45,
        description: 'פרטנר',
      });

      const result = matchTransactions([otherBank], [otherPending], {
        ...OPTS,
        decisions: settled,
      });

      expect(result.stats.pending).toBe(1);
    });

    it('still prefers an import_id match over the ledger', () => {
      const settled = lookupWith([
        {
          ynabAccountId: 'acct-1',
          providerKey: providerKey(createProviderTx({ identifier: 'unique-id-123' })),
          ynabTransactionId: 'ynab-other',
          at: '2026-07-24T15:37:00.000Z',
        },
      ]);
      const provider = [createProviderTx({ identifier: 'unique-id-123' })];
      const ynab = [
        createYnabTx({ id: 'ynab-abc', import_id: 'ys:bank:unique-id-123' }),
        createYnabTx({ id: 'ynab-other', date: '2020-01-01', amount: -1, cleared: 'uncleared' }),
      ];

      const result = matchTransactions(provider, ynab, { ...OPTS, decisions: settled });

      expect(result.matchedTransactions[0]?.ynab.id).toBe('ynab-abc');
    });

    it('re-offers a NEW row the user skipped under the old schema (no ignore half left)', () => {
      const legacy = legacyLookup([
        {
          ynabAccountId: 'acct-1',
          providerKey: providerKey(bankTx()),
          outcome: 'rejected', // schema-1 ignore: an entry with no ynabTransactionId
          at: '2026-07-25T04:20:00.000Z',
        },
      ]);

      const result = matchTransactions([bankTx()], [], { ...OPTS, decisions: legacy });

      expect(result.stats.new).toBe(1);
      expect(result.newTransactions[0]?.identifier).toBe('30000000950');
    });

    it('matches a settled pair keyed by the no-identifier fallback key', () => {
      const noId = createProviderTx({ date: '2026-07-19', amount: -187.36, description: 'פרטנר' });
      delete (noId as { identifier?: string }).identifier;

      const settled = lookupWith([
        {
          ynabAccountId: 'acct-1',
          providerKey: providerKey(noId),
          ynabTransactionId: 'ynab-partner',
          at: '2026-07-24T15:37:00.000Z',
        },
      ]);

      const result = matchTransactions([noId], [pendingYnab()], { ...OPTS, decisions: settled });

      expect(result.stats.matched).toBe(1);
    });

    // ── A pending card charge reconciled BEFORE the card company posted it ──────────────
    // A Visa Cal case (DECISIONS #104): a charge still pending at the card company has no identifier,
    // so its reconciliation was keyed by the fallback `date|amount|description`. Minutes later
    // Cal posted it as a new row: an identifier, a date one day earlier, a shorter description.
    // Its key changed, the old owner vanished from the fetch, and the ledger still read the YNAB
    // row as "another bank row's". Every tier refused it, so the posted row came back as NEW on
    // every sync, and importing it only made YNAB merge it into that same row (link icon).
    describe('a pending (no-identifier) charge reconciled before the card posted it', () => {
      const pendingCharge = (): ProviderTransaction => {
        const tx = createProviderTx({
          date: '2026-11-15',
          amount: -1400,
          description: 'Office Hub Ltd Springfield',
        });
        delete (tx as { identifier?: string }).identifier;
        return tx;
      };
      const postedCharge = (overrides: Partial<ProviderTransaction> = {}) =>
        createProviderTx({
          identifier: '30000000001',
          date: '2026-11-14',
          amount: -1400,
          description: 'officehub.example',
          ...overrides,
        });
      /** The row the pending charge was imported as, then reconciled with (cleared by it). */
      const reconciledRow = (overrides: Partial<YnabTransaction> = {}) =>
        createYnabTx({
          id: 'ynab-office',
          date: '2026-11-15',
          amount: -1400000,
          payee_name: 'Office Hub',
          cleared: 'cleared',
          import_id: null,
          ...overrides,
        });
      const ledgerFor = (owner: ProviderTransaction) =>
        lookupWith([
          syncDecision({
            providerKey: providerKey(owner),
            ynabTransactionId: 'ynab-office',
            bankAmount: -1400000,
            at: '2026-11-15T18:59:31.386Z',
          }),
        ]);

      it('matches the posted row to the YNAB row the pending charge was reconciled with', () => {
        const result = matchTransactions([postedCharge()], [reconciledRow()], {
          provider: 'visaCal',
          decisions: ledgerFor(pendingCharge()),
        });

        expect(result.stats).toMatchObject({ matched: 1, new: 0, pending: 0 });
        expect(result.matchedTransactions[0]?.ynab.id).toBe('ynab-office');
      });

      it('still matches it after YNAB merged a re-import of the posted row into that row', () => {
        const merged = reconciledRow({ matched_transaction_id: 'ynab-hidden-import' });

        const result = matchTransactions([postedCharge()], [merged], {
          provider: 'visaCal',
          decisions: ledgerFor(pendingCharge()),
        });

        expect(result.stats).toMatchObject({ matched: 1, new: 0, pending: 0 });
      });

      it('keeps the row reserved while the pending charge itself is still fetched (every order)', () => {
        const pending = pendingCharge();
        // A genuinely different charge that the cleared tier would otherwise hand the row to.
        const lookalike = postedCharge({ identifier: '30000000002', date: '2026-11-15' });
        for (const order of [
          [pending, lookalike],
          [lookalike, pending],
        ]) {
          const result = matchTransactions(order, [reconciledRow()], {
            provider: 'visaCal',
            decisions: ledgerFor(pending),
          });

          expect(result.matchedTransactions.map((m) => [m.provider, m.ynab.id])).toEqual([
            [pending, 'ynab-office'],
          ]);
          expect(result.newTransactions).toEqual([lookalike]);
        }
      });

      it('once the pending charge is gone, gives the row to exactly one of two lookalikes (every order)', () => {
        const posted = postedCharge();
        const lookalike = postedCharge({ identifier: '30000000002', description: 'other' });
        for (const order of [
          [posted, lookalike],
          [lookalike, posted],
        ]) {
          const result = matchTransactions(order, [reconciledRow()], {
            provider: 'visaCal',
            decisions: ledgerFor(pendingCharge()),
          });

          // Two bank rows, one YNAB row: one is matched, the other is offered as new.
          expect(result.matchedTransactions).toHaveLength(1);
          expect(result.matchedTransactions[0]?.ynab.id).toBe('ynab-office');
          expect(result.newTransactions).toHaveLength(1);
          expect(
            [result.matchedTransactions[0]!.provider, result.newTransactions[0]!]
              .map((t) => t.identifier)
              .sort()
          ).toEqual(['30000000001', '30000000002']);
        }
      });

      it('an owner WITH an identifier still holds its row when it is missing from the fetch', () => {
        // It may only have aged out of the fetch window; a different charge must not take its row.
        const identifiedOwner = postedCharge({ identifier: '30000000009', date: '2026-11-15' });

        const result = matchTransactions([postedCharge()], [reconciledRow()], {
          provider: 'visaCal',
          decisions: ledgerFor(identifiedOwner),
        });

        expect(result.stats).toMatchObject({ matched: 0, new: 1 });
      });
    });

    // ── Two bank rows sharing one ledger key ────────────────────────────────────────────
    // Hapoalim: two payments to one payee (המוסך) on 2026-09-01 carry ONE
    // reference (40000303) and differ only in amount (−2800 / −1900). `providerKey` is
    // `{identifier}|{date}`, so after the −2800 one was reconciled onto the scheduled YNAB row
    // BOTH bank rows carried the settled key. The bank returns −1900 first; it claimed the −2800
    // YNAB row at priority 1.5 and was silently `matched` (never imported), while the real owner
    // (−2800) came back as `new` on every sync. Replayed against YNAB rows and a ledger of that shape.
    describe('two bank rows sharing one ledger key (same reference, same day)', () => {
      const garage = (amount: number) =>
        createProviderTx({
          identifier: '40000303',
          date: '2026-09-01',
          amount,
          description: 'המוסך',
        });
      const reconciledRow = (overrides: Partial<YnabTransaction> = {}) =>
        createYnabTx({
          id: 'sched-garage_2026-09-01',
          date: '2026-09-01',
          amount: -2800000,
          payee_name: 'המוסך',
          cleared: 'cleared',
          import_id: null,
          category_id: 'cat-edu',
          ...overrides,
        });
      /** Ledger entries for the −2800 bank row; `bankAmount` omitted = a pre-2026-09-27 entry. */
      const settledOnto = (ids: string | string[], bankAmount?: number) =>
        lookupWith(
          [ids].flat().map((ynabTransactionId) =>
            syncDecision({
              providerKey: providerKey(garage(-2800)),
              ynabTransactionId,
              ...(bankAmount === undefined ? {} : { bankAmount }),
            })
          )
        );

      it.each([
        ['the sibling first (the bank fetch order)', [-1900, -2800]],
        ['the owner first', [-2800, -1900]],
      ])(
        'hands the reconciled row to the bank row whose amount it carries — %s',
        (_label, amounts) => {
          const result = matchTransactions(amounts.map(garage), [reconciledRow()], {
            ...OPTS,
            provider: 'hapoalim',
            decisions: settledOnto(reconciledRow().id),
          });

          expect(result.matchedTransactions.map((m) => [m.provider.amount, m.ynab.id])).toEqual([
            [-2800, reconciledRow().id],
          ]);
          expect(result.newTransactions.map((t) => t.amount)).toEqual([-1900]);
          expect(result.stats.pending).toBe(0);
        }
      );

      it('still bridges a single claimant whose reconciled YNAB row kept a different amount', () => {
        // A fuzzy-tier (±400 ILS) or split reconciliation: the YNAB row never reads bank truth.
        const result = matchTransactions(
          [garage(-2800)],
          [reconciledRow({ amount: -2877000, cleared: 'uncleared' })],
          { ...OPTS, provider: 'hapoalim', decisions: settledOnto(reconciledRow().id) }
        );

        expect(result.stats.matched).toBe(1);
        expect(result.stats.new).toBe(0);
        expect(result.stats.pending).toBe(0);
      });

      it('refuses to guess when several key-sharing rows could own an off-amount reconciled row', () => {
        const result = matchTransactions(
          [garage(-1900), garage(-2800)],
          [reconciledRow({ amount: -2877000, cleared: 'cleared' })],
          { ...OPTS, provider: 'hapoalim', decisions: settledOnto(reconciledRow().id) }
        );

        // Neither is silently swallowed: both surface for review.
        expect(result.stats.matched).toBe(0);
        expect(result.newTransactions.map((t) => t.amount)).toEqual([-1900, -2800]);
      });

      it('never lets an UNRELATED same-amount row take a reconciled, now-cleared row (priority 2)', () => {
        // Reconciled rows are imported `cleared`, which exposes them to the cleared exact-amount
        // tier. A different reference with the same amount, ±1 day, listed first must not claim
        // it — the owner would be re-created as a duplicate and the other row swallowed.
        const unrelated = createProviderTx({
          identifier: '99999999',
          date: '2026-09-02',
          amount: -2800,
          description: 'המוסך',
        });
        const result = matchTransactions([unrelated, garage(-2800)], [reconciledRow()], {
          ...OPTS,
          provider: 'hapoalim',
          decisions: settledOnto(reconciledRow().id),
        });

        expect(result.matchedTransactions.map((m) => [m.provider.identifier, m.ynab.id])).toEqual([
          ['40000303', reconciledRow().id],
        ]);
        expect(result.newTransactions.map((t) => t.identifier)).toEqual(['99999999']);
      });

      it('a key-only entry shared by siblings is not handed to the sibling whose amount it does not read', () => {
        // The owner (−2800) matched a DIFFERENT cleared row; the reconciled row reads an off
        // amount. A pre-`bankAmount` entry cannot name the owner, and −1900 does not match the
        // row's amount — handing it the reconciled row would swallow it.
        const other = createYnabTx({
          id: 'other-row',
          date: '2026-09-01',
          amount: -2800000,
          cleared: 'cleared',
          import_id: null,
        });
        const result = matchTransactions(
          [garage(-2800), garage(-1900)],
          [other, reconciledRow({ amount: -2877000 })],
          { ...OPTS, provider: 'hapoalim', decisions: settledOnto(reconciledRow().id) }
        );

        expect(result.matchedTransactions.map((m) => m.ynab.id)).toEqual(['other-row']);
        expect(result.newTransactions.map((t) => t.amount)).toEqual([-1900]);
      });

      // ── Entries that record the bank amount (written from 2026-09-27) ──────────────────

      it('matches the owner of an OFF-amount reconciliation even when its sibling matched first', () => {
        // /code-review finding 1: the sibling −1900 was imported as new (it carries its own
        // import id) and matches first; the owner's reconciled row still reads −2877 (a fuzzy
        // reconciliation writes no amount). The recorded bank amount names the owner outright.
        const siblingRow = createYnabTx({
          id: 'created-1900',
          date: '2026-09-01',
          amount: -1900000,
          cleared: 'cleared',
          import_id: generateImportId(garage(-1900), 'hapoalim') ?? null,
        });
        const offAmount = reconciledRow({ amount: -2877000, cleared: 'uncleared' });

        const result = matchTransactions([garage(-1900), garage(-2800)], [siblingRow, offAmount], {
          ...OPTS,
          provider: 'hapoalim',
          decisions: settledOnto(reconciledRow().id, -2800000),
        });

        expect(result.matchedTransactions.map((m) => [m.provider.amount, m.ynab.id])).toEqual([
          [-1900, 'created-1900'],
          [-2800, offAmount.id],
        ]);
        expect(result.stats.pending).toBe(0);
        expect(result.stats.new).toBe(0);
      });

      it("never lets a same-key sibling fuzzy-claim the owner's off-amount reconciled row", () => {
        // /code-review finding 4: −103 was reconciled (fuzzy) onto a pending −102 row. The −100
        // sibling is within the fuzzy tolerance and shares the key, so on the key alone it was not "other".
        const pending102 = reconciledRow({ amount: -102000, cleared: 'uncleared' });
        const result = matchTransactions([garage(-100), garage(-103)], [pending102], {
          ...OPTS,
          provider: 'hapoalim',
          decisions: settledOnto(reconciledRow().id, -103000),
        });

        expect(result.matchedTransactions.map((m) => [m.provider.amount, m.ynab.id])).toEqual([
          [-103, pending102.id],
        ]);
        expect(result.pendingMatches).toEqual([]);
        expect(result.newTransactions.map((t) => t.amount)).toEqual([-100]);
      });

      it('a sole row reconciled off-amount claims its row at 1.5, before an unrelated same-amount row', () => {
        // /code-review finding 3: when 1.5 required the amount, the owner fell through to the
        // cleared exact-amount tier and took an UNRELATED −2800 row.
        const unrelated = createYnabTx({
          id: 'unrelated-row',
          date: '2026-09-01',
          amount: -2800000,
          cleared: 'cleared',
          import_id: null,
        });
        const offAmount = reconciledRow({ amount: -2877000, cleared: 'uncleared' });
        const result = matchTransactions([garage(-2800)], [unrelated, offAmount], {
          ...OPTS,
          provider: 'hapoalim',
          decisions: settledOnto(offAmount.id), // an entry WITHOUT bankAmount (an older ledger)
        });

        expect(result.matchedTransactions.map((m) => m.ynab.id)).toEqual([offAmount.id]);
      });

      it('still matches its own row when the provider RESTATES the amount after reconciliation', () => {
        // Security review: a foreign-currency card charge settles at a new amount, same
        // identifier and date. `bankAmount` only breaks ties between same-key SIBLINGS; with no
        // sibling in the fetch the key alone settles, exactly as before — else every tier refused
        // the row and it was created a second time.
        const restated = matchTransactions(
          [garage(-2943.1)],
          [reconciledRow({ amount: -2800000, cleared: 'cleared' })],
          { ...OPTS, provider: 'hapoalim', decisions: settledOnto(reconciledRow().id, -2800000) }
        );

        expect(restated.matchedTransactions.map((m) => m.ynab.id)).toEqual([reconciledRow().id]);
        expect(restated.stats.new).toBe(0);
      });

      it('pairs each half of a same-key ccSplit pair with ITS reconciled YNAB row', () => {
        // `4000606|2026-09-02` — Cal-7104 −478.25 and VISA-7102 −1129.84, two ledger
        // entries under one key. Bank order puts the larger one first.
        const card = (amount: number) =>
          createProviderTx({
            identifier: '4000606',
            date: '2026-09-02',
            amount,
            description: 'כרטיסי אשראי ל',
          });
        const cal7104 = createYnabTx({
          id: 'cc0000a1_t_2026-09-02',
          date: '2026-09-02',
          amount: -478250,
          cleared: 'uncleared',
          import_id: null,
          transfer_account_id: 'cal-7104',
        });
        const visa = createYnabTx({
          id: 'cc0000a2_t_2026-09-02',
          date: '2026-09-02',
          amount: -1129840,
          cleared: 'uncleared',
          import_id: null,
          transfer_account_id: 'visa-7102',
        });
        const settled = lookupWith(
          [cal7104.id, visa.id].map((ynabTransactionId) =>
            syncDecision({ providerKey: providerKey(card(-478.25)), ynabTransactionId })
          )
        );

        const result = matchTransactions([card(-1129.84), card(-478.25)], [cal7104, visa], {
          ...OPTS,
          provider: 'hapoalim',
          decisions: settled,
        });

        expect(result.matchedTransactions.map((m) => [m.provider.amount, m.ynab.id])).toEqual([
          [-1129.84, visa.id],
          [-478.25, cal7104.id],
        ]);
      });
    });
  });

  // ── Re-offering an import_id match YNAB left Uncategorized ──────────────────────────────
  // An import (import_id ys:visaCal:30000000370) carried YNAB's unassignable "Split" pseudo-category as a
  // plain categoryId; YNAB accepted the create and silently left the row Uncategorized. Because
  // the match happens at PRIORITY 1 (import_id, before any other check runs), that row could
  // never resurface for the user to fix — on any future sync, forever — without this rule.
  describe('re-offering an uncategorized import_id match', () => {
    it('routes an import_id match with category_id: null to pendingMatches, not matchedTransactions', () => {
      const provider = [createProviderTx({ identifier: '30000000370' })];
      const ynab = [
        createYnabTx({ id: 'ynab-insurer', import_id: 'ys:bank:30000000370', category_id: null }),
      ];

      const result = matchTransactions(provider, ynab, OPTS);

      expect(result.stats.matched).toBe(0);
      expect(result.stats.pending).toBe(1);
      expect(result.matchedTransactions).toHaveLength(0);
      expect(result.pendingMatches).toHaveLength(1);
      expect(result.pendingMatches[0]?.ynab.id).toBe('ynab-insurer');
    });

    it('stays matchedTransactions when the pair is already settled (durability guard)', () => {
      const provider = [createProviderTx({ identifier: '30000000370' })];
      const ynab = [
        createYnabTx({ id: 'ynab-insurer', import_id: 'ys:bank:30000000370', category_id: null }),
      ];
      const settled = buildDecisionLookup({
        schemaVersion: DECISION_SCHEMA_VERSION,
        decisions: [
          {
            ynabAccountId: 'acct-1',
            providerKey: providerKey(provider[0]!),
            ynabTransactionId: 'ynab-insurer',
            at: '2026-07-25T00:00:00.000Z',
          },
        ],
      });

      const result = matchTransactions(provider, ynab, { ...OPTS, decisions: settled });

      expect(result.stats.matched).toBe(1);
      expect(result.stats.pending).toBe(0);
      expect(result.matchedTransactions[0]?.ynab.id).toBe('ynab-insurer');
    });

    it('re-offers it when the user only SKIPPED the pair — nothing was recorded', () => {
      // The guard above is durability for a row we IMPORTED. A skip records nothing (see
      // sync-decisions.ts), so the uncategorized row comes back for categorizing.
      const provider = [createProviderTx({ identifier: '30000000370' })];
      const ynab = [
        createYnabTx({ id: 'ynab-insurer', import_id: 'ys:bank:30000000370', category_id: null }),
      ];

      const result = matchTransactions(provider, ynab, {
        ...OPTS,
        decisions: EMPTY_DECISION_LOOKUP,
      });

      expect(result.stats.matched).toBe(0);
      expect(result.stats.pending).toBe(1);
    });

    it('regression: an import_id match with a real category stays matchedTransactions', () => {
      const provider = [createProviderTx({ identifier: '30000000370' })];
      const ynab = [
        createYnabTx({
          id: 'ynab-insurer',
          import_id: 'ys:bank:30000000370',
          category_id: 'cat-medical',
        }),
      ];

      const result = matchTransactions(provider, ynab, OPTS);

      expect(result.stats.matched).toBe(1);
      expect(result.stats.pending).toBe(0);
    });

    it('leaves a split parent (unassignable category_id, subtransactions present) matched', () => {
      const provider = [createProviderTx({ identifier: '30000000370' })];
      const ynab = [
        createYnabTx({
          id: 'ynab-split',
          import_id: 'ys:bank:30000000370',
          category_id: 'ynab-split-pseudo-id', // NOT null — YNAB's unassignable "Split" id
          subtransactions: [
            {
              id: 'sub1',
              amount: -40000,
              category_id: 'cat-a',
              category_name: 'A',
              memo: null,
              payee_name: null,
              transfer_account_id: null,
            },
            {
              id: 'sub2',
              amount: -60000,
              category_id: 'cat-b',
              category_name: 'B',
              memo: null,
              payee_name: null,
              transfer_account_id: null,
            },
          ] satisfies YnabSubTransaction[],
        }),
      ];

      const result = matchTransactions(provider, ynab, OPTS);

      expect(result.stats.matched).toBe(1);
      expect(result.stats.pending).toBe(0);
    });

    it('never re-offers a transfer as a pending update (infinite-nag guard)', () => {
      const provider = [createProviderTx({ identifier: '30000000370' })];
      const ynab = [
        createYnabTx({
          id: 'ynab-transfer',
          import_id: 'ys:bank:30000000370',
          category_id: null,
          transfer_account_id: 'acct-savings',
        }),
      ];

      const result = matchTransactions(provider, ynab, OPTS);

      expect(result.stats.matched).toBe(1);
      expect(result.stats.pending).toBe(0);
      expect(result.matchedTransactions[0]?.ynab.id).toBe('ynab-transfer');
    });
  });

  // ── The import_id tier must use the account's own provider ─────────────────────────
  // Regression cover: `generateImportId` defaulted the provider to 'bank', so this tier looked
  // for `ys:bank:<id>` while every writer emits `ys:<provider>:<id>` — the tier was DEAD in
  // production since day one; every row silently fell through to the date+amount tiers.
  describe('import_id matching uses the account provider', () => {
    // `createProviderTx` defaults to 2025-01-15; the YNAB rows below sit inside the legacy
    // candidates' ±MATCH_LOOKBACK_DAYS window while their AMOUNTS deliberately do not match, so
    // each case still proves the import_id tier — not the date+amount tier — did the matching.
    it('uses the provider from options to build the import_id it looks for', () => {
      const provider = [createProviderTx({ identifier: '30000000370', amount: -412.36 })];
      const ynab = [
        createYnabTx({
          import_id: 'ys:visaCal:30000000370',
          amount: -1000,
          date: '2025-01-16',
          cleared: 'cleared',
          category_id: 'cat-1',
        }),
      ];

      const result = matchTransactions(provider, ynab, { provider: 'visaCal' });

      expect(result.stats.matched).toBe(1);
      expect(result.stats.new).toBe(0);
    });

    it('bridges a legacy ys:onezr: id (first-36 truncation, retired create-onezero-session.ts)', () => {
      const identifier = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
      const legacyId = `ys:onezr:${identifier}`.slice(0, 36);
      const provider = [createProviderTx({ identifier, amount: -50 })];
      const ynab = [
        createYnabTx({
          import_id: legacyId,
          amount: -1000,
          date: '2025-01-16',
          cleared: 'cleared',
          category_id: 'cat-1',
        }),
      ];

      expect(matchTransactions(provider, ynab, { provider: 'oneZero' }).stats.matched).toBe(1);
    });

    it('bridges a legacy ys:isrcrd: id the same way', () => {
      const identifier = '900007109123456789012345678901234';
      const legacyId = `ys:isrcrd:${identifier}`.slice(0, 36);
      const provider = [createProviderTx({ identifier, amount: -50 })];
      const ynab = [
        createYnabTx({
          import_id: legacyId,
          amount: -1000,
          date: '2025-01-16',
          cleared: 'cleared',
          category_id: 'cat-1',
        }),
      ];

      expect(matchTransactions(provider, ynab, { provider: 'isracard' }).stats.matched).toBe(1);
    });

    it('never lets two provider rows claim one YNAB row by import_id', () => {
      const provider = [
        createProviderTx({ identifier: '7788990', date: '2025-05-10', amount: -120 }),
        createProviderTx({ identifier: '7788990', date: '2025-06-10', amount: -120 }),
      ];
      const ynab = [
        createYnabTx({
          import_id: 'ys:max:7788990',
          amount: -120000,
          date: '2025-05-10',
          cleared: 'cleared',
          category_id: 'cat-1',
        }),
      ];

      const result = matchTransactions(provider, ynab, { provider: 'max' });

      expect(result.stats.matched).toBe(1);
      expect(result.stats.new).toBe(1);
    });

    it('an import_id match that is a split parent stays matched even with category_id null', () => {
      const provider = [createProviderTx({ identifier: 'split-1' })];
      const ynab = [
        createYnabTx({
          import_id: 'ys:bank:split-1',
          category_id: null,
          subtransactions: [
            subTx({ id: 'a', amount: -60000 }),
            subTx({ id: 'b', amount: -40000, category_id: 'cat-b' }),
          ],
        }),
      ];

      const result = matchTransactions(provider, ynab, { provider: 'bank' });

      expect(result.stats.matched).toBe(1);
      expect(result.stats.pending).toBe(0);
    });
  });
});

// ── The legacy-id date guard and the restatement-repair tier ──────────────────────────────
// Both exist because the import id now carries date + amount. `ys:<provider>:<identifier>` (the
// form every row already in YNAB carries) stays a candidate so nothing is re-created — but a
// recurring Hapoalim reference is reused every month, so an unguarded legacy hit would let THIS
// month's row claim LAST month's YNAB row and vanish as `matched`.
describe('import_id matching — legacy forms are date-guarded', () => {
  const cleared = { cleared: 'cleared' as const, category_id: 'cat-1' };

  it("does not let this month's row claim last month's row through the legacy id", () => {
    // July's ביטוח רכב is in YNAB under ys:hapoalim:40000101. August's carries the same
    // identifier; without the guard it matches and is silently never offered.
    const provider = [
      createProviderTx({ identifier: '40000101', date: '2026-08-20', amount: 318 }),
    ];
    const ynab = [
      createYnabTx({
        import_id: 'ys:hapoalim:40000101',
        date: '2026-07-19',
        amount: 318000,
        ...cleared,
      }),
    ];

    const result = matchTransactions(provider, ynab, { provider: 'hapoalim' });

    expect(result.stats.matched).toBe(0);
    expect(result.stats.new).toBe(1);
  });

  it('still bridges a legacy id within MATCH_LOOKBACK_DAYS, amount edits included', () => {
    const provider = [
      createProviderTx({ identifier: '40000101', date: '2026-07-19', amount: 318 }),
    ];
    const ynab = [
      createYnabTx({
        import_id: 'ys:hapoalim:40000101',
        date: '2026-07-21', // 2 days out — the user moved it in YNAB
        amount: -999000, // and edited the amount
        ...cleared,
      }),
    ];

    expect(matchTransactions(provider, ynab, { provider: 'hapoalim' }).stats.matched).toBe(1);
  });

  it('matches the exact new-form id however far the YNAB row was moved', () => {
    // The id in YNAB does not change when the row is edited, so 1a needs no date guard.
    const provider = [
      createProviderTx({ identifier: '40000101', date: '2026-08-20', amount: 318 }),
    ];
    const ynab = [
      createYnabTx({
        import_id: 'ys:hapoalim:260820.40000101.318000',
        date: '2020-01-01',
        amount: -1000,
        ...cleared,
      }),
    ];

    expect(matchTransactions(provider, ynab, { provider: 'hapoalim' }).stats.matched).toBe(1);
  });
});

describe('import_id matching — exact ids are reserved before any date+amount tier', () => {
  // Y was imported on an earlier sync, so YNAB holds a cleared row R carrying Y's exact id.
  // X is a different, new charge of the SAME amount within a day of Y. Whichever order the
  // provider returns them in, R belongs to Y and X must be offered as new.
  const AMOUNT = -80;
  const bankY = (overrides: Partial<ProviderTransaction> = {}): ProviderTransaction =>
    createProviderTx({ identifier: 'id-y', amount: AMOUNT, description: 'Y', ...overrides });
  const bankX = (overrides: Partial<ProviderTransaction> = {}): ProviderTransaction =>
    createProviderTx({ identifier: 'id-x', amount: AMOUNT, description: 'X', ...overrides });
  const rowFor = (y: ProviderTransaction): YnabTransaction =>
    createYnabTx({
      id: 'ynab-r',
      date: y.date,
      amount: toMilliunits(y.amount),
      import_id: generateImportId(y, 'hapoalim') ?? null,
      cleared: 'cleared',
      category_id: 'cat-1',
    });
  const OPTS_H = { provider: 'hapoalim' } as const;

  it('keeps Y on its own row when the NEWER X is listed first', () => {
    const y = bankY({ date: '2026-08-10' });
    const x = bankX({ date: '2026-08-11' });
    const r = rowFor(y);

    const result = matchTransactions([x, y], [r], OPTS_H);

    expect(result.matchedTransactions).toEqual([{ provider: y, ynab: r }]);
    expect(result.newTransactions).toEqual([x]);
    expect(result.pendingMatches).toEqual([]);
  });

  it('keeps Y on its own row when the OLDER X is listed first (mirrored dates)', () => {
    const y = bankY({ date: '2026-08-11' });
    const x = bankX({ date: '2026-08-10' });
    const r = rowFor(y);

    const result = matchTransactions([x, y], [r], OPTS_H);

    expect(result.matchedTransactions).toEqual([{ provider: y, ynab: r }]);
    expect(result.newTransactions).toEqual([x]);
    expect(result.pendingMatches).toEqual([]);
  });

  it('keeps Y on its own row when X shares its day and differs only by identifier', () => {
    const y = bankY({ date: '2026-08-10' });
    const x = bankX({ date: '2026-08-10' });
    const r = rowFor(y);

    const result = matchTransactions([x, y], [r], OPTS_H);

    expect(result.matchedTransactions).toEqual([{ provider: y, ynab: r }]);
    expect(result.newTransactions).toEqual([x]);
    expect(result.pendingMatches).toEqual([]);
  });

  it('pairs the same rows for every permutation of the provider rows', () => {
    const y = bankY({ date: '2026-08-10' });
    const x = bankX({ date: '2026-08-11' });
    const other = createProviderTx({
      identifier: 'id-o',
      amount: -5,
      description: 'Other',
      date: '2026-08-10',
    });
    const r = rowFor(y);
    const rows = [x, y, other];
    const permutations = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];

    const normalised = permutations.map((order) => {
      const result = matchTransactions(
        order.map((i) => rows[i]!),
        [r],
        OPTS_H
      );
      return {
        matched: result.matchedTransactions.map((m) => [m.provider.identifier, m.ynab.id]).sort(),
        pending: result.pendingMatches.length,
        fresh: result.newTransactions.map((t) => t.identifier).sort(),
      };
    });

    for (const outcome of normalised) {
      expect(outcome).toEqual({
        matched: [['id-y', 'ynab-r']],
        pending: 0,
        fresh: ['id-o', 'id-x'],
      });
    }
  });

  it('does not double-claim: two rows with the SAME exact id take the one YNAB row once', () => {
    const first = bankY({ date: '2026-08-10', description: 'first' });
    const second = bankY({ date: '2026-08-10', description: 'second' });
    const r = rowFor(first);

    const result = matchTransactions([first, second], [r], OPTS_H);

    // Exactly one claim on R. The twin is not id-matched; it falls to the date+amount tiers,
    // finds R already claimed, and is offered as new (the behaviour on main before the pre-pass).
    expect(result.matchedTransactions).toEqual([{ provider: first, ynab: r }]);
    expect(result.newTransactions).toEqual([second]);
  });

  it('does not claim one YNAB row twice when the SAME row object is passed twice', () => {
    const b = bankY({ date: '2026-08-10' });
    const r0 = rowFor(b);

    const result = matchTransactions([b, b], [r0], OPTS_H);

    expect(result.matchedTransactions).toEqual([{ provider: b, ynab: r0 }]);
    expect(result.newTransactions).toEqual([b]);
  });

  it('gives the same row object passed twice one YNAB row each when two carry its id', () => {
    const b = bankY({ date: '2026-08-10' });
    const r0 = rowFor(b);
    const r1 = { ...rowFor(b), id: 'ynab-r1' };

    const result = matchTransactions([b, b], [r0, r1], OPTS_H);

    expect(result.matchedTransactions).toEqual([
      { provider: b, ynab: r0 },
      { provider: b, ynab: r1 },
    ]);
    expect(result.newTransactions).toEqual([]);
  });

  it('still lets a row take a YNAB row by date+amount when no other row owns that id', () => {
    const y = bankY({ date: '2026-08-10' });
    const r = createYnabTx({
      id: 'ynab-plain',
      date: '2026-08-11',
      amount: toMilliunits(AMOUNT),
      import_id: null,
      cleared: 'cleared',
      category_id: 'cat-1',
    });

    const result = matchTransactions([y], [r], OPTS_H);

    expect(result.matchedTransactions).toEqual([{ provider: y, ynab: r }]);
    expect(result.newTransactions).toEqual([]);
  });
});

describe('import_id matching — restatement repair (same row, new amount)', () => {
  const cleared = { cleared: 'cleared' as const, category_id: 'cat-1' };
  const bank = (amount: number) =>
    createProviderTx({ identifier: '30000000370', date: '2026-08-05', amount });
  /** The id this pipeline really wrote when the charge first posted at −412.36. */
  const asImported = generateImportId(bank(-412.36), 'visaCal')!;

  it('matches the row we already created when the provider re-states its amount', () => {
    const ynab = [
      createYnabTx({ import_id: asImported, date: '2026-08-05', amount: -412360, ...cleared }),
    ];

    const result = matchTransactions([bank(-480.12)], ynab, { provider: 'visaCal' });

    expect(result.stats.matched).toBe(1);
    expect(result.stats.new).toBe(0);
  });

  it('still matches when the restated amount takes a different number of digits', () => {
    // How much of the identifier fits depends on the amount's width, so the two ids share no
    // common prefix — the tier matches on provider + day + an identifier-suffix check instead.
    const ynab = [
      createYnabTx({ import_id: asImported, date: '2026-08-05', amount: -412360, ...cleared }),
    ];
    expect(generateImportId(bank(-1412.36), 'visaCal')).not.toContain(
      asImported.slice(0, asImported.lastIndexOf('.'))
    );

    expect(matchTransactions([bank(-1412.36)], ynab, { provider: 'visaCal' }).stats.matched).toBe(
      1
    );
  });

  it('does not let one identifier claim a row whose id encodes a DIFFERENT identifier ending in it', () => {
    // The id's identifier tail is truncated to whatever the amount leaves room for, so a bare
    // suffix test would let `1234` claim a row encoding `234`. The tier rebuilds the whole id.
    const ynab = [
      createYnabTx({
        import_id: generateImportId(
          createProviderTx({ identifier: '234', date: '2026-08-05', amount: -10 }),
          'max'
        )!,
        date: '2026-08-05',
        amount: -10000,
        ...cleared,
      }),
    ];
    const other = createProviderTx({ identifier: '1234', date: '2026-08-05', amount: -20 });

    const result = matchTransactions([other], ynab, { provider: 'max' });

    expect(result.stats.matched).toBe(0);
    expect(result.stats.new).toBe(1);
  });

  it('declines when two unmatched rows could both reproduce the same id, either order', () => {
    // The pass-2 placement only protects the rightful owner while it wins its row in PASS 1 — and
    // that is exactly what fails when the OWNER is the restated one. Here A's amount was restated
    // AND B shares its identifier and date, so neither hits pass 1 and both reach this tier
    // unclaimed. Since the tier reads the amount off the CANDIDATE's id, both reproduce A's id
    // byte-for-byte. Claiming on that would silently classify B as `matched` (never offered) and
    // send A to `new` as a real duplicate. Ambiguous: the tier must decline and offer both.
    const restatedA = createProviderTx({
      identifier: '40000404',
      date: '2026-08-05',
      amount: -1030,
    });
    const siblingB = createProviderTx({
      identifier: '40000404',
      date: '2026-08-05',
      amount: -362.18,
    });
    const ynab = [
      createYnabTx({
        id: 'y-a',
        import_id: 'ys:hapoalim:260805.40000404.-1187420',
        date: '2026-08-05',
        amount: -1187420,
        ...cleared,
      }),
    ];

    for (const rows of [
      [restatedA, siblingB],
      [siblingB, restatedA],
    ]) {
      const result = matchTransactions(rows, ynab, { provider: 'hapoalim' });
      expect(result.stats.matched).toBe(0);
      expect(result.newTransactions.map((t) => t.amount).sort()).toEqual([-1030, -362.18]);
    }
  });

  it('never lets one of two rows sharing an identifier mis-claim the other through a LEGACY id, either order', () => {
    // The same-payee pair as it sits in the budget: ONE of the two is in YNAB under the old
    // identifier-only id (the other was refused as a duplicate — the bug this PR fixes). A
    // legacy id cannot tell them apart on its own, so without an amount check in pass 1 the
    // FIRST row processed claims the YNAB row: the -362.18 row would be silently swallowed as
    // `matched` and the -1187.42 row re-created as a real duplicate.
    const big = createProviderTx({ identifier: '40000404', date: '2026-08-05', amount: -1187.42 });
    const small = createProviderTx({ identifier: '40000404', date: '2026-08-05', amount: -362.18 });
    const ynab = [
      createYnabTx({
        id: 'y-big',
        import_id: 'ys:hapoalim:40000404',
        date: '2026-08-05',
        amount: -1187420,
        ...cleared,
      }),
    ];

    for (const rows of [
      [big, small],
      [small, big],
    ]) {
      const result = matchTransactions(rows, ynab, { provider: 'hapoalim' });
      expect(result.matchedTransactions[0]?.provider.amount).toBe(-1187.42);
      expect(result.newTransactions).toHaveLength(1);
      expect(result.newTransactions[0]?.amount).toBe(-362.18);
    }
  });

  it('never lets one of two rows sharing (identifier, date) mis-claim the other, either order', () => {
    // The same-payee pair: same identifier and date, different amounts. Only the -1187.42 row is in
    // YNAB, so the -362.18 row must be offered as new — regardless of which is processed first.
    const big = createProviderTx({ identifier: '40000404', date: '2026-08-05', amount: -1187.42 });
    const small = createProviderTx({ identifier: '40000404', date: '2026-08-05', amount: -362.18 });
    const ynab = [
      createYnabTx({
        import_id: generateImportId(big, 'hapoalim')!,
        date: '2026-08-05',
        amount: -1187420,
        ...cleared,
      }),
    ];

    for (const rows of [
      [big, small],
      [small, big],
    ]) {
      const result = matchTransactions(rows, ynab, { provider: 'hapoalim' });
      expect(result.stats.matched).toBe(1);
      expect(result.stats.new).toBe(1);
      expect(result.matchedTransactions[0]?.provider.amount).toBe(-1187.42);
      expect(result.newTransactions[0]?.amount).toBe(-362.18);
    }
  });
});

describe('schedule-merged rows — YNAB matched our import into a scheduled transaction', () => {
  // A −95 subscription charge (bank date 09-23) was imported, and
  // YNAB merged it into the monthly scheduled occurrence dated 09-27. The visible row carries
  // `matched_transaction_id` and NO import_id (the hidden imported row holds ours and the list
  // endpoint never returns it), 4 days off — so every earlier tier missed it and it came back as
  // `new` on every sync.
  const bank = (overrides: Partial<ProviderTransaction> = {}) =>
    createProviderTx({
      identifier: '30000002652',
      date: '2026-09-23',
      amount: -95,
      description: 'שירות סטרימינג מנויים',
      ...overrides,
    });
  const merged = (overrides: Partial<YnabTransaction> = {}) =>
    createYnabTx({
      id: 'aa000006-0000-4000-8000-000000000006_2026-09-27',
      date: '2026-09-27',
      amount: -95000,
      payee_name: 'שירות סטרימינג',
      import_id: null,
      cleared: 'cleared',
      category_id: 'cat-subs',
      matched_transaction_id: 'aa000009-0000-4000-8000-000000000009',
      ...overrides,
    });
  const OPTS_CAL = { provider: 'visaCal' } as const;

  it('matches the merged row 4 days off at the exact amount', () => {
    const result = matchTransactions([bank()], [merged()], OPTS_CAL);
    expect(result.stats.matched).toBe(1);
    expect(result.stats.new).toBe(0);
    expect(result.matchedTransactions[0]?.ynab.id).toBe(merged().id);
  });

  it('matches up to SCHEDULE_MATCH_DRIFT_DAYS away, and not one day further', () => {
    const edge = addDays('2026-09-23', SCHEDULE_MATCH_DRIFT_DAYS);
    const past = addDays('2026-09-23', SCHEDULE_MATCH_DRIFT_DAYS + 1);
    expect(matchTransactions([bank()], [merged({ date: edge })], OPTS_CAL).stats.matched).toBe(1);
    expect(matchTransactions([bank()], [merged({ date: past })], OPTS_CAL).stats.new).toBe(1);
  });

  it('never matches a different amount', () => {
    const result = matchTransactions([bank()], [merged({ amount: -121000 })], OPTS_CAL);
    expect(result.stats.new).toBe(1);
  });

  it('ignores a row without matched_transaction_id (an ordinary manual entry)', () => {
    const { matched_transaction_id: _drop, ...plain } = merged();
    expect(matchTransactions([bank()], [plain], OPTS_CAL).stats.new).toBe(1);
  });

  it('ignores a merged row that still carries an import_id (priority 1 owns those)', () => {
    const result = matchTransactions(
      [bank()],
      [merged({ import_id: 'ys:visaCal:260920.99999.-95000' })],
      OPTS_CAL
    );
    expect(result.stats.new).toBe(1);
  });

  it('declines when two merged rows could be the one (never guess)', () => {
    const result = matchTransactions(
      [bank()],
      [merged(), merged({ id: 'other_2026-09-20', date: '2026-09-20' })],
      OPTS_CAL
    );
    expect(result.stats.new).toBe(1);
    expect(result.stats.matched).toBe(0);
  });

  it('declines when two bank rows could claim the one merged row (never guess)', () => {
    const result = matchTransactions(
      [bank(), bank({ identifier: '30000002999', date: '2026-09-25' })],
      [merged()],
      OPTS_CAL
    );
    expect(result.stats.new).toBe(2);
    expect(result.stats.matched).toBe(0);
  });

  it('does not take a merged row the ledger says belongs to another bank row', () => {
    const decisions = buildDecisionLookup({
      schemaVersion: DECISION_SCHEMA_VERSION,
      decisions: [
        syncDecision({ providerKey: 'someone-else|2026-09-01', ynabTransactionId: merged().id }),
      ],
    });
    const result = matchTransactions([bank()], [merged()], { ...OPTS_CAL, decisions });
    expect(result.stats.new).toBe(1);
  });
});

describe('toYnabTransactions', () => {
  it('converts transactions with required category', () => {
    const categorized = [{ transaction: createProviderTx(), categoryId: 'cat-groceries' }];

    const result = toYnabTransactions(categorized, 'account-123', 'max');

    expect(result).toHaveLength(1);
    expect(result[0]?.account_id).toBe('account-123');
    expect(result[0]?.amount).toBe(-100000);
    expect(result[0]?.category_id).toBe('cat-groceries');
    expect(result[0]?.import_id).toBe('ys:max:250115.provider-123.-100000');
  });

  it('throws error when category_id is missing', () => {
    const categorized = [{ transaction: createProviderTx(), categoryId: '' }];

    expect(() => toYnabTransactions(categorized, 'account-123', 'max')).toThrow(
      'Transaction missing category_id'
    );
  });

  it('includes memo when present', () => {
    const categorized = [
      {
        transaction: createProviderTx({ memo: 'Payment 1/3' }),
        categoryId: 'cat-123',
      },
    ];

    const result = toYnabTransactions(categorized, 'account-123', 'max');

    expect(result[0]?.memo).toBe('Payment 1/3');
  });

  it('sets cleared to cleared (bank-posted) and approved to false', () => {
    const categorized = [{ transaction: createProviderTx(), categoryId: 'cat-123' }];

    const result = toYnabTransactions(categorized, 'account-123', 'max');

    // Bank-fetched rows are already posted → import them cleared (ready to reconcile),
    // unapproved (they land in YNAB's Approve queue for review).
    expect(result[0]?.cleared).toBe('cleared');
    expect(result[0]?.approved).toBe(false);
  });

  it('REGRESSION: a plain categorized row is byte-identical to the pre-split behavior', () => {
    const categorized = [
      { transaction: createProviderTx({ memo: 'Payment 1/3' }), categoryId: 'cat-groceries' },
    ];

    const result = toYnabTransactions(categorized, 'account-123', 'max');

    expect(result).toEqual([
      {
        account_id: 'account-123',
        date: '2025-01-15',
        amount: -100000,
        payee_name: 'Test Store',
        cleared: 'cleared',
        approved: false,
        category_id: 'cat-groceries',
        import_id: 'ys:max:250115.provider-123.-100000',
        memo: 'Payment 1/3',
      },
    ]);
    expect(result[0]).not.toHaveProperty('subtransactions');
  });

  it('emits category_id: null and subtransactions for a balanced split row', () => {
    const categorized = [
      {
        transaction: createProviderTx(), // amount: -100 -> -100000 milliunits
        categoryId: null,
        splitLines: [
          { lineId: 'sl-1', amount: -40000, categoryId: 'cat-a', categoryName: 'A', memo: null },
          {
            lineId: 'sl-2',
            amount: -60000,
            categoryId: 'cat-b',
            categoryName: 'B',
            memo: 'half',
          },
        ],
      },
    ];

    const result = toYnabTransactions(categorized, 'account-123', 'max');

    expect(result[0]?.category_id).toBeNull();
    expect(result[0]?.subtransactions).toEqual([
      { amount: -40000, category_id: 'cat-a' },
      { amount: -60000, category_id: 'cat-b', memo: 'half' },
    ]);
    // Unchanged fields still carried through.
    expect(result[0]?.import_id).toBe('ys:max:250115.provider-123.-100000');
    expect(result[0]?.cleared).toBe('cleared');
    expect(result[0]?.approved).toBe(false);
  });

  it('throws naming the description and date when a split is unbalanced', () => {
    const categorized = [
      {
        transaction: createProviderTx({ description: 'Cable Co', date: '2025-04-01' }),
        categoryId: null,
        splitLines: [
          { lineId: 'sl-1', amount: -40000, categoryId: 'cat-a', categoryName: 'A', memo: null },
          { lineId: 'sl-2', amount: -50000, categoryId: 'cat-b', categoryName: 'B', memo: null },
        ], // sums to -90000, total is -100000
      },
    ];

    expect(() => toYnabTransactions(categorized, 'account-123', 'max')).toThrow(/Cable Co/);
    expect(() => toYnabTransactions(categorized, 'account-123', 'max')).toThrow(/2025-04-01/);
  });

  describe('income-only category policy', () => {
    // -40000 groceries + 10000 RTA (disallowed) + -70000 groceries = -100000 == toMilliunits(-100)
    const outflowLines = [
      splitLine({
        lineId: 'sl-1',
        amount: -40000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
      }),
      splitLine({
        lineId: 'sl-2',
        amount: 10000,
        categoryId: RTA_ID,
        categoryName: 'Inflow: Ready to Assign',
      }),
      splitLine({
        lineId: 'sl-3',
        amount: -70000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
      }),
    ];

    it('throws for a balanced split with a disallowed line when given the snapshot', () => {
      const tx = createProviderTx({ amount: -100, description: 'Cable Co', date: '2025-04-01' });
      const categorized = [{ transaction: tx, categoryId: null, splitLines: outflowLines }];

      expect(() =>
        toYnabTransactions(categorized, 'account-123', 'max', { categories: CATEGORIES })
      ).toThrow(/income-only/);
    });

    it('does not throw for the same split when no snapshot is given (unchanged behavior)', () => {
      const tx = createProviderTx({ amount: -100 });
      const categorized = [{ transaction: tx, categoryId: null, splitLines: outflowLines }];

      expect(() => toYnabTransactions(categorized, 'account-123', 'max')).not.toThrow();
    });
  });
});

describe('toYnabTransferTransactions', () => {
  const XFER_DEFAULTS = { description: 'מקס איט פיננסי', identifier: 'provider-xfer-1' };

  it('builds a transfer with payee_id and NO category_id / payee_name', () => {
    const result = toYnabTransferTransactions(
      [{ transaction: createProviderTx(XFER_DEFAULTS), transferPayeeId: 'tp-max-7101' }],
      'account-poalim',
      'hapoalim'
    );

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      account_id: 'account-poalim',
      amount: -100000,
      payee_id: 'tp-max-7101',
      cleared: 'cleared',
      approved: false,
      import_id: 'ys:hapoalim:250115.er-xfer-1.-100000',
    });
    // A transfer must NOT carry a category or an external payee name.
    expect(result[0]?.category_id).toBeUndefined();
    expect(result[0]?.payee_name).toBeUndefined();
  });

  it('includes memo when present', () => {
    const result = toYnabTransferTransactions(
      [
        {
          transaction: createProviderTx({ ...XFER_DEFAULTS, memo: 'card payment' }),
          transferPayeeId: 'tp-1',
        },
      ],
      'acct',
      'hapoalim'
    );

    expect(result[0]?.memo).toBe('card payment');
  });
});

describe('toYnabTransferUpdates', () => {
  it('builds an update with payee_id and NO category_id / payee_name', () => {
    const result = toYnabTransferUpdates([
      {
        ynab: createYnabTx({ id: 'ynab-1' }),
        provider: createProviderTx(),
        transferPayeeId: 'tp-onezero',
      },
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: 'ynab-1', payee_id: 'tp-onezero', approved: false });
    expect(result[0]?.category_id).toBeUndefined();
    expect(result[0]?.payee_name).toBeUndefined();
  });

  it('writes the bank-truth date and amount onto the YNAB row (placeholder correction)', () => {
    // The transfer-placeholder tier matches with NO amount check — a placeholder carries an
    // ESTIMATE (a Max placeholder vs the bank's −600 debit). Importing the match is
    // what corrects the YNAB row, so the update body must carry the bank's date + amount.
    const result = toYnabTransferUpdates([
      {
        ynab: createYnabTx({ amount: -120000, date: '2025-01-16', cleared: 'uncleared' }),
        provider: createProviderTx({ amount: -95.5, date: '2025-01-14' }),
        transferPayeeId: 'tp-max',
      },
    ]);

    expect(result[0]?.date).toBe('2025-01-14');
    expect(result[0]?.amount).toBe(-95500);
  });

  it('writes no date/amount (and so no cleared) onto a categoryLocked row', () => {
    // A locked row can be a scheduled-occurrence split that arrived without its lines, so the
    // split check alone would miss it — YNAB would ignore the change and the row would be
    // cleared at its old amount.
    const [body] = toYnabTransferUpdates([
      {
        ynab: createYnabTx({ amount: -120000, date: '2025-01-16', cleared: 'uncleared' }),
        provider: createProviderTx({ amount: -95.5, date: '2025-01-14' }),
        transferPayeeId: 'tp-max',
        categoryLocked: true,
      },
    ]);
    expect(body).not.toHaveProperty('date');
    expect(body).not.toHaveProperty('amount');
    expect(body).not.toHaveProperty('cleared');
  });

  it('writes no date/amount onto an already cleared or reconciled row', () => {
    for (const cleared of ['cleared', 'reconciled'] as const) {
      const [body] = toYnabTransferUpdates([
        {
          ynab: createYnabTx({ amount: -120000, date: '2025-01-16', cleared }),
          provider: createProviderTx({ amount: -95.5, date: '2025-01-14' }),
          transferPayeeId: 'tp-max',
        },
      ]);
      expect(body).not.toHaveProperty('date');
      expect(body).not.toHaveProperty('amount');
    }
  });

  it('includes memo when provided', () => {
    const result = toYnabTransferUpdates([
      { ynab: createYnabTx(), provider: createProviderTx(), transferPayeeId: 'tp-1', memo: 'rent' },
    ]);

    expect(result[0]?.memo).toBe('rent');
  });

  it('withholds date/amount when the YNAB row is itself a SPLIT (YNAB ignores them there)', () => {
    // Measured behavior: date/amount changes on split transactions are silently ignored, so
    // sending them would make the code trust a correction that never landed. A rule-matched
    // placeholder is never a split; this covers the hand-marked-in-review path.
    const sub = (id: string, amount: number, category_id: string): YnabSubTransaction => ({
      id,
      amount,
      category_id,
      category_name: null,
      payee_name: null,
      transfer_account_id: null,
      memo: null,
    });
    const splitYnab = createYnabTx({
      subtransactions: [sub('sub-1', -60000, 'c1'), sub('sub-2', -40000, 'c2')],
    });
    const result = toYnabTransferUpdates([
      { ynab: splitYnab, provider: createProviderTx(), transferPayeeId: 'tp-1' },
    ]);

    expect(result[0]?.date).toBeUndefined();
    expect(result[0]?.amount).toBeUndefined();
    expect(result[0]?.payee_id).toBe('tp-1');
  });

  it('leaves a split uncleared when its amount (which the update cannot change) differs', () => {
    const splitYnab = createYnabTx({
      amount: -120000,
      subtransactions: [
        subTx({ id: 'sub-1', amount: -70000 }),
        subTx({ id: 'sub-2', amount: -50000 }),
      ],
    });
    const result = toYnabTransferUpdates([
      {
        ynab: splitYnab,
        provider: createProviderTx({ amount: -100 }),
        transferPayeeId: 'tp-1',
      },
    ]);

    expect(result[0]?.amount).toBeUndefined();
    expect(result[0]?.cleared).toBeUndefined();
  });

  it('marks the row cleared when it writes the bank-truth amount (the bank has posted it)', () => {
    // Before 2026-09-27 every card payment reconciled this way stayed `uncleared` in YNAB,
    // unlike a created row, which is imported `cleared`.
    const result = toYnabTransferUpdates([
      {
        ynab: createYnabTx({ amount: 0, cleared: 'uncleared', import_id: null }),
        provider: createProviderTx({ amount: -1592.47 }),
        transferPayeeId: 'tp-7109',
      },
    ]);

    expect(result[0]).toMatchObject({ amount: -1592470, cleared: 'cleared', approved: false });
  });
});

describe('isTransferRow', () => {
  it('is true only when transferPayeeId is set', () => {
    expect(isTransferRow({ transferPayeeId: 'tp-1' })).toBe(true);
    expect(isTransferRow({ transferPayeeId: null })).toBe(false);
    expect(isTransferRow({})).toBe(false);
  });
});

describe('isTransferPayeeName', () => {
  it('matches YNAB transfer-payee labels (anchored, case-insensitive, whitespace-tolerant)', () => {
    expect(isTransferPayeeName('Transfer : Checking - One Zero')).toBe(true);
    expect(isTransferPayeeName('transfer : checking')).toBe(true); // lowercase (normalized map key)
    expect(isTransferPayeeName('Transfer:Savings')).toBe(true); // no spaces
    expect(isTransferPayeeName('  Transfer : X')).toBe(true); // leading whitespace
    expect(isTransferPayeeName('Transfer  :  X')).toBe(true); // extra inner whitespace
  });

  it('does not false-positive on real merchants or non-anchored occurrences', () => {
    expect(isTransferPayeeName('Transferwise')).toBe(false);
    expect(isTransferPayeeName('TransferGo')).toBe(false);
    expect(isTransferPayeeName('My Transfer : Fund')).toBe(false); // not anchored
    expect(isTransferPayeeName('Wire Transfer')).toBe(false);
    expect(isTransferPayeeName('')).toBe(false);
    expect(isTransferPayeeName(undefined)).toBe(false);
    expect(isTransferPayeeName(null)).toBe(false);
  });

  it('round-trips with transferPayeeLabel — every label the app mints is parseable', () => {
    // The printer/parser pair: the regex is deliberately looser than the printed format (it
    // must also swallow YNAB's own strings), so this is the one assertion tying them together.
    expect(transferPayeeLabel('Max - 7101 (A)')).toBe('Transfer : Max - 7101 (A)');
    expect(isTransferPayeeName(transferPayeeLabel('Max - 7101 (A)'))).toBe(true);
  });
});

describe('healStaleTransferPayee', () => {
  const row = (overrides: { payeeName?: string; description?: string } = {}) => ({
    payeeName: overrides.payeeName ?? 'Transfer : Checking - One Zero',
    provider: { description: overrides.description ?? 'העברה מהבנק' },
  });

  const clearTransferPatch = (extra: Record<string, unknown> = {}) => ({
    transferPayeeId: null,
    transferAccountId: null,
    transferAccountName: null,
    categoryId: 'c1',
    categoryName: 'Groceries',
    ...extra,
  });

  it('heals a stale transfer label when the patch leaves transfer mode', () => {
    const patch = clearTransferPatch();
    const result = healStaleTransferPayee(row(), patch);

    expect(result.payeeName).toBe('העברה מהבנק');
    expect(result.transferPayeeId).toBeNull();
    expect(result.transferAccountId).toBeNull();
    expect(result.transferAccountName).toBeNull();
    expect(result.categoryId).toBe('c1');
    expect(result.categoryName).toBe('Groceries');
  });

  it('does not heal when the patch sets its own payeeName (payee-picker path)', () => {
    const patch = clearTransferPatch({ payeeName: 'Some Real Payee' });
    const result = healStaleTransferPayee(row(), patch);

    expect(result.payeeName).toBe('Some Real Payee');
  });

  it('does not heal a rule-driven transfer (payeeName is not a transfer label)', () => {
    const patch = clearTransferPatch();
    const result = healStaleTransferPayee(row({ payeeName: 'העברה מהבנק' }), patch);

    expect(result).toEqual(patch);
    expect(result.payeeName).toBeUndefined();
  });

  it('heals an already-stale row even though isTransferRow is false (no isTransferRow gate)', () => {
    const patch = clearTransferPatch();
    const staleRow = row(); // row's own transferPayeeId is absent/already null
    expect(isTransferRow(staleRow as unknown as { transferPayeeId?: string | null })).toBe(false);

    const result = healStaleTransferPayee(staleRow, patch);

    expect(result.payeeName).toBe('העברה מהבנק');
  });

  it('does not heal when transferPayeeId is absent from the patch (=== null, not falsy)', () => {
    const patch = { memo: 'hi' };
    const result = healStaleTransferPayee(row(), patch);

    expect(result).toEqual(patch);
    expect(result.payeeName).toBeUndefined();
  });

  it('does not heal when the patch is entering transfer mode (transferPayeeId set)', () => {
    const patch = {
      transferPayeeId: 'tp-99',
      transferAccountId: 'acc-1',
      transferAccountName: 'Checking',
    };
    const result = healStaleTransferPayee(row(), patch);

    expect(result).toEqual(patch);
  });

  it('does not heal onto a blank provider description', () => {
    const patch = clearTransferPatch();
    const result = healStaleTransferPayee(row({ description: '   ' }), patch);

    expect(result).toEqual(patch);
    expect(result.payeeName).toBeUndefined();
  });

  it('is pure: does not mutate updates or row, and returns a new object when healing', () => {
    const originalRow = row();
    const originalPatch = clearTransferPatch();
    const rowSnapshot: unknown = JSON.parse(JSON.stringify(originalRow));
    const patchSnapshot: unknown = JSON.parse(JSON.stringify(originalPatch));

    const result = healStaleTransferPayee(originalRow, originalPatch);

    expect(result).not.toBe(originalPatch);
    expect(originalRow).toEqual(rowSnapshot);
    expect(originalPatch).toEqual(patchSnapshot);
  });
});

describe('rowIsApprovable', () => {
  it('is true with a category OR a transfer, false with neither', () => {
    expect(rowIsApprovable({ categoryId: 'c1', transferPayeeId: null })).toBe(true);
    expect(rowIsApprovable({ categoryId: null, transferPayeeId: 'tp-1' })).toBe(true);
    expect(rowIsApprovable({ categoryId: null, transferPayeeId: null })).toBe(false);
    expect(rowIsApprovable({ categoryId: null })).toBe(false);
  });

  it('is true when categoryLocked is set, even with no category (existing split payee/memo update)', () => {
    expect(rowIsApprovable({ categoryId: null, categoryLocked: true })).toBe(true);
  });

  it('is true for a balanced split (new row, sums to toMilliunits(provider.amount))', () => {
    const row = {
      categoryId: null,
      splitLines: [
        splitLine({ lineId: 'sl-1', amount: -40000 }),
        splitLine({ lineId: 'sl-2', amount: -60000 }),
      ],
      provider: { amount: -100 },
    };
    expect(rowIsApprovable(row)).toBe(true);
  });

  it('is false for an unbalanced split', () => {
    const row = {
      categoryId: null,
      splitLines: [
        splitLine({ lineId: 'sl-1', amount: -40000 }),
        splitLine({ lineId: 'sl-2', amount: -50000 }),
      ],
      provider: { amount: -100 },
    };
    expect(rowIsApprovable(row)).toBe(false);
  });

  it('falls through to categoryId when splitLines is an empty array', () => {
    expect(rowIsApprovable({ categoryId: 'c1', splitLines: [] })).toBe(true);
    expect(rowIsApprovable({ categoryId: null, splitLines: [] })).toBe(false);
  });

  it('a transfer with splitLines set is still approvable (transfer takes precedence)', () => {
    const row = {
      categoryId: null,
      transferPayeeId: 'tp-1',
      splitLines: [splitLine({ lineId: 'sl-1', amount: -1000 })], // deliberately unbalanced/incomplete
      provider: { amount: -100 },
    };
    expect(rowIsApprovable(row)).toBe(true);
  });

  it('LOAD-BEARING: a pending row whose split sums to the bank amount but NOT the YNAB amount is false', () => {
    // Invented example: bank -187.36 (== -187360 milliunits) vs the existing YNAB row at -191330.
    const row = {
      categoryId: null,
      splitLines: [
        splitLine({ lineId: 'sl-1', amount: -50000 }),
        splitLine({ lineId: 'sl-2', amount: -137360 }),
      ], // sums to -187360 == toMilliunits(-187.36)
      provider: { amount: -187.36 },
      ynabTransaction: { amount: -191330 },
    };
    expect(rowIsApprovable(row)).toBe(false);
  });

  describe('income-only category policy', () => {
    // -40000 groceries + 10000 RTA (disallowed) + -70000 groceries = -100000 == toMilliunits(-100)
    const outflowLines = [
      splitLine({
        lineId: 'sl-1',
        amount: -40000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
      }),
      splitLine({
        lineId: 'sl-2',
        amount: 10000,
        categoryId: RTA_ID,
        categoryName: 'Inflow: Ready to Assign',
      }),
      splitLine({
        lineId: 'sl-3',
        amount: -70000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
      }),
    ];

    it('rejects a balanced outflow split with an income-only line when given the snapshot', () => {
      const row = { provider: { amount: -100 }, categoryId: null, splitLines: outflowLines };
      expect(rowIsApprovable(row, { categories: CATEGORIES })).toBe(false);
    });

    it('is unchanged (approvable) when no snapshot is given', () => {
      const row = { provider: { amount: -100 }, categoryId: null, splitLines: outflowLines };
      expect(rowIsApprovable(row)).toBe(true);
    });
  });

  describe('plain-category income-only policy (simplify pass — folded from withApprovalDemotion)', () => {
    it('rejects a negative-amount row whose plain category is income-only, when given the snapshot', () => {
      const row = candidateRow({ categoryId: RTA_ID, categoryName: RTA_NAME }); // provider.amount: -100
      expect(rowIsApprovable(row, { categories: CATEGORIES })).toBe(false);
    });

    it('is unchanged (approvable) when no snapshot is given', () => {
      const row = candidateRow({ categoryId: RTA_ID, categoryName: RTA_NAME });
      expect(rowIsApprovable(row)).toBe(true);
    });

    it('permits the same category on a positive-amount (inflow) row, even with the snapshot', () => {
      const row = candidateRow({
        categoryId: RTA_ID,
        categoryName: RTA_NAME,
        provider: { date: '2026-02-01', amount: 100, description: 'Refund', type: 'normal' },
      });
      expect(rowIsApprovable(row, { categories: CATEGORIES })).toBe(true);
    });
  });
});

describe('isAutoApprovable', () => {
  it('is false when categoryId is null even with a high-confidence payee_history suggestion', () => {
    const row = {
      categoryId: null,
      categorySuggestion: { confidence: 'high' as const, source: 'payee_history' as const },
    };
    expect(isAutoApprovable(row)).toBe(false);
  });

  it('is false for a complete split row with no category suggestion', () => {
    const row = {
      categoryId: null,
      splitLines: [
        {
          lineId: 'sl-1',
          amount: -40000,
          categoryId: 'cat-a',
          categoryName: 'A',
          memo: null,
        },
        {
          lineId: 'sl-2',
          amount: -60000,
          categoryId: 'cat-b',
          categoryName: 'B',
          memo: null,
        },
      ],
      provider: { amount: -100 },
    };
    expect(isAutoApprovable(row)).toBe(false);
  });

  it('is true for a plain high-confidence payee_history categorized row', () => {
    const row = {
      categoryId: 'cat-1',
      categorySuggestion: { confidence: 'high' as const, source: 'payee_history' as const },
    };
    expect(isAutoApprovable(row)).toBe(true);
  });

  it('forwards the categories snapshot to rowIsApprovable, rejecting a disallowed split line', () => {
    // Deliberately contradictory shape: splitLines PLUS a plain categoryId/categorySuggestion.
    // rowIsApprovable ignores categoryId entirely once splitLines is non-empty, so this is the
    // only way the split-policy result can be observed THROUGH isAutoApprovable's own
    // categoryId/suggestion checks — without a real categoryId+suggestion, the opts-omitted
    // case below could never come out true, and the test would pass whether or not opts is
    // actually forwarded.
    const row = {
      categoryId: 'groceries',
      categoryName: '🍎 Groceries',
      categorySuggestion: {
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
        confidence: 'high' as const,
        source: 'payee_history' as const,
        reason: 'test',
      },
      splitLines: [
        splitLine({
          lineId: 'sl-1',
          amount: -40000,
          categoryId: 'groceries',
          categoryName: '🍎 Groceries',
        }),
        splitLine({
          lineId: 'sl-2',
          amount: 10000,
          categoryId: RTA_ID,
          categoryName: 'Inflow: Ready to Assign',
        }),
        splitLine({
          lineId: 'sl-3',
          amount: -70000,
          categoryId: 'groceries',
          categoryName: '🍎 Groceries',
        }),
      ],
      provider: { amount: -100 },
    };
    // Split check runs first (splitLines non-empty) — the snapshot flags the RTA line.
    expect(isAutoApprovable(row, { categories: CATEGORIES })).toBe(false);
    // No snapshot → the balanced split passes; categoryId + high payee_history suggestion
    // satisfy the rest.
    expect(isAutoApprovable(row)).toBe(true);
  });
});

describe('withApprovalDemotion', () => {
  // provider.amount default is -100 (candidateRow) → -100000 milliunits; the two lines below
  // sum to exactly that, so this row is a genuinely COMPLETE, approvable split.
  const approvedSplit = candidateRow({
    reviewStatus: 'approved',
    categoryId: null,
    categoryName: null,
    splitLines: [
      splitLine({ lineId: 'l1', amount: -60000, categoryId: 'cat-1' }),
      splitLine({ lineId: 'l2', amount: -40000, categoryId: 'cat-2' }),
    ],
  });

  it('demotes an approved row whose patch removes its only categorization', () => {
    expect(withApprovalDemotion(approvedSplit, CLEAR_SPLIT)).toEqual({
      ...CLEAR_SPLIT,
      reviewStatus: 'pending',
    });
  });

  it('leaves a harmless patch alone', () => {
    expect(withApprovalDemotion(approvedSplit, { memo: 'x' })).toEqual({ memo: 'x' });
  });

  it('leaves a pending row alone', () => {
    expect(
      withApprovalDemotion({ ...approvedSplit, reviewStatus: 'pending' }, CLEAR_SPLIT)
    ).toEqual(CLEAR_SPLIT);
  });

  it('honours the category policy when a snapshot is given', () => {
    const row = candidateRow({ reviewStatus: 'approved', categoryId: 'cat-1', categoryName: 'C' });
    const patch = { categoryId: RTA_ID, categoryName: RTA_NAME };
    expect(withApprovalDemotion(row, patch)).toEqual(patch);
    expect(withApprovalDemotion(row, patch, { categories: CATEGORIES })).toEqual({
      ...patch,
      reviewStatus: 'pending',
    });
  });

  it('ignores undefined patch values (they mean "leave as is")', () => {
    // `toEqual` treats `{ memo: undefined }` and `{}` as equal (it ignores undefined-valued
    // properties), which would pass even if the key were dropped or merged away — `toStrictEqual`
    // pins that the `undefined` value is passed through UNTOUCHED, key included.
    const patch = { memo: undefined } as unknown as RowUpdate;
    expect(withApprovalDemotion(approvedSplit, patch)).toStrictEqual({ memo: undefined });
  });
});

describe('composeRowUpdate', () => {
  it('heals a stale transfer payee AND demotes the now-unapprovable approved row, in one patch', () => {
    // A transfer row, approved, whose only approvability comes from being a transfer — clearing
    // transfer mode (CLEAR_TRANSFER) both strips its stale "Transfer : X" label (heal) and
    // leaves it with no category, so it can no longer be approved (demotion). Both transforms
    // must show up in ONE returned patch.
    const row = candidateRow({
      reviewStatus: 'approved',
      transferPayeeId: 'tp-1',
      payeeName: 'Transfer : Max',
    });

    expect(composeRowUpdate(row, CLEAR_TRANSFER)).toEqual({
      ...CLEAR_TRANSFER,
      payeeName: row.provider.description, // healed: the honest "no rename happened" default
      reviewStatus: 'pending', // demoted: no category, no transfer left to satisfy rowIsApprovable
    });
  });

  it('is a no-op passthrough for a patch neither transform touches', () => {
    const row = candidateRow({ reviewStatus: 'approved', transferPayeeId: 'tp-1' });
    expect(composeRowUpdate(row, { memo: 'x' })).toEqual({ memo: 'x' });
  });
});

describe('normalizePayeeName', () => {
  it('trims whitespace', () => {
    expect(normalizePayeeName('  Store Name  ')).toBe('store name');
  });

  it('converts to lowercase', () => {
    expect(normalizePayeeName('STORE NAME')).toBe('store name');
  });

  it('removes multiple spaces', () => {
    expect(normalizePayeeName('Store   Name')).toBe('store name');
  });

  it('removes common suffixes', () => {
    expect(normalizePayeeName('Company Ltd')).toBe('company');
    expect(normalizePayeeName('Company Inc')).toBe('company');
    expect(normalizePayeeName('Company LLC')).toBe('company');
  });

  it('removes Hebrew suffixes', () => {
    expect(normalizePayeeName('חברה בע"מ')).toBe('חברה');
    expect(normalizePayeeName('חברה בעמ')).toBe('חברה');
  });

  it('treats the Hebrew gershayim (U+05F4) and curly quotes like an ASCII quote', () => {
    expect(normalizePayeeName('חברה בע״מ')).toBe('חברה');
    expect(normalizePayeeName('חברה בע“מ')).toBe('חברה');
  });
});

describe('buildPayeeCategoryMap', () => {
  // Positional convenience over the shared `ynabTx` builder (payee/category are what every
  // call site here varies) — the id is a fixed literal rather than the pre-migration
  // `Math.random()` (builders stay deterministic; nothing here groups by id).
  const historyTx = (payee: string, categoryId: string, categoryName: string): YnabTransaction =>
    createYnabTx({
      amount: -50000,
      payee_name: payee,
      category_id: categoryId,
      category_name: categoryName,
    });

  it('builds map from transactions', () => {
    const transactions = [
      historyTx('Grocery Store', 'cat-1', 'Groceries'),
      historyTx('Grocery Store', 'cat-1', 'Groceries'),
      historyTx('Gas Station', 'cat-2', 'Fuel'),
    ];

    const map = buildPayeeCategoryMap(transactions);

    expect(map.size).toBe(2);
    expect(map.get('grocery store')?.categoryId).toBe('cat-1');
    expect(map.get('gas station')?.categoryId).toBe('cat-2');
  });

  it('selects most common category for a payee', () => {
    const transactions = [
      historyTx('Store', 'cat-1', 'Groceries'),
      historyTx('Store', 'cat-1', 'Groceries'),
      historyTx('Store', 'cat-1', 'Groceries'),
      historyTx('Store', 'cat-2', 'Household'), // Less common
    ];

    const map = buildPayeeCategoryMap(transactions);

    expect(map.get('store')?.categoryId).toBe('cat-1');
    expect(map.get('store')?.count).toBe(3);
  });

  it('skips transactions without payee or category', () => {
    const transactions: YnabTransaction[] = [
      {
        id: 'y1',
        date: '2025-01-15',
        amount: -50000,
        payee_name: null, // No payee
        memo: null,
        import_id: null,
        category_id: 'cat-1',
        category_name: 'Groceries',
      },
      {
        id: 'y2',
        date: '2025-01-15',
        amount: -50000,
        payee_name: 'Store',
        memo: null,
        import_id: null,
        category_id: null, // No category
        category_name: null,
      },
    ];

    const map = buildPayeeCategoryMap(transactions);

    expect(map.size).toBe(0);
  });

  describe('excludes YNAB transfers from payee history', () => {
    it('skips a YNAB transfer row even though it carries a category', () => {
      const transactions = [
        {
          ...createYnabTx({
            payee_name: 'Transfer : Investment - Broker',
            category_id: 'cat-1',
            category_name: 'Investment - Stocks',
            amount: -50000,
          }),
          transfer_account_id: 'acct-broker',
        },
        createYnabTx({
          payee_name: 'Shufersal',
          category_id: 'cat-2',
          category_name: 'Groceries',
          amount: -50000,
        }),
      ];

      const map = buildPayeeCategoryMap(transactions);

      expect(map.has(normalizePayeeName('Transfer : Investment - Broker'))).toBe(false);
      // Anti-over-filtering: the ordinary payee in the same input must still be learned.
      expect(map.get('shufersal')?.categoryId).toBe('cat-2');
    });

    // THE MOST IMPORTANT TEST: without the structural `transfer_account_id` guard, an
    // ordinary-named payee that happens to BE a transfer (e.g. a checking-account row moving
    // money to a tracking account) would still be learned as payee history — this is exactly
    // how the 5 real leaked entries (Transfer : Pension/Investment → Investment - Stocks) were
    // produced. A test that only exercises transfer-labeled names (case above) would still
    // pass if someone later swapped the structural guard for a name-only check.
    it('skips a transfer row whose payee is an ORDINARY name', () => {
      const transactions = [
        {
          ...createYnabTx({
            payee_name: 'Shufersal',
            category_id: 'cat-1',
            category_name: 'Groceries',
            amount: -50000,
          }),
          transfer_account_id: 'acct-x',
        },
        createYnabTx({
          payee_name: 'Transferwise',
          category_id: 'cat-2',
          category_name: 'Household',
          amount: -50000,
        }),
      ];

      const map = buildPayeeCategoryMap(transactions);

      expect(map.has('shufersal')).toBe(false);
      // Anti-over-filtering: an unrelated ordinary payee (even one whose NAME merely contains
      // "transfer") must still be learned — the structural guard must not overreach.
      expect(map.get('transferwise')?.categoryId).toBe('cat-2');
    });

    it('skips a fabricated payee merely NAMED like a transfer', () => {
      const transactions = [
        createYnabTx({
          payee_name: 'Transfer : Savings',
          category_id: 'cat-1',
          category_name: 'Investment - Stocks',
          amount: -50000,
        }),
        createYnabTx({
          payee_name: 'Shufersal',
          category_id: 'cat-2',
          category_name: 'Groceries',
          amount: -50000,
        }),
      ];

      const map = buildPayeeCategoryMap(transactions);

      expect(map.has(normalizePayeeName('Transfer : Savings'))).toBe(false);
      // Anti-over-filtering: the ordinary payee in the same input must still be learned.
      expect(map.get('shufersal')?.categoryId).toBe('cat-2');
    });
  });

  it('normalizes payee names for matching', () => {
    const transactions = [
      historyTx('Store Name Ltd', 'cat-1', 'Shopping'),
      historyTx('STORE NAME', 'cat-1', 'Shopping'),
      historyTx('  store name  ', 'cat-1', 'Shopping'),
    ];

    const map = buildPayeeCategoryMap(transactions);

    // All should be normalized to same key
    expect(map.size).toBe(1);
    expect(map.get('store name')?.count).toBe(3);
  });

  describe('direction buckets (a payee that moves money BOTH ways)', () => {
    const inflowTx = (
      payee: string,
      categoryId: string,
      categoryName: string
    ): YnabTransaction => ({
      ...historyTx(payee, categoryId, categoryName),
      amount: 50000,
    });

    it('tallies the winning category separately for outflows and inflows', () => {
      // The reported case: "bit" is mostly incoming (Ready to Assign) but also pays out.
      const transactions = [
        inflowTx('bit', 'rta', 'Inflow: Ready to Assign'),
        inflowTx('bit', 'rta', 'Inflow: Ready to Assign'),
        inflowTx('bit', 'rta', 'Inflow: Ready to Assign'),
        historyTx('bit', 'var', 'Variable Expenses'),
      ];

      const mapping = buildPayeeCategoryMap(transactions).get('bit');

      expect(mapping?.categoryId).toBe('rta'); // overall winner: unchanged
      expect(mapping?.outflow).toEqual({
        categoryId: 'var',
        categoryName: 'Variable Expenses',
        count: 1,
      });
      expect(mapping?.inflow).toEqual({
        categoryId: 'rta',
        categoryName: 'Inflow: Ready to Assign',
        count: 3,
      });
    });

    it('leaves the unused direction null', () => {
      const mapping = buildPayeeCategoryMap([historyTx('Store', 'cat-1', 'Groceries')]).get(
        'store'
      );

      expect(mapping?.outflow).toEqual({
        categoryId: 'cat-1',
        categoryName: 'Groceries',
        count: 1,
      });
      expect(mapping?.inflow).toBeNull();
    });

    it('never tallies an income-only category into the OUTFLOW bucket', () => {
      // History contains exactly these rows — the bug this fixes imported expenses into Ready
      // to Assign. Counting them would let an impossible pairing win the bucket and cost the
      // payee a suggestion it has a perfectly good answer for.
      const transactions = [
        historyTx('bit', 'rta', 'Inflow: Ready to Assign'),
        historyTx('bit', 'rta', 'Inflow: Ready to Assign'),
        historyTx('bit', 'rta', 'Inflow: Ready to Assign'),
        historyTx('bit', 'var', 'Variable Expenses'),
      ];

      const mapping = buildPayeeCategoryMap(transactions).get('bit');

      expect(mapping?.outflow).toEqual({
        categoryId: 'var',
        categoryName: 'Variable Expenses',
        count: 1,
      });
      // The overall winner is still the raw most-common — it is direction-blind by definition,
      // and `pickDirectionalCategory` is what refuses to serve it on an expense.
      expect(mapping?.categoryId).toBe('rta');
    });

    it('never tallies an unassignable internal category into either bucket', () => {
      const mapping = buildPayeeCategoryMap([
        historyTx('Mystery', 'uncat', 'Uncategorized'),
        { ...historyTx('Mystery', 'uncat', 'Uncategorized'), amount: 5000 },
      ]).get('mystery');

      expect(mapping?.outflow).toBeNull();
      expect(mapping?.inflow).toBeNull();
    });

    it('counts a zero-amount transaction toward the overall winner only', () => {
      const zeroTx: YnabTransaction = { ...historyTx('Employer', 'cat-1', 'Groceries'), amount: 0 };

      const mapping = buildPayeeCategoryMap([zeroTx]).get('employer');

      expect(mapping?.count).toBe(1);
      expect(mapping?.outflow).toBeNull();
      expect(mapping?.inflow).toBeNull();
    });
  });
});

describe('buildSplitShapeMap', () => {
  const createSplitTx = (overrides: Partial<YnabTransaction> = {}): YnabTransaction =>
    createYnabTx({ id: 'ynab-split-1', payee_name: 'Cable Co', ...overrides });

  it('learns the shape of the MOST RECENT contributing split for a payee', () => {
    const older = createSplitTx({
      id: 'ynab-old',
      date: '2025-01-01',
      amount: -90000,
      subtransactions: [
        subTx({ id: 's1', category_id: 'cat-internet', category_name: 'Internet', amount: -50000 }),
        subTx({ id: 's2', category_id: 'cat-phone', category_name: 'Phone', amount: -40000 }),
      ],
    });
    const newer = createSplitTx({
      id: 'ynab-new',
      date: '2025-03-01',
      amount: -100000,
      subtransactions: [
        subTx({ id: 's3', category_id: 'cat-internet', category_name: 'Internet', amount: -60000 }),
        subTx({ id: 's4', category_id: 'cat-phone', category_name: 'Phone', amount: -40000 }),
      ],
    });

    const map = buildSplitShapeMap([older, newer]);
    const shape = map.get('cable co');

    expect(shape?.total).toBe(-100000);
    expect(shape?.date).toBe('2025-03-01');
    expect(shape?.lines).toEqual([
      { categoryId: 'cat-internet', categoryName: 'Internet', amount: -60000, memo: null },
      { categoryId: 'cat-phone', categoryName: 'Phone', amount: -40000, memo: null },
    ]);
  });

  it('count counts every contributing split of the SAME shape for that payee', () => {
    // All three fixtures use subTx's default category ids ('cat-a' on every line), so all
    // three contributions share one shape — count must still be 3 for that shared shape (
    // count is per-shape, not "every split regardless of shape" — see the next two tests).
    const tx1 = createSplitTx({
      id: 'ynab-1',
      date: '2025-01-01',
      subtransactions: [subTx({ id: 's1' }), subTx({ id: 's2' })],
    });
    const tx2 = createSplitTx({
      id: 'ynab-2',
      date: '2025-02-01',
      subtransactions: [subTx({ id: 's3' }), subTx({ id: 's4' })],
    });
    const tx3 = createSplitTx({
      id: 'ynab-3',
      date: '2025-03-01',
      subtransactions: [subTx({ id: 's5' }), subTx({ id: 's6' })],
    });

    const map = buildSplitShapeMap([tx1, tx2, tx3]);

    expect(map.get('cable co')?.count).toBe(3);
  });

  it('count is per SHAPE: earlier splits of a different shape do not inflate the chosen one', () => {
    const shapeA = [
      subTx({ id: 'a1', category_id: 'cat-a', amount: -60000 }),
      subTx({ id: 'a2', category_id: 'cat-b', amount: -40000 }),
    ];
    const shapeB = [
      subTx({ id: 'b1', category_id: 'cat-c', amount: -70000 }),
      subTx({ id: 'b2', category_id: 'cat-d', amount: -30000 }),
    ];
    const ynab = [
      createSplitTx({ id: 't1', date: '2025-01-01', amount: -100000, subtransactions: shapeA }),
      createSplitTx({ id: 't2', date: '2025-02-01', amount: -100000, subtransactions: shapeA }),
      createSplitTx({ id: 't3', date: '2025-03-01', amount: -100000, subtransactions: shapeB }),
    ];

    const shape = buildSplitShapeMap(ynab).get('cable co')!;

    expect(shape.lines.map((l) => l.categoryId)).toEqual(['cat-c', 'cat-d']); // most recent wins
    expect(shape.count).toBe(1); // only ONE split of that shape — today 3
  });

  it('count counts every split of the SAME shape regardless of line order', () => {
    const lines1 = [
      subTx({ id: 'x1', category_id: 'cat-a', amount: -60000 }),
      subTx({ id: 'x2', category_id: 'cat-b', amount: -40000 }),
    ];
    const lines2 = [
      subTx({ id: 'y1', category_id: 'cat-b', amount: -30000 }),
      subTx({ id: 'y2', category_id: 'cat-a', amount: -70000 }),
    ];
    const ynab = [
      createSplitTx({ id: 't1', date: '2025-01-01', amount: -100000, subtransactions: lines1 }),
      createSplitTx({ id: 't2', date: '2025-02-01', amount: -100000, subtransactions: lines2 }),
    ];

    expect(buildSplitShapeMap(ynab).get('cable co')!.count).toBe(2);
  });

  it('drops uncategorized sub-lines: a 3-sub transaction with one uncategorized sub yields a 2-line shape', () => {
    const tx = createSplitTx({
      subtransactions: [
        subTx({ id: 's1', category_id: 'cat-a' }),
        subTx({ id: 's2', category_id: 'cat-b' }),
        subTx({ id: 's3', category_id: null, category_name: null }), // template/uncategorized line
      ],
    });

    const map = buildSplitShapeMap([tx]);

    expect(map.get('cable co')?.lines).toHaveLength(2);
  });

  it('skips entirely a 2-sub transaction with one uncategorized sub (leaves < 2 categorized lines)', () => {
    const tx = createSplitTx({
      subtransactions: [
        subTx({ id: 's1', category_id: 'cat-a' }),
        subTx({ id: 's2', category_id: null, category_name: null }),
      ],
    });

    const map = buildSplitShapeMap([tx]);

    expect(map.has('cable co')).toBe(false);
    expect(map.size).toBe(0);
  });

  it('skips a transaction with no payee_name', () => {
    const tx = createSplitTx({
      payee_name: null,
      subtransactions: [subTx({ id: 's1' }), subTx({ id: 's2' })],
    });

    expect(buildSplitShapeMap([tx]).size).toBe(0);
  });

  it('skips a non-split transaction', () => {
    // subtransactions absent entirely — the non-split case (see YnabTransaction's doc comment:
    // ABSENT, not `[]`, is what "not a split" means).
    const tx = createSplitTx();

    expect(buildSplitShapeMap([tx]).size).toBe(0);
  });

  it('ignores a split whose payee is a transfer lookalike', () => {
    // No `transfer_account_id` here — the probe measured 0 real history rows carrying both
    // `transfer_account_id` and a non-empty `subtransactions` array, so a synthetic case
    // combining them would pass against fixture data without proving anything. The name clause
    // is the one that can actually fire on a split.
    const lookalike = createSplitTx({
      id: 'ynab-lookalike',
      payee_name: 'Transfer : Savings',
      subtransactions: [
        subTx({ id: 's1', category_id: 'cat-a' }),
        subTx({ id: 's2', category_id: 'cat-b' }),
      ],
    });
    const ordinary = createSplitTx({
      id: 'ynab-ordinary',
      payee_name: 'Cable Co',
      subtransactions: [
        subTx({ id: 's3', category_id: 'cat-c' }),
        subTx({ id: 's4', category_id: 'cat-d' }),
      ],
    });

    const map = buildSplitShapeMap([lookalike, ordinary]);

    expect(map.has(normalizePayeeName('Transfer : Savings'))).toBe(false);
    // Anti-over-filtering: the ordinary split in the same input must still be learned.
    expect(map.get('cable co')?.lines).toHaveLength(2);
  });

  it('breaks a same-date tie deterministically via id string compare', () => {
    const txA = createSplitTx({
      id: 'ynab-a',
      date: '2025-02-01',
      amount: -10000,
      subtransactions: [
        subTx({ id: 's1', category_id: 'cat-1' }),
        subTx({ id: 's2', category_id: 'cat-2' }),
      ],
    });
    const txB = createSplitTx({
      id: 'ynab-b',
      date: '2025-02-01',
      amount: -20000,
      subtransactions: [
        subTx({ id: 's3', category_id: 'cat-3' }),
        subTx({ id: 's4', category_id: 'cat-4' }),
      ],
    });

    // Run in both orders — the tie-break must be a property of the ids, not input order.
    const mapForward = buildSplitShapeMap([txA, txB]);
    const mapBackward = buildSplitShapeMap([txB, txA]);

    expect(mapForward.get('cable co')?.total).toBe(mapBackward.get('cable co')?.total);
    // 'ynab-b' > 'ynab-a' lexicographically — pins the actual direction chosen.
    expect(mapForward.get('cable co')?.total).toBe(-20000);
  });
});

describe('findPayeeCategory', () => {
  it('finds category for existing payee', () => {
    const map = new Map([
      [
        'grocery store',
        {
          payeeName: 'grocery store',
          originalPayeeName: 'Grocery Store',
          categoryId: 'cat-1',
          categoryName: 'Groceries',
          count: 5,
        },
      ],
    ]);

    const result = findPayeeCategory('Grocery Store', map);

    expect(result?.categoryId).toBe('cat-1');
  });

  it('returns null for unknown payee', () => {
    const map = new Map([
      [
        'grocery store',
        {
          payeeName: 'grocery store',
          originalPayeeName: 'Grocery Store',
          categoryId: 'cat-1',
          categoryName: 'Groceries',
          count: 5,
        },
      ],
    ]);

    const result = findPayeeCategory('Unknown Store', map);

    expect(result).toBeNull();
  });

  it('matches with normalized name', () => {
    const map = new Map([
      [
        'store',
        {
          payeeName: 'store',
          originalPayeeName: 'Store',
          categoryId: 'cat-1',
          categoryName: 'Shopping',
          count: 3,
        },
      ],
    ]);

    // Should match despite different casing and suffix
    expect(findPayeeCategory('STORE Ltd', map)?.categoryId).toBe('cat-1');
    expect(findPayeeCategory('  Store  ', map)?.categoryId).toBe('cat-1');
  });

  describe('with an amount (direction-aware)', () => {
    const bit = new Map([
      [
        'bit',
        {
          payeeName: 'bit',
          originalPayeeName: 'bit',
          categoryId: 'rta',
          categoryName: 'Inflow: Ready to Assign',
          count: 26,
          outflow: { categoryId: 'var', categoryName: 'Variable Expenses', count: 4 },
          inflow: { categoryId: 'rta', categoryName: 'Inflow: Ready to Assign', count: 26 },
        },
      ],
    ]);

    it('returns the outflow category for a negative amount', () => {
      const result = findPayeeCategory('bit', bit, -120);

      expect(result).toMatchObject({
        categoryId: 'var',
        categoryName: 'Variable Expenses',
        count: 4,
        originalPayeeName: 'bit',
      });
    });

    it('returns the inflow category for a positive amount', () => {
      expect(findPayeeCategory('bit', bit, 3000)?.categoryId).toBe('rta');
    });

    it('returns the overall winner when no amount is given (unchanged behavior)', () => {
      expect(findPayeeCategory('bit', bit)?.categoryId).toBe('rta');
    });

    it('returns null when the payee has only income-only history and this is an outflow', () => {
      // "ישראכרט" — 4 credits in YNAB history, no outflow side at all.
      const isracard = new Map([
        [
          'ישראכרט',
          {
            payeeName: 'ישראכרט',
            originalPayeeName: 'ישראכרט',
            categoryId: 'rta',
            categoryName: 'Inflow: Ready to Assign',
            count: 4,
            outflow: null,
            inflow: { categoryId: 'rta', categoryName: 'Inflow: Ready to Assign', count: 4 },
          },
        ],
      ]);

      expect(findPayeeCategory('ישראכרט', isracard, -1873.64)).toBeNull();
      expect(findPayeeCategory('ישראכרט', isracard, 1873.64)?.categoryId).toBe('rta');
    });

    it('falls back to the overall winner for a legacy mapping with no buckets', () => {
      const legacy = new Map([
        [
          'store',
          {
            payeeName: 'store',
            originalPayeeName: 'Store',
            categoryId: 'cat-1',
            categoryName: 'Groceries',
            count: 3,
          },
        ],
      ]);

      expect(findPayeeCategory('Store', legacy, -50)?.categoryId).toBe('cat-1');
    });
  });
});

describe('findSplitShape', () => {
  const shape = {
    payeeName: 'cable co',
    originalPayeeName: 'Cable Co',
    lines: [{ categoryId: 'cat-internet', categoryName: 'Internet', amount: -60000, memo: null }],
    total: -100000,
    date: '2025-03-01',
    count: 2,
  };

  it('finds a shape for an existing payee via exact normalized-name lookup', () => {
    const map = new Map([['cable co', shape]]);
    expect(findSplitShape('Cable Co', map)?.total).toBe(-100000);
    expect(findSplitShape('  CABLE CO  ', map)?.total).toBe(-100000);
  });

  it('returns null for an unknown payee', () => {
    const map = new Map([['cable co', shape]]);
    expect(findSplitShape('Unknown Payee', map)).toBeNull();
  });
});

describe('expectedTotalMilliunits', () => {
  it('uses the EXISTING YNAB amount for a pending row, not the bank amount', () => {
    expect(
      expectedTotalMilliunits({ provider: { amount: -100 }, ynabTransaction: { amount: -105000 } })
    ).toBe(-105000);
  });

  it('uses toMilliunits(provider.amount) for a new row (no ynabTransaction)', () => {
    expect(expectedTotalMilliunits({ provider: { amount: -100 } })).toBe(-100000);
  });

  it('regression: bank -187.36 vs YNAB -191330 milliunits — the YNAB amount wins', () => {
    expect(
      expectedTotalMilliunits({
        provider: { amount: -187.36 },
        ynabTransaction: { amount: -191330 },
      })
    ).toBe(-191330);
  });
});

describe('isPendingTransaction', () => {
  it('returns true for uncleared transaction without import_id', () => {
    expect(isPendingTransaction(createYnabTx({ cleared: 'uncleared', import_id: null }))).toBe(
      true
    );
  });

  it('returns false for cleared transaction without import_id', () => {
    expect(isPendingTransaction(createYnabTx({ cleared: 'cleared', import_id: null }))).toBe(false);
  });

  it('returns false for uncleared transaction with import_id', () => {
    expect(
      isPendingTransaction(createYnabTx({ cleared: 'uncleared', import_id: 'ys:bank:123' }))
    ).toBe(false);
  });

  it('returns false when cleared is undefined (not set)', () => {
    const tx = createYnabTx({ import_id: null });
    // cleared is not set at all (defaults to undefined from createYnabTx)
    expect(isPendingTransaction(tx)).toBe(false);
  });
});

describe('payeeNamesMatch', () => {
  it('matches exact names after normalization', () => {
    expect(payeeNamesMatch('WOLT', 'Wolt')).toBe(true);
  });

  it('matches when provider name contains YNAB name (substring)', () => {
    expect(payeeNamesMatch('פוקס באר שבע', 'פוקס')).toBe(true);
  });

  it('matches when YNAB name contains provider name', () => {
    expect(payeeNamesMatch('פוקס', 'פוקס באר שבע')).toBe(true);
  });

  it('returns false for non-matching names', () => {
    expect(payeeNamesMatch('Store A', 'Store B')).toBe(false);
  });

  it('returns false when either name is null', () => {
    expect(payeeNamesMatch(null, 'Store')).toBe(false);
    expect(payeeNamesMatch('Store', null)).toBe(false);
  });
});

describe('payeeNamesMatch minimum length', () => {
  it('requires both sides ≥ 3 chars for a substring match (BE must not fuzzy-claim everything)', () => {
    expect(payeeNamesMatch('BEST BUY TLV', 'BE')).toBe(false);
    expect(payeeNamesMatch('be', 'BE')).toBe(true); // exact still matches
    expect(payeeNamesMatch('פוקס באר שבע', 'פוקס')).toBe(true);
  });

  it('a 2-char YNAB payee never fuzzy-claims an unrelated pending row (the fuzzy-amount pending tier)', () => {
    const provider = [
      createProviderTx({
        description: 'BEST BUY TLV',
        amount: -100,
        date: '2025-03-10',
      }),
    ];
    const ynab = [
      createYnabTx({
        payee_name: 'BE',
        amount: -103000,
        date: '2025-03-12',
        cleared: 'uncleared',
        import_id: null,
      }),
    ];

    const result = matchTransactions(provider, ynab, { ...OPTS, provider: 'max' });

    expect(result.stats.pending).toBe(0);
    expect(result.stats.new).toBe(1);
  });
});

describe('matchTransactions with pending', () => {
  it('matches pending YNAB tx by date (±1 day) + exact amount', () => {
    const provider = [createProviderTx({ date: '2025-03-10', amount: -75 })];
    const ynab = [
      createYnabTx({
        id: 'pending-1',
        date: '2025-03-10',
        amount: -75000,
        cleared: 'uncleared',
        import_id: null,
      }),
    ];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.pendingMatches).toHaveLength(1);
    expect(result.pendingMatches[0]?.ynab.id).toBe('pending-1');
    expect(result.stats.pending).toBe(1);
    expect(result.stats.new).toBe(0);
  });

  it('matches pending YNAB tx with wider date tolerance (±3 days) when payee matches', () => {
    const provider = [
      createProviderTx({ date: '2025-03-10', amount: -75, description: 'Test Store' }),
    ];
    const ynab = [
      createYnabTx({
        id: 'pending-1',
        date: '2025-03-13', // 3 days later
        amount: -75000,
        payee_name: 'Test Store',
        cleared: 'uncleared',
        import_id: null,
      }),
    ];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.pendingMatches).toHaveLength(1);
    expect(result.stats.pending).toBe(1);
  });

  it('matches pending YNAB tx with fuzzy amount (±400 ILS) when payee matches', () => {
    const provider = [
      createProviderTx({ date: '2025-03-10', amount: -75, description: 'Test Store' }),
    ];
    const ynab = [
      createYnabTx({
        id: 'pending-1',
        date: '2025-03-12', // 2 days later
        amount: -79000, // 4 ILS difference
        payee_name: 'Test Store',
        cleared: 'uncleared',
        import_id: null,
      }),
    ];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.pendingMatches).toHaveLength(1);
    expect(result.stats.pending).toBe(1);
  });

  it('does not fuzzy match when amount difference exceeds 400 ILS', () => {
    const provider = [
      createProviderTx({ date: '2025-03-10', amount: -75, description: 'Test Store' }),
    ];
    const ynab = [
      createYnabTx({
        id: 'pending-1',
        date: '2025-03-12',
        amount: -475010, // 400.01 ILS difference - too much
        payee_name: 'Test Store',
        cleared: 'uncleared',
        import_id: null,
      }),
    ];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.pendingMatches).toHaveLength(0);
    expect(result.stats.new).toBe(1);
  });

  it('fuzzy matches at exactly 400 ILS difference', () => {
    const provider = [
      createProviderTx({ date: '2025-03-10', amount: -75, description: 'Test Store' }),
    ];
    const ynab = [
      createYnabTx({
        id: 'pending-1',
        date: '2025-03-12',
        amount: -475000, // exactly 400 ILS difference
        payee_name: 'Test Store',
        cleared: 'uncleared',
        import_id: null,
      }),
    ];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.pendingMatches.map((m) => m.ynab.id)).toEqual(['pending-1']);
  });

  describe('the ±400 ILS same-payee tier never guesses', () => {
    // A monthly payment the user scheduled in YNAB at last year's amount: the bank charged
    // 350 ILS less. Same payee, same day, so it is the same payment, updated to the bank's amount.
    const scheduled = () =>
      createYnabTx({
        id: 'y-scheduled',
        date: '2026-12-10',
        amount: -4550000,
        payee_name: 'Mortgage Bank',
        cleared: 'uncleared',
        import_id: null,
      });
    const charge = (overrides: Partial<ProviderTransaction> = {}) =>
      createProviderTx({
        identifier: 'id-charge',
        date: '2026-12-10',
        amount: -4200,
        description: 'Mortgage Bank',
        ...overrides,
      });

    it('claims a scheduled row whose amount is off by up to 400 ILS', () => {
      const bank = charge();
      const result = matchTransactions([bank], [scheduled()], OPTS);

      expect(result.pendingMatches).toEqual([{ provider: bank, ynab: scheduled() }]);
      expect(result.newTransactions).toEqual([]);
    });

    it('sends both rows to review when two bank rows could each claim the one YNAB row', () => {
      const first = charge();
      const second = charge({ identifier: 'id-second', date: '2026-12-11', amount: -4400 });

      const result = matchTransactions([first, second], [scheduled()], OPTS);

      expect(result.pendingMatches).toEqual([]);
      expect(result.newTransactions).toEqual([first, second]);
    });

    it('sends the row to review when two YNAB rows are within reach', () => {
      const other = createYnabTx({ ...scheduled(), id: 'y-other', amount: -4300000 });

      const result = matchTransactions([charge()], [scheduled(), other], OPTS);

      expect(result.pendingMatches).toEqual([]);
      expect(result.stats.new).toBe(1);
    });

    it('lets an exact-amount sibling keep its row: the off-amount row goes to review', () => {
      const exact = charge({ identifier: 'id-exact', date: '2026-12-13', amount: -4550 });
      const off = charge();

      const result = matchTransactions([off, exact], [scheduled()], OPTS);

      expect(result.pendingMatches.map((m) => [m.provider.identifier, m.ynab.id])).toEqual([
        ['id-exact', 'y-scheduled'],
      ]);
      expect(result.newTransactions).toEqual([off]);
    });

    it('never pairs a refund with a charge: the sign must agree', () => {
      const refund = createProviderTx({ date: '2026-12-10', amount: 150, description: 'Shop A' });
      const charge = createYnabTx({
        id: 'y-charge',
        date: '2026-12-09',
        amount: -200000,
        payee_name: 'Shop A',
        cleared: 'uncleared',
        import_id: null,
      });

      const result = matchTransactions([refund], [charge], OPTS);

      expect(result.pendingMatches).toEqual([]);
      expect(result.newTransactions).toEqual([refund]);
    });

    it('still pairs a row with a ₪0 estimate of either sign', () => {
      const refund = createProviderTx({ date: '2026-12-10', amount: 150, description: 'Shop A' });
      const estimate = createYnabTx({
        id: 'y-estimate',
        date: '2026-12-10',
        amount: 0,
        payee_name: 'Shop A',
        cleared: 'uncleared',
        import_id: null,
      });

      const result = matchTransactions([refund], [estimate], OPTS);

      expect(result.pendingMatches.map((m) => m.ynab.id)).toEqual(['y-estimate']);
    });

    it('pairs the same rows for every permutation of the provider rows', () => {
      const exact = charge({ identifier: 'id-exact', date: '2026-12-13', amount: -4550 });
      const off = charge();
      const unrelated = charge({ identifier: 'id-unrelated', amount: -90, description: 'Cafe' });
      const rows = [off, exact, unrelated];
      const permutations = [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
      ];

      for (const order of permutations) {
        const result = matchTransactions(
          order.map((i) => itemAt(rows, i)),
          [scheduled()],
          OPTS
        );
        expect({
          pending: result.pendingMatches.map((m) => [m.provider.identifier, m.ynab.id]),
          fresh: result.newTransactions.map((t) => t.identifier).sort(),
        }).toEqual({
          pending: [['id-exact', 'y-scheduled']],
          fresh: ['id-charge', 'id-unrelated'],
        });
      }
    });
  });

  it('does not match cleared transactions with wider pending criteria', () => {
    const provider = [
      createProviderTx({ date: '2025-03-10', amount: -75, description: 'Test Store' }),
    ];
    const ynab = [
      createYnabTx({
        id: 'cleared-1',
        date: '2025-03-13', // 3 days, would match pending tier 1
        amount: -75000,
        payee_name: 'Test Store',
        cleared: 'cleared', // NOT pending
        import_id: null,
      }),
    ];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.pendingMatches).toHaveLength(0);
    expect(result.stats.new).toBe(1);
  });

  it('handles mixed cleared matches, pending matches, and new transactions', () => {
    const provider = [
      createProviderTx({ identifier: 'tx-1', date: '2025-01-10', amount: -100 }),
      createProviderTx({
        identifier: 'tx-2',
        date: '2025-01-20',
        amount: -200,
        description: 'Pending Store',
      }),
      createProviderTx({ identifier: 'tx-3', date: '2025-01-30', amount: -300 }),
    ];
    const ynab = [
      createYnabTx({ id: 'y1', date: '2025-01-10', amount: -100000, cleared: 'cleared' }),
      createYnabTx({
        id: 'y2',
        date: '2025-01-20',
        amount: -200000,
        payee_name: 'Pending Store',
        cleared: 'uncleared',
        import_id: null,
      }),
    ];

    const result = matchTransactions(provider, ynab, OPTS);

    expect(result.stats.matched).toBe(1);
    expect(result.stats.pending).toBe(1);
    expect(result.stats.new).toBe(1);
    expect(result.matchedTransactions[0]?.ynab.id).toBe('y1');
    expect(result.pendingMatches[0]?.ynab.id).toBe('y2');
  });

  it('backward compatible: works when cleared is undefined (no pending matches)', () => {
    const provider = [createProviderTx({ date: '2025-03-10', amount: -50 })];
    const ynab = [createYnabTx({ date: '2025-03-10', amount: -50000 })]; // no cleared field

    const result = matchTransactions(provider, ynab, OPTS);

    // Should match as regular (not pending) since cleared is undefined
    expect(result.matchedTransactions).toHaveLength(1);
    expect(result.pendingMatches).toHaveLength(0);
    expect(result.stats.matched).toBe(1);
    expect(result.stats.pending).toBe(0);
  });
});

describe('toYnabUpdateTransactions', () => {
  it('converts pending matches to update format', () => {
    const matches = [
      {
        provider: createProviderTx({ description: 'Real Store Name' }),
        ynab: createYnabTx({ id: 'ynab-pending-1' }),
        categoryId: 'cat-groceries',
      },
    ];

    const result = toYnabUpdateTransactions(matches);

    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe('ynab-pending-1');
    expect(result[0]?.payee_name).toBe('Real Store Name');
    expect(result[0]?.category_id).toBe('cat-groceries');
    expect(result[0]?.approved).toBe(false);
  });

  it('throws error when category_id is missing', () => {
    const matches = [
      {
        provider: createProviderTx(),
        ynab: createYnabTx(),
        categoryId: '',
      },
    ];

    expect(() => toYnabUpdateTransactions(matches)).toThrow('Pending match missing category_id');
  });

  it('includes memo when present', () => {
    const matches = [
      {
        provider: createProviderTx(),
        ynab: createYnabTx(),
        categoryId: 'cat-123',
        memo: 'Payment 1/3',
      },
    ];

    const result = toYnabUpdateTransactions(matches);

    expect(result[0]?.memo).toBe('Payment 1/3');
  });

  it('omits memo when not present', () => {
    const matches = [
      {
        provider: createProviderTx(),
        ynab: createYnabTx(),
        categoryId: 'cat-123',
      },
    ];

    const result = toYnabUpdateTransactions(matches);

    expect(result[0]?.memo).toBeUndefined();
  });

  describe('cleared — only when the YNAB row reads the bank amount after the update', () => {
    // A non-split update now WRITES the bank date/amount, so it always reads bank truth. A split
    // keeps its own amount (YNAB ignores amount changes on splits; a conversion's lines are
    // balanced against the existing total): clearing one whose amount differs from the bank's
    // would drop it out of the pending tiers without ever qualifying for the cleared
    // exact-amount tier, which is the duplicate hazard AGENTS.md warns about.
    const split = {
      subtransactions: [
        subTx({ id: 's1', amount: -2000000, category_id: 'cat-a' }),
        subTx({ id: 's2', amount: -884000, category_id: 'cat-b' }),
      ],
    };
    const update = (
      ynabAmount: number,
      extra: Record<string, unknown> = {},
      ynabDate = '2026-09-01',
      ynabExtra: Record<string, unknown> = {}
    ) =>
      toYnabUpdateTransactions([
        {
          provider: createProviderTx({ amount: -2800, date: '2026-09-01' }),
          ynab: createYnabTx({
            amount: ynabAmount,
            date: ynabDate,
            cleared: 'uncleared',
            import_id: null,
            ...ynabExtra,
          }),
          categoryId: 'cat-edu',
          ...extra,
        },
      ])[0];

    it('marks a plain-category update cleared when the amounts agree', () => {
      expect(update(-2800000)?.cleared).toBe('cleared');
    });

    it('marks a fuzzy-matched row cleared: the update corrects its amount to the bank', () => {
      expect(update(-2877000)?.cleared).toBe('cleared');
    });

    it('marks a row matched 3 days off cleared: the update corrects its date to the bank', () => {
      expect(update(-2800000, {}, '2026-09-04')?.cleared).toBe('cleared');
    });

    it('marks a categoryLocked update cleared when the amounts agree', () => {
      expect(update(-2800000, { categoryLocked: true })?.cleared).toBe('cleared');
    });

    it('never touches a row that is already cleared or RECONCILED (would un-reconcile it)', () => {
      // /code-review finding 2: the import-id re-offer path sends already-cleared rows here.
      for (const status of ['cleared', 'reconciled'] as const) {
        const [body] = toYnabUpdateTransactions([
          {
            provider: createProviderTx({ amount: -2800, date: '2026-09-01' }),
            ynab: createYnabTx({ amount: -2800000, date: '2026-09-01', cleared: status }),
            categoryId: 'cat-edu',
          },
        ]);
        expect(body).not.toHaveProperty('cleared');
      }
    });

    it('leaves a categoryLocked split whose amount differs uncleared', () => {
      expect(
        update(-2884000, { categoryLocked: true, categoryId: null }, '2026-09-01', split)?.cleared
      ).toBeUndefined();
    });

    it('leaves an existing split matched 3 days off uncleared (its date cannot be written)', () => {
      expect(
        update(-2884000, { categoryLocked: true, categoryId: null }, '2026-09-04', {
          ...split,
          amount: -2800000,
        })?.cleared
      ).toBeUndefined();
    });
  });

  describe('bank-truth date and amount', () => {
    // A scheduled YNAB row dated 01/08 matched to the bank's 02/08 payment used to keep the
    // estimated date after import, because updates carried no date/amount.
    const provider = createProviderTx({ amount: -2800, date: '2026-08-02' });
    const ynab = createYnabTx({
      id: 'sched-1_2026-08-01',
      amount: -2795000,
      date: '2026-08-01',
      cleared: 'uncleared',
      import_id: null,
    });

    it('a plain-category update writes the bank date and amount', () => {
      const [body] = toYnabUpdateTransactions([{ provider, ynab, categoryId: 'cat-edu' }]);
      expect(body).toMatchObject({ date: '2026-08-02', amount: -2800000 });
    });

    it('a categoryLocked row gets neither, even without subtransactions in our data', () => {
      // Locked = split or unassignable category (`isLockedSplit`). A scheduled-occurrence split
      // can arrive without its lines, so `isSplitTransaction` alone would miss it; YNAB would
      // then silently ignore the date/amount and the row would be cleared at its old amount.
      const [body] = toYnabUpdateTransactions([
        { provider, ynab, categoryId: null, categoryLocked: true },
      ]);
      expect(body).not.toHaveProperty('date');
      expect(body).not.toHaveProperty('amount');
      expect(body).not.toHaveProperty('cleared'); // −2795 at YNAB vs −2800 at the bank
    });

    it('a row that is already cleared or reconciled gets neither (the import-id re-offer path)', () => {
      // A re-offered import-id match can be cleared/reconciled, and the legacy date-only tier
      // exists precisely to respect an amount the user EDITED in YNAB — never overwrite that.
      for (const cleared of ['cleared', 'reconciled'] as const) {
        const [body] = toYnabUpdateTransactions([
          { provider, ynab: { ...ynab, cleared }, categoryId: 'cat-edu' },
        ]);
        expect(body).not.toHaveProperty('date');
        expect(body).not.toHaveProperty('amount');
      }
    });

    it('writesBankTruth: only an uncleared, non-split, non-locked, non-conversion row', () => {
      expect(writesBankTruth(ynab)).toBe(true);
      expect(writesBankTruth({ ...ynab, cleared: 'cleared' })).toBe(false);
      const { cleared: _omit, ...noCleared } = ynab;
      expect(writesBankTruth(noCleared)).toBe(false);
      expect(writesBankTruth(ynab, { categoryLocked: true })).toBe(false);
      expect(writesBankTruth(ynab, { splitConversion: true })).toBe(false);
      expect(writesBankTruth({ ...ynab, subtransactions: [subTx(), subTx({ id: 'sub-2' })] })).toBe(
        false
      );
    });

    it('an existing split gets neither (YNAB ignores both on a split)', () => {
      const [body] = toYnabUpdateTransactions([
        {
          provider,
          ynab: {
            ...ynab,
            subtransactions: [
              subTx({ id: 's1', amount: -2000000, category_id: 'a' }),
              subTx({ id: 's2', amount: -795000, category_id: 'b' }),
            ],
          },
          categoryId: null,
          categoryLocked: true,
        },
      ]);
      expect(body).not.toHaveProperty('date');
      expect(body).not.toHaveProperty('amount');
    });

    it('a split conversion gets neither (its lines are balanced against the YNAB amount)', () => {
      const [body] = toYnabUpdateTransactions(
        [
          {
            provider,
            ynab,
            categoryId: null,
            splitLines: [
              {
                lineId: 'sl-1',
                amount: -2000000,
                categoryId: 'cat-a',
                categoryName: 'A',
                memo: null,
              },
              {
                lineId: 'sl-2',
                amount: -795000,
                categoryId: 'cat-b',
                categoryName: 'B',
                memo: null,
              },
            ],
          },
        ],
        { allowSplitConversion: true }
      );
      expect(body).not.toHaveProperty('date');
      expect(body).not.toHaveProperty('amount');
    });
  });

  describe('memo — the final memo is written only when it differs from YNAB', () => {
    const body = (memo: string | null | undefined, ynabMemo: string | null) =>
      toYnabUpdateTransactions([
        {
          provider: createProviderTx({ memo: 'bank memo' }),
          ynab: createYnabTx({ memo: ynabMemo }),
          categoryId: 'cat-1',
          ...(memo !== undefined ? { memo } : {}),
        },
      ])[0];

    it('omits memo when the final memo equals the YNAB memo (trimmed)', () => {
      expect(body('invoice', ' invoice ')).not.toHaveProperty('memo');
    });

    it('sends a changed memo', () => {
      expect(body('edited', 'invoice')?.memo).toBe('edited');
    });

    it('sends an explicit null when the user cleared a memo YNAB has', () => {
      expect(body(null, 'invoice')).toHaveProperty('memo', null);
    });

    it('omits memo when both are empty', () => {
      expect(body(null, null)).not.toHaveProperty('memo');
      expect(body('  ', '')).not.toHaveProperty('memo');
    });

    it('never consults provider.memo: a match stating no memo leaves the YNAB memo alone', () => {
      expect(body(undefined, null)).not.toHaveProperty('memo');
      expect(body(undefined, 'invoice')).not.toHaveProperty('memo');
    });
  });

  // --- The 5-row table from the spec -------------------------------------------------

  it('a plain categoryId row: the full body', () => {
    const matches = [
      {
        provider: createProviderTx({ description: 'Real Store' }),
        ynab: createYnabTx({ id: 'ynab-pending-1' }),
        categoryId: 'cat-123',
        memo: 'note',
      },
    ];

    const result = toYnabUpdateTransactions(matches);

    expect(result).toEqual([
      {
        id: 'ynab-pending-1',
        payee_name: 'Real Store',
        category_id: 'cat-123',
        approved: false,
        memo: 'note',
        // No date/amount/cleared: the fixture's row is not `uncleared` — only a pending
        // (uncleared) row is ever corrected to bank truth or lifted to cleared.
      },
    ]);
  });

  it('categoryLocked emits payee/memo only — NO category_id, NO subtransactions', () => {
    const matches = [
      {
        provider: createProviderTx({ description: 'Existing Split Payee' }),
        ynab: createYnabTx({ id: 'ynab-pending-1' }),
        categoryId: null,
        categoryLocked: true,
        memo: 'update',
        // A locked row might still carry stale splitLines from a prior edit; must be ignored.
        splitLines: [
          { lineId: 'sl-1', amount: -100000, categoryId: 'cat-a', categoryName: 'A', memo: null },
        ],
      },
    ];

    const result = toYnabUpdateTransactions(matches, { allowSplitConversion: true });

    expect(result[0]).toEqual({
      id: 'ynab-pending-1',
      payee_name: 'Existing Split Payee',
      approved: false,
      memo: 'update',
      // No bank truth on a locked row.
    });
    expect(result[0]).not.toHaveProperty('category_id');
    expect(result[0]).not.toHaveProperty('subtransactions');
  });

  it('splitLines + allowSplitConversion: true converts the pending row to a split, validated against ynab.amount', () => {
    const matches = [
      {
        provider: createProviderTx({ amount: -187.36 }), // toMilliunits => -187360
        ynab: createYnabTx({ amount: -191330 }), // the REAL existing YNAB amount
        categoryId: null,
        splitLines: [
          { lineId: 'sl-1', amount: -60000, categoryId: 'cat-a', categoryName: 'A', memo: null },
          { lineId: 'sl-2', amount: -131330, categoryId: 'cat-b', categoryName: 'B', memo: null },
        ], // sums to -191330 == ynab.amount (NOT the bank amount)
      },
    ];

    const result = toYnabUpdateTransactions(matches, { allowSplitConversion: true });

    expect(result[0]?.category_id).toBeNull();
    expect(result[0]?.subtransactions).toEqual([
      { amount: -60000, category_id: 'cat-a' },
      { amount: -131330, category_id: 'cat-b' },
    ]);
    expect(result[0]?.approved).toBe(false);
  });

  it('splitLines + allowSplitConversion: false throws rather than silently discarding the split', () => {
    const matches = [
      {
        provider: createProviderTx({ description: 'Cable Co', date: '2025-04-01' }),
        ynab: createYnabTx({ id: 'ynab-cable', amount: -100000 }),
        categoryId: null,
        splitLines: [
          { lineId: 'sl-1', amount: -40000, categoryId: 'cat-a', categoryName: 'A', memo: null },
          { lineId: 'sl-2', amount: -60000, categoryId: 'cat-b', categoryName: 'B', memo: null },
        ], // balanced — the throw must be about the conversion flag, not validation
      },
    ];

    // The row by its YNAB id: this text can reach the log, which never names a payee.
    expect(() => toYnabUpdateTransactions(matches, { allowSplitConversion: false })).toThrow(
      /unsupported\): YNAB row ynab-cable$/
    );
  });

  it('names no payee and no amount when a pending row cannot be written (DECISIONS #174)', () => {
    const row = {
      provider: createProviderTx({ description: 'Cable Co' }),
      ynab: createYnabTx({ id: 'ynab-cable', amount: -100000 }),
      categoryId: null,
    };
    const splitLines = [
      { lineId: 'sl-1', amount: -40000, categoryId: 'cat-a', categoryName: 'A', memo: null },
      { lineId: 'sl-2', amount: -40000, categoryId: 'cat-b', categoryName: 'B', memo: null },
    ];
    expect(() => toYnabUpdateTransactions([row])).toThrow(
      /^Pending match missing category_id: YNAB row ynab-cable$/
    );
    expect(() =>
      toYnabUpdateTransactions([{ ...row, splitLines }], { allowSplitConversion: true })
    ).toThrow(/^Invalid split for YNAB row ynab-cable: unbalanced$/);
  });

  it('defaults allowSplitConversion to PENDING_SPLIT_CONVERSION_SUPPORTED when options is omitted', () => {
    const matches = [
      {
        provider: createProviderTx(),
        ynab: createYnabTx({ amount: -100000 }),
        categoryId: null,
        splitLines: [
          { lineId: 'sl-1', amount: -40000, categoryId: 'cat-a', categoryName: 'A', memo: null },
          { lineId: 'sl-2', amount: -60000, categoryId: 'cat-b', categoryName: 'B', memo: null },
        ],
      },
    ];

    if (PENDING_SPLIT_CONVERSION_SUPPORTED) {
      expect(() => toYnabUpdateTransactions(matches)).not.toThrow();
    } else {
      expect(() => toYnabUpdateTransactions(matches)).toThrow();
    }
  });

  describe('income-only category policy', () => {
    // -40000 groceries + 10000 RTA (disallowed) + -70000 groceries = -100000 == ynab.amount
    const outflowLines = [
      {
        lineId: 'sl-1',
        amount: -40000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
        memo: null,
      },
      {
        lineId: 'sl-2',
        amount: 10000,
        categoryId: RTA_ID,
        categoryName: 'Inflow: Ready to Assign',
        memo: null,
      },
      {
        lineId: 'sl-3',
        amount: -70000,
        categoryId: 'groceries',
        categoryName: '🍎 Groceries',
        memo: null,
      },
    ];

    it('throws for a split-conversion whose lines balance but contain a disallowed category, when given the snapshot', () => {
      const matches = [
        {
          provider: createProviderTx({ amount: -100 }),
          ynab: createYnabTx({ amount: -100000 }),
          categoryId: null,
          splitLines: outflowLines,
        },
      ];

      expect(() =>
        toYnabUpdateTransactions(matches, { allowSplitConversion: true, categories: CATEGORIES })
      ).toThrow(/income-only/);
    });

    it('does not throw for the same split when no snapshot is given (unchanged behavior)', () => {
      const matches = [
        {
          provider: createProviderTx({ amount: -100 }),
          ynab: createYnabTx({ amount: -100000 }),
          categoryId: null,
          splitLines: outflowLines,
        },
      ];

      expect(() => toYnabUpdateTransactions(matches, { allowSplitConversion: true })).not.toThrow();
    });
  });
});

describe('stripUnassignableCategories', () => {
  const SPLIT_ID = 'aa000005-0000-4000-8000-000000000005'; // YNAB's "Split" pseudo-category
  const upd = (over: Partial<YnabUpdateTransaction> = {}): YnabUpdateTransaction => ({
    id: 'y1',
    payee_name: 'P',
    category_id: 'cat-real',
    approved: false,
    ...over,
  });

  it('drops a category id the budget cannot accept (preserving an existing split)', () => {
    const out = stripUnassignableCategories(
      [upd({ category_id: SPLIT_ID })],
      new Set(['cat-real'])
    );
    expect(out[0]).not.toHaveProperty('category_id');
    expect(out[0]?.payee_name).toBe('P'); // the rest of the update survives
  });

  it('keeps a category id that IS assignable', () => {
    const out = stripUnassignableCategories([upd()], new Set(['cat-real']));
    expect(out[0]?.category_id).toBe('cat-real');
  });

  it('no-ops on an empty snapshot rather than stripping everything', () => {
    // An empty snapshot means "we don't know what's assignable" — stripping every category
    // there would quietly import uncategorized.
    const input = [upd({ category_id: SPLIT_ID })];
    expect(stripUnassignableCategories(input, new Set())).toBe(input);
  });

  it('leaves updates without a category alone (transfers)', () => {
    const transfer = upd({ payee_id: 'tp-1' });
    delete transfer.category_id;
    const out = stripUnassignableCategories([transfer], new Set(['cat-real']));
    expect(out[0]).toEqual(transfer);
  });

  it('does not mutate its input', () => {
    const input = [upd({ category_id: SPLIT_ID })];
    stripUnassignableCategories(input, new Set(['cat-real']));
    expect(input[0]?.category_id).toBe(SPLIT_ID);
  });

  it('leaves a split update (category_id: null + subtransactions) byte-for-byte untouched', () => {
    // Pins the currently-accidental behavior: category_id: null is falsy, so the `!tx.category_id`
    // guard already treats it like "no category to strip" — this is the ONLY thing stopping this
    // path from stripping a legitimate split's subtransactions too. See stripUnassignableCategories'
    // doc comment: it exists for LEGACY sessions on disk, not new split writes.
    const split: YnabUpdateTransaction = {
      id: 'y1',
      category_id: null,
      subtransactions: [
        { amount: -40000, category_id: 'cat-a' },
        { amount: -60000, category_id: 'cat-b' },
      ],
      approved: false,
    };
    const out = stripUnassignableCategories([split], new Set(['cat-real']));
    expect(out[0]).toBe(split);
  });
});

describe('assignableCategoryIds', () => {
  it('flattens every category id across groups', () => {
    const ids = assignableCategoryIds([
      { groupName: 'A', groupId: 'g1', categories: [{ id: 'c1', name: 'X', fullName: 'A / X' }] },
      { groupName: 'B', groupId: 'g2', categories: [{ id: 'c2', name: 'Y', fullName: 'B / Y' }] },
    ]);
    expect(ids).toEqual(new Set(['c1', 'c2']));
  });

  it('is empty for an empty snapshot', () => {
    expect(assignableCategoryIds([]).size).toBe(0);
  });
});

describe('matchTransactions — transfer-placeholder tier (rule-driven)', () => {
  // The case this tier exists for: Hapoalim debits מקס איט פיננסי −600 on 08-01; the
  // user's YNAB placeholder is a pending transfer "Transfer : Max - 7101 (A)" dated 08-02
  // with an ESTIMATED amount. No exact-amount tier can see it (amount differs) and no payee
  // tier can see it (Hebrew description vs English transfer payee) — only the rule-resolved
  // target-account identity connects the two.
  const providerTx = (overrides: Partial<ProviderTransaction> = {}): ProviderTransaction =>
    createProviderTx({
      date: '2026-08-01',
      amount: -600,
      description: 'מקס איט פיננסי',
      identifier: 'max-1',
      ...overrides,
    });

  const placeholder = (overrides: Partial<YnabTransaction> = {}): YnabTransaction =>
    createYnabTx({
      id: 'y-max-placeholder',
      date: '2026-08-02',
      amount: -120000, // ≈₪120 estimate — nowhere near the actual −600
      payee_name: 'Transfer : Max - 7101 (A)',
      cleared: 'uncleared',
      transfer_account_id: 'acct-max',
      ...overrides,
    });

  const transferDirective = {
    kind: 'transfer' as const,
    transferPayeeId: 'tp-max',
    transferAccountId: 'acct-max',
    transferAccountName: 'Max - 7101 (A)',
  };

  const withDirective = (tx: ProviderTransaction) => new Map([[tx, transferDirective]]);

  it('matches a rule-classified transfer to the pending placeholder despite the amount gap', () => {
    const tx = providerTx();
    const result = matchTransactions([tx], [placeholder()], {
      ...OPTS,
      directives: withDirective(tx),
    });

    expect(result.pendingMatches).toHaveLength(1);
    expect(result.pendingMatches[0]?.ynab.id).toBe('y-max-placeholder');
    expect(result.newTransactions).toHaveLength(0);
  });

  it('without a directive the same row stays NEW (tier requires the rule signal)', () => {
    const result = matchTransactions([providerTx()], [placeholder()], OPTS);

    expect(result.newTransactions).toHaveLength(1);
    expect(result.pendingMatches).toHaveLength(0);
  });

  it('requires the SAME target account — a transfer to another card never matches', () => {
    const tx = providerTx();
    const result = matchTransactions([tx], [placeholder({ transfer_account_id: 'acct-visa' })], {
      ...OPTS,
      directives: withDirective(tx),
    });

    expect(result.newTransactions).toHaveLength(1);
  });

  it('never claims a non-transfer YNAB row (transfer_account_id absent)', () => {
    const tx = providerTx();
    const nonTransfer = placeholder();
    delete nonTransfer.transfer_account_id;
    const result = matchTransactions([tx], [nonTransfer], {
      ...OPTS,
      directives: withDirective(tx),
    });

    expect(result.newTransactions).toHaveLength(1);
  });

  it('requires the same direction — an inflow never claims an outflow placeholder', () => {
    const tx = providerTx({ amount: 600 }); // refund/inflow
    const result = matchTransactions([tx], [placeholder()], {
      ...OPTS,
      directives: withDirective(tx),
    });

    expect(result.newTransactions).toHaveLength(1);
  });

  it('claims a ZERO-amount placeholder — a ₪0 estimate has no direction to disagree with', () => {
    // Not an edge case: EVERY one of the live budget's monthly card-payment placeholders
    // carries amount 0 (measured 2026-09-02), so this is the tier's most common input.
    const tx = providerTx();
    const result = matchTransactions([tx], [placeholder({ amount: 0 })], {
      ...OPTS,
      directives: withDirective(tx),
    });

    expect(result.pendingMatches).toHaveLength(1);
    expect(result.pendingMatches[0]?.ynab.id).toBe('y-max-placeholder');
    expect(result.newTransactions).toHaveLength(0);
  });

  it('honors the ±3 day window (4 days off stays NEW)', () => {
    const tx = providerTx({ date: '2026-08-01' });
    const inWindow = matchTransactions([tx], [placeholder({ date: '2026-08-04' })], {
      ...OPTS,
      directives: withDirective(tx),
    });
    expect(inWindow.pendingMatches).toHaveLength(1);

    const tooFar = matchTransactions([tx], [placeholder({ date: '2026-08-05' })], {
      ...OPTS,
      directives: withDirective(tx),
    });
    expect(tooFar.newTransactions).toHaveLength(1);
  });

  it('ignores a CLEARED transfer (only exact-amount tiers may take those)', () => {
    const tx = providerTx();
    const result = matchTransactions([tx], [placeholder({ cleared: 'cleared' })], {
      ...OPTS,
      directives: withDirective(tx),
    });

    expect(result.newTransactions).toHaveLength(1);
  });

  it('defers to the exact-amount tiers — a cleared exact match wins as MATCHED, not pending', () => {
    const tx = providerTx();
    const exactCleared = placeholder({ amount: -600000, date: '2026-08-01', cleared: 'cleared' });
    const result = matchTransactions([tx], [exactCleared], {
      ...OPTS,
      directives: withDirective(tx),
    });

    expect(result.matchedTransactions).toHaveLength(1);
    expect(result.pendingMatches).toHaveLength(0);
  });

  it('refuses a placeholder already reconciled with a DIFFERENT bank row (ledger guard)', () => {
    const tx = providerTx();
    const settled = buildDecisionLookup({
      schemaVersion: DECISION_SCHEMA_VERSION,
      decisions: [
        {
          ynabAccountId: 'acct-1',
          providerKey: 'some-other-bank-row',
          ynabTransactionId: 'y-max-placeholder',
          at: '2026-07-01T00:00:00.000Z',
        },
      ],
    });
    const result = matchTransactions([tx], [placeholder()], {
      ...OPTS,
      decisions: settled,
      directives: withDirective(tx),
    });

    expect(result.newTransactions).toHaveLength(1);
  });

  it('first unmatched row wins; a second debit to the same card stays NEW', () => {
    const first = providerTx({ identifier: 'max-1', date: '2026-08-01' });
    const second = providerTx({ identifier: 'max-2', date: '2026-08-02', amount: -300 });
    const directives = new Map([
      [first, transferDirective],
      [second, transferDirective],
    ]);
    const result = matchTransactions([first, second], [placeholder()], { ...OPTS, directives });

    expect(result.pendingMatches).toHaveLength(1);
    expect(result.pendingMatches[0]?.provider.identifier).toBe('max-1');
    expect(result.newTransactions).toHaveLength(1);
    expect(result.newTransactions[0]?.identifier).toBe('max-2');
  });
});

describe('REVIEW_STATUSES (single source of truth for reviewStatus)', () => {
  it('is exactly the four review statuses, in the documented order', () => {
    expect(REVIEW_STATUSES).toEqual(['pending', 'approved', 'skipped', 'imported']);
  });

  it('the derived ReviewStatus type accepts a value from the const array', () => {
    const s: ReviewStatus = 'approved';
    expect(REVIEW_STATUSES as readonly string[]).toContain(s);
  });
});
