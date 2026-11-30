import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  extractPayeeFromMemo,
  extractPurposeFromMemo,
  extractCardRefLast4,
  classifyProviderRows,
  resolveDirectives,
  collectTransferTargetRefs,
  validateProviderRules,
  loadProviderRules,
  type ProviderRules,
  type RowDirective,
} from './provider-rules.js';
import type { ProviderTransaction } from './types.js';
import { indexAccounts, type TargetAccount } from './account-names.js';
import { CONFIG_GUIDANCE, isConfigFileError } from './config-files.js';
import { readFixtureJson } from './test-support/config-files.js';

/**
 * Config-driven port of the hapoalim-classify suite (all 40 cases re-expressed as
 * directives from the fixture rule set, test-support/fixtures/provider-rules.json) + the OneZero transfer map / ONE PLUS
 * skip, the isracard/amex/visaCal skip rules, precedence, and merge-load semantics.
 * The `hapoalim-classify` module and its test suite were retired — this
 * suite is the surviving home of that coverage.
 */

// --- fixtures ---

const tx = (
  description: string,
  memo?: string | null,
  amount = -100,
  date = '2026-05-02'
): ProviderTransaction => ({
  date,
  amount,
  description,
  type: 'normal',
  ...(memo != null ? { memo } : {}),
});

// The fixture rule set drives the ported suites — read it directly (not via
// loadProviderRules) so a developer's gitignored live file can't skew the tests.
const rules = readFixtureJson('provider-rules.json') as ProviderRules;

const one = (provider: string, row: ProviderTransaction): RowDirective =>
  classifyProviderRows(provider, [row], rules)[0]!;

// --- memo extraction helpers (ported from the retired hapoalim-classify) ---

describe('extractPayeeFromMemo', () => {
  it('extracts the payee after לטובת: and before the עבור: purpose clause', () => {
    expect(extractPayeeFromMemo('לטובת: עידו כרמי. עבור: אימונים חודש מאי.')).toBe('עידו כרמי');
  });

  it('extracts when there is no עבור clause (trailing period)', () => {
    expect(extractPayeeFromMemo('לטובת: אלכס ישראלי.')).toBe('אלכס ישראלי');
  });

  it('extracts when there is no trailing punctuation', () => {
    expect(extractPayeeFromMemo('לטובת: טל גבע')).toBe('טל גבע');
  });

  // Regression: Hebrew company names use abbreviation dots (ק.ל.); only the
  // sentence-ending period may be stripped, never the dots inside the name.
  it('keeps internal abbreviation dots in the payee, strips only the sentence period', () => {
    expect(
      extractPayeeFromMemo('לטובת: ק.ל. מסגרות דוגמה. עבור: מקדמה לפרויקט - לקוח דוגמה.')
    ).toBe('ק.ל. מסגרות דוגמה');
  });

  it('strips the trailing period after an abbreviation payee with no עבור clause', () => {
    expect(extractPayeeFromMemo('לטובת: ק.ל. מסגרות דוגמה.')).toBe('ק.ל. מסגרות דוגמה');
  });

  it('keeps an abbreviation payee that has no trailing period', () => {
    expect(extractPayeeFromMemo('לטובת: ק.ל. מסגרות דוגמה')).toBe('ק.ל. מסגרות דוגמה');
  });

  it('handles a payee containing a number followed by a עבור clause', () => {
    expect(extractPayeeFromMemo('לטובת: מסגריית הגליל 18. עבור: הזמנה 2.')).toBe(
      'מסגריית הגליל 18'
    );
  });

  it('trims surrounding whitespace and a hyphenated name', () => {
    expect(extractPayeeFromMemo('לטובת: מוטב- הכרמלים ה. עבור: מקדמה להזמנה.')).toBe(
      'מוטב- הכרמלים ה'
    );
  });

  it('returns null when there is no לטובת marker', () => {
    expect(extractPayeeFromMemo('עבור: מזהה 900007109.')).toBeNull();
    expect(extractPayeeFromMemo('')).toBeNull();
    expect(extractPayeeFromMemo(null)).toBeNull();
    expect(extractPayeeFromMemo(undefined)).toBeNull();
  });
});

describe('extractPurposeFromMemo', () => {
  it('extracts the purpose after עבור:, stripping the trailing period', () => {
    expect(
      extractPurposeFromMemo('לטובת: ק.ל. מסגרות דוגמה. עבור: מקדמה לפרויקט - לקוח דוגמה.')
    ).toBe('מקדמה לפרויקט - לקוח דוגמה');
  });

  it('extracts a purpose-only memo (no לטובת prefix)', () => {
    expect(extractPurposeFromMemo('עבור: מזהה 900007109.')).toBe('מזהה 900007109');
  });

  it('returns null when there is no עבור clause', () => {
    expect(extractPurposeFromMemo('לטובת: אלכס ישראלי.')).toBeNull();
    expect(extractPurposeFromMemo('המבצע: שרותי ברוקר והשקעות בישר.')).toBeNull();
    expect(extractPurposeFromMemo('')).toBeNull();
    expect(extractPurposeFromMemo(null)).toBeNull();
    expect(extractPurposeFromMemo(undefined)).toBeNull();
  });
});

describe('extractCardRefLast4 (the labelled id wins; otherwise the LAST run, never a leading date/amount)', () => {
  // "ישראכרט בע"מ" CC payments embed the paying card in the memo's id/reference number,
  // whose LAST FOUR digits are the card suffix: "עבור: מזהה 900007109." → "7109".
  it('returns the last 4 digits of the memo reference number', () => {
    expect(extractCardRefLast4('עבור: מזהה 900007109.')).toBe('7109');
  });

  it('prefers the מזהה-labelled number over an EARLIER reference number', () => {
    // Was "returns the last 4 of the first long number" → "7105": a receipt number ahead of the
    // card id used to win, so the specific memoLast4 rule missed and the row fell to review.
    expect(extractCardRefLast4('אסמכתא: 7105. מזהה 11112222')).toBe('2222');
  });

  it('tolerates a colon/dash after the label (defensive — not yet observed in a real memo)', () => {
    expect(extractCardRefLast4('מזהה: 900017106')).toBe('7106');
    expect(extractCardRefLast4('מזהה - 900017106')).toBe('7106');
  });

  it('without a label, takes the LAST 4+-digit run (a leading date or amount never wins)', () => {
    expect(extractCardRefLast4('תשלום 20260315 עבור 900007109')).toBe('7109');
    expect(extractCardRefLast4('900007109')).toBe('7109');
  });

  it('returns null with no number, a too-short number, an empty/missing memo', () => {
    expect(extractCardRefLast4('עבור: כללי')).toBeNull();
    expect(extractCardRefLast4('123')).toBeNull();
    expect(extractCardRefLast4('')).toBeNull();
    expect(extractCardRefLast4(null)).toBeNull();
    expect(extractCardRefLast4(undefined)).toBeNull();
  });

  it('stays linear on an adversarial memo: the label followed by 200k spaces and no digits (ReDoS guard)', () => {
    // Memos are bank-controlled and unbounded. Two separate `\s*` runs around an optional
    // `[:-]?` backtrack quadratically when no digit run follows (measured 19 s at 200k spaces);
    // one `[\s:-]*` class has a single way to match and returns in under 1 ms. The bound is
    // elapsed time, not Jest's timeout: a synchronous test cannot be interrupted, and Jest
    // reports it as passed however long it ran.
    const started = performance.now();
    expect(extractCardRefLast4('מזהה' + ' '.repeat(200_000) + 'x')).toBeNull();
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

// --- hapoalim via the fixture rules (port of classifyHapoalimTransaction) ---

describe('hapoalim seed — confident transfers', () => {
  it('Max card payment → regular (rule removed: the Max - 7101 card is closed in YNAB)', () => {
    // The owner closed the Max - 7101 (A) account in 2026-11. Under fail-loud target
    // validation the dead rule blocked every Hapoalim sync, so the seed dropped it; a late
    // מקס איט charge lands in review as a regular row, like the דיסקונט rule below.
    expect(one('hapoalim', tx('מקס איט פיננסי', '', -1046.32))).toEqual({ kind: 'regular' });
  });

  it('Discount standing transfer → regular (rule removed: the account is closed in YNAB)', () => {
    // The דיסקונט rule targeted "Checking - Discount", which no longer exists as an open
    // account — under fail-loud target validation a dead rule would block every sync, so
    // the seed dropped it. The row simply lands in review as a regular row.
    expect(one('hapoalim', tx('בנק דיסקונט למ', '', -8427.15))).toEqual({ kind: 'regular' });
  });

  it('cash withdrawals → transfer to Cash (Wallet)', () => {
    expect(one('hapoalim', tx('משיכת מזומן', '', -10000))).toEqual({
      kind: 'transfer',
      targetAccount: 'Cash (Wallet)',
    });
    expect(one('hapoalim', tx('משיכה מבנקט', '', -6000))).toEqual({
      kind: 'transfer',
      targetAccount: 'Cash (Wallet)',
    });
  });

  it('inbound Broker credit → transfer from Investment - Broker', () => {
    expect(one('hapoalim', tx('זיכוי מבנק דוגמה', 'המבצע: שרותי ברוקר בע"מ.', 27410.6))).toEqual({
      kind: 'transfer',
      targetAccount: 'Investment - Broker',
    });
  });

  it("brokerage credit (העב' במקבץ-נט) → transfer from Investment - Broker", () => {
    expect(one('hapoalim', tx("העב' במקבץ-נט", 'המבצע: שרותי ברוקר', 16800))).toEqual({
      kind: 'transfer',
      targetAccount: 'Investment - Broker',
    });
  });

  it('international credit (זיכוי בינלאומי) → transfer from Pension - Alex', () => {
    expect(one('hapoalim', tx('זיכוי בינלאומי', '', 10000))).toEqual({
      kind: 'transfer',
      targetAccount: 'Pension - Alex',
    });
  });
});

describe('hapoalim seed — memo-derived payees (לטובת:)', () => {
  it('a generic bank transfer to a real person → payee directive with the purpose memo', () => {
    expect(
      one('hapoalim', tx('העברה מהבנק', 'לטובת: עידו כרמי. עבור: אימונים חודש מאי.', -1860))
    ).toEqual({ kind: 'payee', payee: 'עידו כרמי', memo: 'אימונים חודש מאי' });
  });

  it("the same pattern on העברה לאחר / העב' לאחר-נייד", () => {
    expect(one('hapoalim', tx('העברה לאחר', 'לטובת: ברקן ליאת. עבור: שיעורים.', -840))).toEqual({
      kind: 'payee',
      payee: 'ברקן ליאת',
      memo: 'שיעורים',
    });
    expect(one('hapoalim', tx("העב' לאחר-נייד", 'לטובת: רפאלו קורן.', -4710))).toEqual({
      kind: 'payee',
      payee: 'רפאלו קורן',
    });
  });

  it('a self-transfer (לטובת: אלכס ישראלי) → transfer to Checking - One Zero, NOT a payee', () => {
    expect(one('hapoalim', tx('העברה מהבנק', 'לטובת: אלכס ישראלי.', -10000))).toEqual({
      kind: 'transfer',
      targetAccount: 'Checking - One Zero',
    });
  });

  it('a generic transfer with no parseable memo → regular (keeps the bank description)', () => {
    expect(one('hapoalim', tx('העברה מהבנק', '', -500))).toEqual({ kind: 'regular' });
  });
});

describe('hapoalim seed — loan deductions → category directive', () => {
  it('loan repayments → Loan Payments (with the purpose memo)', () => {
    expect(one('hapoalim', tx('החזר הלוואה', 'עבור: אלכס ישראלי', -1874.3))).toEqual({
      kind: 'category',
      categoryName: 'Loan Payments',
      memo: 'אלכס ישראלי',
    });
    expect(one('hapoalim', tx('הלוואה מסלול ג', 'עבור: אלכס ישראלי', -912.4))).toEqual({
      kind: 'category',
      categoryName: 'Loan Payments',
      memo: 'אלכס ישראלי',
    });
  });
});

describe('hapoalim seed — CC-payment transfers map to the right card', () => {
  it('"ישראכרט בע"מ" (memo carries card id …7109) → transfer to Isracard - 7109 (A)', () => {
    expect(one('hapoalim', tx('ישראכרט בע"מ', 'עבור: מזהה 900007109.', -1342.56))).toEqual({
      kind: 'transfer',
      targetAccount: 'Isracard - 7109 (A)',
    });
  });

  it('a memo that carries a date BEFORE the card id still maps to Isracard - 7109 (A)', () => {
    // Synthetic memo (no real Hapoalim memo with a leading number has been observed yet): with
    // the old first-run extractor "0315" ≠ 7109/7106, and because the bare-ישראכרט fallback is
    // anchored, such a payment would fall through to review as a regular row rather than be
    // mis-attributed.
    expect(
      one('hapoalim', tx('ישראכרט בע"מ', 'עבור: תשלום 20260315 מזהה 900007109.', -1342.56))
    ).toEqual({ kind: 'transfer', targetAccount: 'Isracard - 7109 (A)' });
  });

  it('"ישראכרט-כ.ויזה" (memo carries card id …7106) → transfer to Isracard - 7106 (A)', () => {
    // A second Isracard card on the same login as 7105 (one 1Password item), so the memo's
    // card id is the ONLY thing separating the two cards' Hapoalim payments — and note the
    // description variant differs from the 7109 rule's ישראכרט בע"מ, which is why both
    // memoLast4 rules keep an UNANCHORED ישראכרט pattern.
    expect(
      one('hapoalim', tx('ישראכרט-כ.ויזה', 'עבור: מזהה 900017106.', -1385, '2026-08-01'))
    ).toEqual({ kind: 'transfer', targetAccount: 'Isracard - 7106 (A)' });
  });

  it('bare "ישראכרט" (no memo) → transfer to Isracard - 7105 (A)', () => {
    // 7105's payment is the only one that arrives with no card id at all; the seed's
    // fallback is anchored (^ישראכרט$) to exactly that shape.
    expect(one('hapoalim', tx('ישראכרט', '', -1263.48))).toEqual({
      kind: 'transfer',
      targetAccount: 'Isracard - 7105 (A)',
    });
  });

  it('"כאל" → transfer to VISA - 7103 (A)', () => {
    expect(one('hapoalim', tx('כאל', '', -15872.3))).toEqual({
      kind: 'transfer',
      targetAccount: 'VISA - 7103 (A)',
    });
  });

  it('one statement batch: all six CC payments land on the right card', () => {
    // The batch that must never regress: three ישראכרט rows telling three Isracard cards on
    // one login apart (two by memo card id, one by its bare shape), plus the id-less
    // כרטיסי אשראי ל pair. Classified as ONE batch, exactly as the sync worker does it.
    // Since VISA - 7102 closed (2026-11) the pair is no longer split by size: both rows
    // go to Cal - 7104, the only card left paying under that description.
    const rows = [
      tx('ישראכרט-כ.ויזה', 'עבור: מזהה 900017106.', -1385, '2026-08-01'),
      tx('ישראכרט בע"מ', 'עבור: מזהה 900007109.', -1318.62, '2026-08-01'),
      tx('ישראכרט', null, -1547.19, '2026-08-01'),
      tx('כאל', null, -17206.44, '2026-08-01'),
      tx('כרטיסי אשראי ל', null, -2390.71, '2026-08-01'),
      tx('כרטיסי אשראי ל', null, -164.25, '2026-08-01'),
    ];
    expect(classifyProviderRows('hapoalim', rows, rules)).toEqual([
      { kind: 'transfer', targetAccount: 'Isracard - 7106 (A)' },
      { kind: 'transfer', targetAccount: 'Isracard - 7109 (A)' },
      { kind: 'transfer', targetAccount: 'Isracard - 7105 (A)' },
      { kind: 'transfer', targetAccount: 'VISA - 7103 (A)' },
      { kind: 'transfer', targetAccount: 'Cal - 7104 (A)' },
      { kind: 'transfer', targetAccount: 'Cal - 7104 (A)' },
    ]);
  });
});

describe('hapoalim seed — every כרטיסי אשראי charge → Cal - 7104 (VISA - 7102 closed)', () => {
  // Until 2026-11 these id-less charges came in same-date pairs (smaller → Cal - 7104, larger →
  // VISA - 7102) and the seed's ccSplitRule told them apart by size. The owner closed
  // VISA - 7102, so the seed now sends every one to Cal - 7104 with a plain card-transfer
  // rule. The ccSplitRule engine itself is unchanged and is tested on an inline config below.
  it('a lone 2026-11-02 row (₪31) → transfer to Cal - 7104 (A), no longer regular', () => {
    expect(one('hapoalim', tx('כרטיסי אשראי ל', null, -31, '2026-11-02'))).toEqual({
      kind: 'transfer',
      targetAccount: 'Cal - 7104 (A)',
    });
  });

  // (A same-date pair → both to Cal - 7104 is pinned by the 2026-08-01 batch above.)
  it('three on one date, the bare "כרטיסי אשראי" variant and a refund all → Cal - 7104 (A)', () => {
    const rows = [
      tx('כרטיסי אשראי ל', null, -100, '2026-04-02'),
      tx('כרטיסי אשראי ל', null, -200, '2026-04-02'),
      tx('כרטיסי אשראי ל', null, -300, '2026-04-02'),
      tx('כרטיסי אשראי', null, -45.5, '2026-09-02'),
      tx('כרטיסי אשראי ל', null, 31, '2026-11-05'),
    ];
    expect(classifyProviderRows('hapoalim', rows, rules)).toEqual(
      rows.map(() => ({ kind: 'transfer', targetAccount: 'Cal - 7104 (A)' }))
    );
  });

  it('is ANCHORED to the two observed shapes: any other description with the phrase stays regular', () => {
    // Every Hapoalim row on disk (35 of them) reads exactly "כרטיסי אשראי ל" or "כרטיסי אשראי".
    // The old by-size rule had a pair guard; the plain card rule does not, so an unknown variant
    // (Cal's full legal name, a refund label) must land in review instead of on Cal - 7104 — the
    // same reason the bare-ישראכרט fallback is anchored.
    expect(one('hapoalim', tx('כרטיסי אשראי לישראל', null, -500))).toEqual({ kind: 'regular' });
    expect(one('hapoalim', tx('החזר כרטיסי אשראי', null, 120))).toEqual({ kind: 'regular' });
  });
});

// The ccSplitRule ENGINE is still supported (schema + classifier); the seed stopped using it
// when VISA - 7102 closed. Its behaviour is pinned here on an inline config with the rule the
// seed carried until 2026-11.
const ccSplitRules: ProviderRules = {
  providers: {
    hapoalim: {
      ccSplitRule: {
        descriptionPattern: 'כרטיסי אשראי',
        smallerTargetAccount: 'Cal - 7104 (A)',
        largerTargetAccount: 'VISA - 7102 (A)',
      },
    },
  },
};

describe('ccSplitRule engine (inline config): smaller → smaller target, larger → larger target', () => {
  // The old classifier surfaced a lone row as kind:'cc-split' for the script to resolve;
  // the engine resolves the batch itself, and an unpaired row stays REGULAR.
  it('a lone matching row (no pair on its date) → regular, never guessed', () => {
    expect(
      classifyProviderRows('hapoalim', [tx('כרטיסי אשראי ל', '', -1695.2)], ccSplitRules)
    ).toEqual([{ kind: 'regular' }]);
  });

  it('assigns a single statement pair by amount, preserving input order', () => {
    const out = classifyProviderRows(
      'hapoalim',
      [tx('כרטיסי אשראי ל', null, -1695.2), tx('כרטיסי אשראי ל', null, -1107.85)],
      ccSplitRules
    );
    expect(out).toEqual([
      { kind: 'transfer', targetAccount: 'VISA - 7102 (A)' }, // larger
      { kind: 'transfer', targetAccount: 'Cal - 7104 (A)' }, // smaller
    ]);
  });

  it('resolves every pair across the real 3-month fetch independently per statement date', () => {
    const rows = [
      tx('כרטיסי אשראי ל', null, -1695.2, '2026-05-02'),
      tx('כרטיסי אשראי ל', null, -1107.85, '2026-05-02'),
      tx('כרטיסי אשראי ל', null, -341.07, '2026-04-02'),
      tx('כרטיסי אשראי ל', null, -874.66, '2026-04-02'),
      tx('כרטיסי אשראי ל', null, -2534.9, '2026-03-01'),
      tx('כרטיסי אשראי ל', null, -409.6, '2026-03-01'),
    ];
    const out = classifyProviderRows('hapoalim', rows, ccSplitRules);
    const target = (date: string, amount: number): string | undefined => {
      const d = out[rows.findIndex((r) => r.date === date && r.amount === amount)];
      return d?.kind === 'transfer' ? d.targetAccount : undefined;
    };
    // smaller of each pair → Cal - 7104
    expect(target('2026-05-02', -1107.85)).toBe('Cal - 7104 (A)');
    expect(target('2026-04-02', -341.07)).toBe('Cal - 7104 (A)');
    expect(target('2026-03-01', -409.6)).toBe('Cal - 7104 (A)');
    // larger of each pair → VISA - 7102
    expect(target('2026-05-02', -1695.2)).toBe('VISA - 7102 (A)');
    expect(target('2026-04-02', -874.66)).toBe('VISA - 7102 (A)');
    expect(target('2026-03-01', -2534.9)).toBe('VISA - 7102 (A)');
  });

  it('leaves a date that is NOT exactly two REGULAR — never guesses, never skips', () => {
    const rows = [
      tx('כרטיסי אשראי ל', null, -500, '2026-05-02'), // lone entry
      tx('כרטיסי אשראי ל', null, -100, '2026-04-02'),
      tx('כרטיסי אשראי ל', null, -200, '2026-04-02'),
      tx('כרטיסי אשראי ל', null, -300, '2026-04-02'), // three on one date
    ];
    const out = classifyProviderRows('hapoalim', rows, ccSplitRules);
    expect(out).toEqual([
      { kind: 'regular' },
      { kind: 'regular' },
      { kind: 'regular' },
      { kind: 'regular' },
    ]);
  });
});

describe('hapoalim seed — everything else is a normal reviewable row', () => {
  it.each([
    'משכורת',
    'מעסיק.קום בע"מ',
    'בטוח לאומי חד',
    'ביטוח רכב',
    'bit העברת כסף',
    'שיק',
    'המוסך',
  ])('"%s" → regular', (desc) => {
    expect(one('hapoalim', tx(desc, '', 100)).kind).toBe('regular');
  });
});

// --- oneZero via the fixture rules (port of the retired create-onezero-session's classifyTransfer) ---

describe('oneZero seed — checking-account transfer map', () => {
  it('Isracard Direct CC payment (outflow) → transfer to Isracard - 7108 (OZ)', () => {
    expect(one('oneZero', tx('ישראכרט-דיירקט', null, -1200))).toEqual({
      kind: 'transfer',
      targetAccount: 'Isracard - 7108 (OZ)',
    });
    expect(one('oneZero', tx('טקרייד-טרכארשי', null, -800))).toEqual({
      kind: 'transfer',
      targetAccount: 'Isracard - 7108 (OZ)',
    });
  });

  it('an Isracard Direct INFLOW is a refund (income), not a transfer → regular', () => {
    expect(one('oneZero', tx('ישראכרט-דיירקט', null, 350))).toEqual({ kind: 'regular' });
  });

  it('Isracard Ltd CC payment (outflow) → transfer to Isracard - 7107 (OZ); inflow → regular', () => {
    expect(one('oneZero', tx('ישראכרט בע"מ', null, -2400))).toEqual({
      kind: 'transfer',
      targetAccount: 'Isracard - 7107 (OZ)',
    });
    expect(one('oneZero', tx('ישראכרט בע"מ', null, 120))).toEqual({ kind: 'regular' });
  });

  it('מ"עב טרכארשי above 500 → Isracard - 7107 (OZ) CC payment', () => {
    expect(one('oneZero', tx('חיוב מ-מ"עב טרכארשי', null, -900))).toEqual({
      kind: 'transfer',
      targetAccount: 'Isracard - 7107 (OZ)',
    });
  });

  it('מ"עב טרכארשי at or below 500 → Cash (Wallet) withdrawal (boundary stays cash)', () => {
    expect(one('oneZero', tx('חיוב מ-מ"עב טרכארשי', null, -300))).toEqual({
      kind: 'transfer',
      targetAccount: 'Cash (Wallet)',
    });
    // old code: Math.abs(amount) > 500 → the card; exactly 500 is NOT greater → cash
    expect(one('oneZero', tx('חיוב מ-מ"עב טרכארשי', null, -500))).toEqual({
      kind: 'transfer',
      targetAccount: 'Cash (Wallet)',
    });
  });

  it('Poalim transfers match all three patterns, in BOTH directions', () => {
    const poalim = { kind: 'transfer', targetAccount: 'Checking - Poalim' };
    expect(one('oneZero', tx('העברה מהפועלים', null, 5000))).toEqual(poalim);
    expect(one('oneZero', tx('העברה מהפועלים', null, -5000))).toEqual(poalim);
    expect(one('oneZero', tx('העברה מ SAMPLE', null, 2500))).toEqual(poalim);
    expect(one('oneZero', tx('SAMPLE ALEX AND', null, -2500))).toEqual(poalim);
  });
});

describe('oneZero seed — ONE PLUS fee skip (nets to zero monthly)', () => {
  const reason = 'ONE PLUS subscription fee (nets to zero monthly)';

  it('the monthly subscription fee row → skip', () => {
    expect(one('oneZero', tx('דמי מנוי - ONE PLUS - הטבת Founder', null, -40))).toEqual({
      kind: 'skip',
      reason,
    });
  });

  it('the offsetting rebate rows (all observed variants) → skip', () => {
    expect(one('oneZero', tx('זיכוי דמי מנוי', null, 40))).toEqual({ kind: 'skip', reason });
    expect(one('oneZero', tx('זיכוי דמי מנוי S', null, 40))).toEqual({ kind: 'skip', reason });
    expect(one('oneZero', tx('עמידה בתנאי ONE+', null, 40))).toEqual({ kind: 'skip', reason });
  });
});

// --- zero-amount / Employer-budget skips ---

describe('isracard / amex / visaCal seed — skip rules', () => {
  it('isracard zero-amount card fee → skip; a real charge → regular', () => {
    expect(one('isracard', tx('דמי כרטיס', null, 0))).toEqual({
      kind: 'skip',
      reason: 'Card fee - zero amount',
    });
    expect(one('isracard', tx('שופרסל', null, -250)).kind).toBe('regular');
  });

  it('amex zero-amount card fee → skip', () => {
    expect(one('amex', tx('דמי כרטיס', null, 0))).toEqual({
      kind: 'skip',
      reason: 'Card fee - zero amount',
    });
  });

  it('visaCal fully-Employer-covered row (zero amount + Employer memo) → skip', () => {
    expect(one('visaCal', tx('וולט', '94 ₪ חויבו מתקציב Employer', 0))).toEqual({
      kind: 'skip',
      reason: 'Fully covered by Employer budget - zero charged amount',
    });
  });

  it('visaCal PARTIALLY-covered row (non-zero + Employer memo) → regular (import the personal part)', () => {
    expect(one('visaCal', tx('וולט', '17.45 ₪ חויבו מתקציב Employer', -17.45)).kind).toBe(
      'regular'
    );
  });

  it('visaCal zero-amount WITHOUT the Employer memo → regular (no blanket zero skip for visaCal)', () => {
    expect(one('visaCal', tx('וולט', null, 0)).kind).toBe('regular');
  });
});

// --- engine semantics beyond the seeds ---

describe('classifyProviderRows — precedence and fall-through', () => {
  const custom = (providers: ProviderRules['providers']): ProviderRules => ({ providers });

  it('an unknown / unconfigured provider classifies everything regular', () => {
    const out = classifyProviderRows('max', [tx('anything', 'עבור: משהו', -50)], rules);
    expect(out).toEqual([{ kind: 'regular' }]);
  });

  it('skip beats a transfer rule matching the same row', () => {
    const r = custom({
      p: {
        skipRules: [{ descriptionPattern: 'FEE', reason: 'internal fee' }],
        transferRules: [{ descriptionPattern: 'FEE', targetAccount: 'Somewhere' }],
      },
    });
    expect(classifyProviderRows('p', [tx('FEE monthly', null, -10)], r)).toEqual([
      { kind: 'skip', reason: 'internal fee' },
    ]);
  });

  it('a card-transfer rule beats a generic transfer rule', () => {
    const r = custom({
      p: {
        cardTransferRules: [{ descriptionPattern: 'PAY', targetAccount: 'Card' }],
        transferRules: [{ descriptionPattern: 'PAY', targetAccount: 'Other' }],
      },
    });
    expect(classifyProviderRows('p', [tx('PAY', null, -10)], r)).toEqual([
      { kind: 'transfer', targetAccount: 'Card' },
    ]);
  });

  it('a transfer rule beats memo-payee extraction on the same description', () => {
    const r = custom({
      p: {
        transferRules: [{ descriptionPattern: 'העברה', targetAccount: 'Elsewhere' }],
        memoPayeeRules: { descriptionPatterns: ['העברה'] },
      },
    });
    expect(classifyProviderRows('p', [tx('העברה', 'לטובת: מישהו.', -10)], r)).toEqual([
      { kind: 'transfer', targetAccount: 'Elsewhere' },
    ]);
  });

  it('memo-payee beats category; with no extractable payee it falls THROUGH to category', () => {
    const r = custom({
      p: {
        memoPayeeRules: { descriptionPatterns: ['העברה'] },
        categoryRules: [{ descriptionPattern: 'העברה', categoryName: 'Misc' }],
      },
    });
    expect(classifyProviderRows('p', [tx('העברה', 'לטובת: מישהו.', -10)], r)).toEqual([
      { kind: 'payee', payee: 'מישהו' },
    ]);
    expect(classifyProviderRows('p', [tx('העברה', 'no tags here', -10)], r)).toEqual([
      { kind: 'category', categoryName: 'Misc' },
    ]);
  });

  it('category applies only when nothing else matched', () => {
    const r = custom({
      p: {
        transferRules: [{ descriptionPattern: 'BOTH', targetAccount: 'Elsewhere' }],
        categoryRules: [{ descriptionPattern: 'BOTH|CAT', categoryName: 'Misc' }],
      },
    });
    // matches transfer AND category → transfer wins
    expect(classifyProviderRows('p', [tx('BOTH', null, -10)], r)).toEqual([
      { kind: 'transfer', targetAccount: 'Elsewhere' },
    ]);
    // matches ONLY the category rule → category
    expect(classifyProviderRows('p', [tx('CAT', null, -10)], r)).toEqual([
      { kind: 'category', categoryName: 'Misc' },
    ]);
    // matches nothing → regular
    expect(classifyProviderRows('p', [tx('neither', null, -10)], r)).toEqual([{ kind: 'regular' }]);
  });

  it('memoLast4 specificity: an UNRECOGNIZED card id matches no ישראכרט rule → regular', () => {
    // The seed lists {ישראכרט + memoLast4 7109 → Isracard - 7109 (A)} and {… 7106 → Isracard -
    // 7106 (A)}, then an ANCHORED general rule (^ישראכרט$) that only covers 7105's bare,
    // memo-less variant. So an id-carrying row whose last4 is neither 7109 nor 7106 lands in
    // review rather than being silently attributed to 7105 — the safe direction for a card
    // the config doesn't know about yet.
    expect(one('hapoalim', tx('ישראכרט בע"מ', 'עבור: מזהה 9990001111.', -500))).toEqual({
      kind: 'regular',
      memo: 'מזהה 9990001111',
    });
  });

  it("direction 'inflow' restricts a transfer rule to strictly positive amounts", () => {
    const r = custom({
      p: {
        transferRules: [
          { descriptionPattern: 'SALARY', direction: 'inflow', targetAccount: 'Payroll' },
        ],
      },
    });
    expect(classifyProviderRows('p', [tx('SALARY', null, 12000)], r)).toEqual([
      { kind: 'transfer', targetAccount: 'Payroll' },
    ]);
    expect(classifyProviderRows('p', [tx('SALARY', null, -12000)], r)).toEqual([
      { kind: 'regular' },
    ]);
    // zero is neither an inflow nor an outflow
    expect(classifyProviderRows('p', [tx('SALARY', null, 0)], r)).toEqual([{ kind: 'regular' }]);
  });

  it('maxAmount is a STRICT upper bound on abs(amount)', () => {
    const r = custom({
      p: {
        transferRules: [{ descriptionPattern: 'ATM', maxAmount: 100, targetAccount: 'Petty Cash' }],
      },
    });
    expect(classifyProviderRows('p', [tx('ATM', null, -99.9)], r)).toEqual([
      { kind: 'transfer', targetAccount: 'Petty Cash' },
    ]);
    // exactly the bound is NOT strictly less → no match
    expect(classifyProviderRows('p', [tx('ATM', null, -100)], r)).toEqual([{ kind: 'regular' }]);
    expect(classifyProviderRows('p', [tx('ATM', null, -250)], r)).toEqual([{ kind: 'regular' }]);
  });

  it('the fixture rule set compiles cleanly (every pattern is a valid regex)', () => {
    expect(() => validateProviderRules(rules)).not.toThrow();
  });
});

// --- store I/O: merge-load semantics (mirrors the payee-aliases pattern) ---

describe('provider-rules store I/O', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ynab-provider-rules-test-'));
  });
  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const writeRaw = (file: string, content: string): Promise<void> =>
    writeFile(path.join(tmpDir, file), content, 'utf-8');

  const store = (providers: ProviderRules['providers']): string => JSON.stringify({ providers });

  it('loadProviderRules returns {providers:{}} when neither file exists', async () => {
    expect(await loadProviderRules(tmpDir)).toEqual({ providers: {} });
  });

  it('never reads the example template: with no live file the rules are empty', async () => {
    await writeRaw(
      'provider-rules.example.json',
      store({ hapoalim: { categoryRules: [{ descriptionPattern: 'x', categoryName: 'C' }] } })
    );
    expect(await loadProviderRules(tmpDir)).toEqual({ providers: {} });
  });

  it('the live file is the whole truth: an example beside it adds no provider', async () => {
    await writeRaw(
      'provider-rules.example.json',
      store({
        hapoalim: { transferRules: [{ descriptionPattern: 'a', targetAccount: 'A' }] },
        oneZero: { skipRules: [{ descriptionPattern: 'b', reason: 'template skip' }] },
      })
    );
    await writeRaw(
      'provider-rules.json',
      JSON.stringify({
        $schema: './provider-rules.schema.json',
        providers: { hapoalim: { skipRules: [{ descriptionPattern: 'c', reason: 'live skip' }] } },
      })
    );
    expect(await loadProviderRules(tmpDir)).toEqual({
      providers: { hapoalim: { skipRules: [{ descriptionPattern: 'c', reason: 'live skip' }] } },
    });
  });

  it('an invalid regex fails LOUDLY at load, naming provider + rule group', async () => {
    await writeRaw(
      'provider-rules.json',
      store({
        oneZero: { transferRules: [{ descriptionPattern: '(unclosed', targetAccount: 'X' }] },
      })
    );
    const error = await loadProviderRules(tmpDir).catch((e: unknown) => e);
    expect((error as Error).message).toBe(
      'config/provider-rules.json has an invalid regex (Unterminated group) in provider ' +
        `"oneZero" transferRules[0]. ${CONFIG_GUIDANCE['provider-rules'].fix}`
    );
    // The pattern itself never appears: a pattern can hold a value (DECISIONS #122).
    expect((error as Error).message).not.toContain('unclosed');
    expect(isConfigFileError(error)).toBe(true);
  });

  it('a skip rule with no condition at all fails loudly at load', async () => {
    await writeRaw('provider-rules.json', store({ p: { skipRules: [{ reason: 'why' }] } }));
    // The schema's anyOf says it first, by path.
    await expect(loadProviderRules(tmpDir)).rejects.toThrow(
      'config/provider-rules.json does not match config/provider-rules.schema.json at ' +
        '/providers/p/skipRules/0: must have one of: descriptionPattern, memoPattern, zeroAmountOnly.'
    );
  });

  it('an EMPTY skip pattern fails loudly at load — it would skip EVERY row', async () => {
    await writeRaw(
      'provider-rules.json',
      store({ p: { skipRules: [{ descriptionPattern: '', reason: 'oops' }] } })
    );
    await expect(loadProviderRules(tmpDir)).rejects.toThrow(
      'does not match config/provider-rules.schema.json at ' +
        '/providers/p/skipRules/0/descriptionPattern: must NOT have fewer than 1 characters.'
    );
  });

  it('a WHITESPACE-ONLY transfer pattern fails loudly — it would transfer every row', async () => {
    await writeRaw(
      'provider-rules.json',
      store({ p: { transferRules: [{ descriptionPattern: '   ', targetAccount: 'X' }] } })
    );
    await expect(loadProviderRules(tmpDir)).rejects.toThrow(
      /empty pattern.*provider "p" transferRules\[0\]/
    );
  });

  it('a misspelled rule-group key fails loudly at load (no silent disable)', async () => {
    // "transferRule" (missing s) would otherwise be ignored and every row stay regular
    await writeRaw(
      'provider-rules.json',
      JSON.stringify({
        providers: { p: { transferRule: [{ descriptionPattern: 'x', targetAccount: 'X' }] } },
      })
    );
    await expect(loadProviderRules(tmpDir)).rejects.toThrow(
      /provider "p" has unknown rule group "transferRule"/
    );
  });

  it('providers as an ARRAY is rejected as a shape error (not silently all-regular)', async () => {
    await writeRaw('provider-rules.json', JSON.stringify({ providers: [] }));
    await expect(loadProviderRules(tmpDir)).rejects.toThrow(
      'does not match config/provider-rules.schema.json at /providers: must be object.'
    );
  });

  it('a null rule-set value is rejected with a NAMED error, not a raw TypeError', async () => {
    await writeRaw('provider-rules.json', JSON.stringify({ providers: { p: null } }));
    await expect(loadProviderRules(tmpDir)).rejects.toThrow(
      'does not match config/provider-rules.schema.json at /providers/p: must be object.'
    );
  });

  it('a live file that EXISTS but cannot be read throws, naming the file — never silently empty', async () => {
    // A directory where the file should be: readFile fails with EISDIR, not ENOENT.
    await mkdir(path.join(tmpDir, 'provider-rules.json'));
    await expect(loadProviderRules(tmpDir)).rejects.toThrow(
      'config/provider-rules.json could not be read (EISDIR).'
    );
  });

  it('an unreadable example file is never touched', async () => {
    await mkdir(path.join(tmpDir, 'provider-rules.example.json'));
    expect(await loadProviderRules(tmpDir)).toEqual({ providers: {} });
  });

  it('a PRESENT but unparseable file throws (unlike a missing one)', async () => {
    await writeRaw('provider-rules.json', 'not json {');
    // Where it fails, never the text around it.
    await expect(loadProviderRules(tmpDir)).rejects.toThrow(
      'config/provider-rules.json is not valid JSON at line 1, column 2: unexpected character.'
    );
  });

  it('a parseable file with the wrong shape throws', async () => {
    await writeRaw('provider-rules.json', JSON.stringify({ rules: [] }));
    await expect(loadProviderRules(tmpDir)).rejects.toThrow(
      "does not match config/provider-rules.schema.json at (top level): must have required property 'providers'."
    );
  });
});

// --- resolveDirectives (names → ids for the wiring; PR2) ---

describe('resolveDirectives', () => {
  const account = (id: string, name: string, transfer_payee_id: string): TargetAccount => ({
    id,
    name,
    transfer_payee_id,
    deleted: false,
    closed: false,
  });
  const targets = indexAccounts([
    account('acct-max', 'Max - 7101', 'tp-max'),
    account('acct-visa', 'VISA - 7102', 'tp-visa'),
  ]);

  it('resolves a transfer directive’s target-account name to its ids (name kept for display)', () => {
    const resolved = resolveDirectives(
      [{ kind: 'transfer', targetAccount: 'Max - 7101' }],
      targets
    );
    expect(resolved).toEqual([
      {
        kind: 'transfer',
        transferPayeeId: 'tp-max',
        transferAccountId: 'acct-max',
        transferAccountName: 'Max - 7101',
      },
    ]);
  });

  it('an unresolvable target degrades to a REGULAR directive and reports the name (never guesses)', () => {
    const reported: string[] = [];
    const resolved = resolveDirectives(
      [
        { kind: 'transfer', targetAccount: 'Closed Account' },
        { kind: 'transfer', targetAccount: 'VISA - 7102' },
      ],
      targets,
      (name) => reported.push(name)
    );
    expect(resolved[0]).toEqual({ kind: 'regular' });
    expect(resolved[1]).toMatchObject({ kind: 'transfer', transferPayeeId: 'tp-visa' });
    expect(reported).toEqual(['Closed Account']);
  });

  it('an unresolvable target without an onUnresolved callback still degrades safely', () => {
    expect(resolveDirectives([{ kind: 'transfer', targetAccount: 'Nope' }], targets)).toEqual([
      { kind: 'regular' },
    ]);
  });

  it('non-transfer directives pass through unchanged, index alignment preserved', () => {
    const directives: RowDirective[] = [
      { kind: 'skip', reason: 'zero amount' },
      { kind: 'payee', payee: 'עידו כרמי', memo: 'אימונים' },
      { kind: 'category', categoryName: 'Loan Payments' },
      { kind: 'regular', memo: 'purpose' },
      { kind: 'regular' },
    ];
    expect(resolveDirectives(directives, targets)).toEqual(directives);
  });

  it('handles an empty directive list and an empty target map', () => {
    expect(resolveDirectives([], targets)).toEqual([]);
    const reported: string[] = [];
    expect(
      resolveDirectives(
        [{ kind: 'transfer', targetAccount: 'Max - 7101' }],
        indexAccounts([]),
        (n) => reported.push(n)
      )
    ).toEqual([{ kind: 'regular' }]);
    expect(reported).toEqual(['Max - 7101']);
  });

  it("resolves a target that differs only in whitespace and shows the budget's spelling", () => {
    const budget = indexAccounts([account('acct-1', 'Isracard - 7105 (A)', 'tp-1')]);
    const resolved = resolveDirectives(
      [{ kind: 'transfer', targetAccount: 'Isracard - 7105  (A) ' }],
      budget
    );
    expect(resolved).toEqual([
      {
        kind: 'transfer',
        transferPayeeId: 'tp-1',
        transferAccountId: 'acct-1',
        transferAccountName: 'Isracard - 7105 (A)',
      },
    ]);
  });

  it('a changed suffix still degrades to regular and is reported', () => {
    const budget = indexAccounts([account('acct-1', 'Isracard - 7105 (A)', 'tp-1')]);
    const reported: string[] = [];
    const resolved = resolveDirectives(
      [{ kind: 'transfer', targetAccount: 'Isracard - 7105 (S)' }],
      budget,
      (n) => reported.push(n)
    );
    expect(resolved).toEqual([{ kind: 'regular' }]);
    expect(reported).toEqual(['Isracard - 7105 (S)']);
  });

  it('an AMBIGUOUS target never resolves', () => {
    const budget = indexAccounts([
      account('a', 'Isracard - 7105 (A)', 'tp-a'),
      account('b', 'Isracard - 7105  (A)', 'tp-b'),
    ]);
    const reported: string[] = [];
    expect(
      resolveDirectives([{ kind: 'transfer', targetAccount: 'Isracard - 7105 (A)' }], budget, (n) =>
        reported.push(n)
      )
    ).toEqual([{ kind: 'regular' }]);
    expect(reported).toEqual(['Isracard - 7105 (A)']);
  });
});

describe('collectTransferTargetRefs', () => {
  it('collects every target name from all four transfer-carrying rule shapes', () => {
    const r: ProviderRules = {
      providers: {
        hapoalim: {
          transferRules: [
            { descriptionPattern: 'מקס איט', targetAccount: 'Max - 7101 (A)' },
            { descriptionPattern: 'משיכת מזומן', targetAccount: 'Cash (Wallet)' },
          ],
          memoPayeeRules: {
            descriptionPatterns: ['העברה מהבנק'],
            selfTransferPatterns: [
              { payeePattern: '^אלכס ישראלי$', targetAccount: 'Checking - One Zero' },
            ],
          },
          cardTransferRules: [
            { descriptionPattern: 'ישראכרט', targetAccount: 'Isracard - 7105 (A)' },
          ],
          ccSplitRule: {
            descriptionPattern: 'כרטיסי אשראי',
            smallerTargetAccount: 'Cal - 7104 (A)',
            largerTargetAccount: 'VISA - 7102 (A)',
          },
          categoryRules: [{ descriptionPattern: 'הלוואה', categoryName: 'Loan Payments' }],
          skipRules: [{ zeroAmountOnly: true, reason: 'fee' }],
        },
        oneZero: {
          transferRules: [{ descriptionPattern: 'הפועלים', targetAccount: 'Checking - Poalim' }],
        },
      },
    };
    expect(collectTransferTargetRefs(r)).toEqual([
      { provider: 'hapoalim', group: 'transferRules', targetAccount: 'Max - 7101 (A)' },
      { provider: 'hapoalim', group: 'transferRules', targetAccount: 'Cash (Wallet)' },
      {
        provider: 'hapoalim',
        group: 'cardTransferRules',
        targetAccount: 'Isracard - 7105 (A)',
      },
      {
        provider: 'hapoalim',
        group: 'memoPayeeRules.selfTransferPatterns',
        targetAccount: 'Checking - One Zero',
      },
      {
        provider: 'hapoalim',
        group: 'ccSplitRule.smallerTargetAccount',
        targetAccount: 'Cal - 7104 (A)',
      },
      {
        provider: 'hapoalim',
        group: 'ccSplitRule.largerTargetAccount',
        targetAccount: 'VISA - 7102 (A)',
      },
      { provider: 'oneZero', group: 'transferRules', targetAccount: 'Checking - Poalim' },
    ]);
  });

  it('returns nothing for providers with no transfer-carrying rules (or an empty config)', () => {
    expect(collectTransferTargetRefs({ providers: {} })).toEqual([]);
    expect(
      collectTransferTargetRefs({
        providers: { isracard: { skipRules: [{ zeroAmountOnly: true, reason: 'fee' }] } },
      })
    ).toEqual([]);
  });

  it('every seed-config target resolves against the open YNAB account names it references', () => {
    // The validation the sync worker runs at boot: a stale name here (a budget-side rename
    // like "Max - 7101" → "Max - 7101 (A)") silently disabled card-payment rules for months.
    // This pins the fixture's target spellings, byte-exact, to the account names of the
    // budget it describes. The owner's real names live only in the gitignored live file,
    // which the worker validates the same way at the start of every sync. Only the names the
    // rules actually reference are listed; other accounts add no assertion power.
    const openAccountNames = new Set([
      'Checking - Poalim',
      'Checking - One Zero',
      'VISA - 7103 (A)',
      'Cal - 7104 (A)',
      'Isracard - 7108 (OZ)',
      'Isracard - 7107 (OZ)',
      'Isracard - 7105 (A)',
      'Isracard - 7106 (A)',
      'Isracard - 7109 (A)',
      'Investment - Broker',
      'Cash (Wallet)',
      'Pension - Alex',
    ]);
    const unresolved = collectTransferTargetRefs(rules).filter(
      (ref) => !openAccountNames.has(ref.targetAccount)
    );
    expect(unresolved).toEqual([]);
  });

  it('drift net: covers every *argetAccount key ANYWHERE in the fixture rules (deep walk)', () => {
    // The collector hand-mirrors the transfer-carrying rule shapes. If a future rule group
    // gains a target-account field and the collector is not taught about it, that group
    // escapes the sync worker's fail-loud boot validation and silently degrades per-row —
    // the exact failure mode the validation exists to prevent. This generic walk finds any
    // key that names a target account, wherever it lives, and demands the collector saw it.
    const found: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
          if (/targetAccount$/i.test(key) && typeof value === 'string') found.push(value);
          walk(value);
        }
      }
    };
    walk(rules.providers);

    expect(found.length).toBeGreaterThan(0); // the walk itself must be finding things
    const collected = new Set(collectTransferTargetRefs(rules).map((r) => r.targetAccount));
    expect(found.filter((name) => !collected.has(name))).toEqual([]);
  });
});
