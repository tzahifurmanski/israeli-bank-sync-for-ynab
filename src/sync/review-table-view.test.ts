import {
  formatReviewDate,
  sourceChip,
  categoryChip,
  confidenceMeterClass,
  pendingCorrection,
  pendingMemoHint,
  importOutcomeNote,
  rowIsReadOnly,
  readOnlyRowLabel,
  HELD_UNCONFIRMED_NOTE,
  UNCONFIRMED_NOTE,
  DUPLICATE_IMPORT_ID_NOTE,
} from './review-table-view.js';

describe('formatReviewDate', () => {
  it('shortens a full ISO date to MM-DD', () => {
    expect(formatReviewDate('2026-05-31')).toBe('05-31');
    expect(formatReviewDate('2026-01-09')).toBe('01-09');
  });

  it('handles an ISO datetime by taking the MM-DD of the date part', () => {
    expect(formatReviewDate('2026-05-31T12:00:00Z')).toBe('05-31');
  });

  it('returns the input unchanged when it is not a YYYY-MM-DD date (guard)', () => {
    expect(formatReviewDate('')).toBe('');
    expect(formatReviewDate('2026-05')).toBe('2026-05');
  });
});

describe('sourceChip', () => {
  it('maps payee_history to a neutral History chip with a history icon', () => {
    expect(sourceChip('payee_history')).toEqual({
      label: 'History',
      variant: 'history',
      icon: 'history',
    });
  });

  it('maps every AI-derived source to an AI chip with a sparkle icon', () => {
    for (const s of ['business_name', 'provider_category', 'web_search', 'fuzzy_match']) {
      expect(sourceChip(s)).toEqual({ label: 'AI', variant: 'ai', icon: 'sparkle' });
    }
  });

  it('maps manual to a neutral Manual chip with no icon', () => {
    expect(sourceChip('manual')).toEqual({ label: 'Manual', variant: 'manual', icon: null });
  });

  it('maps rule (provider-rules pre-assignment) to a neutral Rule chip with no icon', () => {
    expect(sourceChip('rule')).toEqual({ label: 'Rule', variant: 'manual', icon: null });
  });

  it('maps session_learned (category propagation) to a neutral "Same payee" chip', () => {
    expect(sourceChip('session_learned')).toEqual({
      label: 'Same payee',
      variant: 'manual',
      icon: null,
    });
  });

  it('maps agent (a review MCP proposal, DECISIONS #131) to a neutral "Agent" chip', () => {
    expect(sourceChip('agent')).toEqual({ label: 'Agent', variant: 'manual', icon: null });
  });

  it('maps missing/unknown source to a rose "Needs category" chip', () => {
    expect(sourceChip(undefined)).toEqual({
      label: 'Needs category',
      variant: 'none',
      icon: null,
    });
    expect(sourceChip(null)).toEqual({ label: 'Needs category', variant: 'none', icon: null });
    expect(sourceChip('something_else')).toEqual({
      label: 'Needs category',
      variant: 'none',
      icon: null,
    });
  });
});

describe('categoryChip', () => {
  const suggestion = {
    categoryId: 'cat-groceries',
    source: 'payee_history',
    reason: 'Used 12 times for this payee',
  };

  it('shows "Needs category" (no source) while the row has no category — even with a suggestion', () => {
    expect(categoryChip(null, null)).toEqual({ source: undefined, reason: undefined });
    // A suggestion that was not applied (e.g. cleared as unassignable) is not a categorization.
    expect(categoryChip(null, suggestion)).toEqual({ source: undefined, reason: undefined });
  });

  it('keeps the suggestion chip + reason when the row carries the suggested category', () => {
    expect(categoryChip('cat-groceries', suggestion)).toEqual({
      source: 'payee_history',
      reason: 'Used 12 times for this payee',
    });
  });

  it('shows Manual (no tooltip) for a category picked with no suggestion — the reported bug', () => {
    // The Employer row: user picked "Inflow: Ready to Assign", categorySuggestion null — the chip
    // used to stay "Needs category" forever because it read only the suggestion's source.
    expect(categoryChip('cat-rta', null)).toEqual({ source: 'manual', reason: undefined });
    expect(categoryChip('cat-rta', undefined)).toEqual({ source: 'manual', reason: undefined });
  });

  it('shows Manual when the user overrode the suggestion — the stale "History" chip mirror bug', () => {
    expect(categoryChip('cat-cc-payments', suggestion)).toEqual({
      source: 'manual',
      reason: undefined,
    });
  });

  it("shows Agent with the agent's reason while the row keeps the agent's category, Manual once a person changes it", () => {
    const agent = { categoryId: 'cat-groceries', source: 'agent', reason: 'Weekly supermarket' };
    expect(categoryChip('cat-groceries', agent)).toEqual({
      source: 'agent',
      reason: 'Weekly supermarket',
    });
    expect(categoryChip('cat-dining', agent)).toEqual({ source: 'manual', reason: undefined });
  });
});

describe('confidenceMeterClass', () => {
  it('maps each confidence level to its cf-* wrapper class', () => {
    expect(confidenceMeterClass('high')).toBe('cf-high');
    expect(confidenceMeterClass('medium')).toBe('cf-medium');
    expect(confidenceMeterClass('low')).toBe('cf-low');
  });

  it('maps null/undefined/unknown confidence to cf-none', () => {
    expect(confidenceMeterClass(null)).toBe('cf-none');
    expect(confidenceMeterClass(undefined)).toBe('cf-none');
  });
});

describe('pendingCorrection — what a pending update will change on the YNAB row', () => {
  const base = {
    bankDate: '2026-08-02',
    bankAmountMilli: -2800000,
    ynabDate: '2026-08-01',
    ynabAmountMilli: -2795000,
    writesBankTruth: true,
  };

  it('reports the YNAB date and amount the update replaces', () => {
    expect(pendingCorrection(base)).toEqual({ dateWas: '2026-08-01', amountDiffers: true });
  });

  it('reports nothing that already agrees', () => {
    expect(
      pendingCorrection({ ...base, ynabDate: '2026-08-02', ynabAmountMilli: -2800000 })
    ).toEqual({ amountDiffers: false });
  });

  it('reports nothing when the update does not write bank truth (split, locked, cleared…)', () => {
    expect(pendingCorrection({ ...base, writesBankTruth: false })).toEqual({
      amountDiffers: false,
    });
  });
});

describe('pendingMemoHint — the other memo, offered one click away', () => {
  it('offers the bank memo when the row carries the YNAB one', () => {
    expect(pendingMemoHint({ memo: 'my note', bankMemo: 'bank', ynabMemo: 'my note' })).toEqual({
      label: 'bank',
      value: 'bank',
    });
  });

  it('offers the YNAB memo back once the user switched to the bank memo', () => {
    expect(pendingMemoHint({ memo: 'bank', bankMemo: 'bank', ynabMemo: 'my note' })).toEqual({
      label: 'YNAB',
      value: 'my note',
    });
  });

  it('offers nothing when both sides agree with the row, or are blank', () => {
    expect(pendingMemoHint({ memo: 'same', bankMemo: 'same', ynabMemo: 'same' })).toBeNull();
    expect(pendingMemoHint({ memo: null, bankMemo: null, ynabMemo: '  ' })).toBeNull();
  });

  it('offers the YNAB memo back first once the user typed something new', () => {
    expect(pendingMemoHint({ memo: 'typed', bankMemo: 'bank', ynabMemo: 'my note' })?.label).toBe(
      'YNAB'
    );
  });

  it('offers the bank memo when YNAB has none', () => {
    expect(pendingMemoHint({ memo: 'typed', bankMemo: 'bank', ynabMemo: null })?.label).toBe(
      'bank'
    );
  });
});

describe('importOutcomeNote — why the import left a new row where it is', () => {
  it('explains a row held back after an import YNAB never answered (no import id)', () => {
    expect(
      importOutcomeNote({
        reviewStatus: 'approved',
        createOutcomeUnknown: true,
        hasImportId: false,
      })
    ).toBe(HELD_UNCONFIRMED_NOTE);
    expect(HELD_UNCONFIRMED_NOTE).toContain('Sync this account again');
  });

  it('tells an unconfirmed row WITH an import id that it cannot be edited and to import again', () => {
    expect(
      importOutcomeNote({ reviewStatus: 'approved', createOutcomeUnknown: true, hasImportId: true })
    ).toBe(UNCONFIRMED_NOTE);
    expect(UNCONFIRMED_NOTE).toContain('cannot be edited');
    expect(UNCONFIRMED_NOTE).toContain('Import again');
    expect(HELD_UNCONFIRMED_NOTE).toContain('cannot be edited');
  });

  it('says nothing once the row is imported, or for an ordinary row', () => {
    expect(
      importOutcomeNote({
        reviewStatus: 'imported',
        createOutcomeUnknown: true,
        hasImportId: false,
      })
    ).toBeNull();
    expect(importOutcomeNote({ reviewStatus: 'approved', hasImportId: false })).toBeNull();
    expect(importOutcomeNote({ reviewStatus: 'pending', hasImportId: true })).toBeNull();
  });

  it('explains a row skipped because YNAB already has its import id', () => {
    expect(
      importOutcomeNote({ reviewStatus: 'skipped', duplicateImportId: true, hasImportId: true })
    ).toBe(DUPLICATE_IMPORT_ID_NOTE);
    // It says what to do next, not only why.
    expect(DUPLICATE_IMPORT_ID_NOTE).toMatch(
      /^YNAB already has this import id; the original may have been deleted in YNAB\. /
    );
    expect(DUPLICATE_IMPORT_ID_NOTE).toContain('enter it in YNAB by hand');
    expect(DUPLICATE_IMPORT_ID_NOTE).toContain('refused again');
    expect(DUPLICATE_IMPORT_ID_NOTE).toContain('the next sync then matches it');
  });

  it('gives a user Ignore no explanation', () => {
    expect(importOutcomeNote({ reviewStatus: 'skipped', hasImportId: true })).toBeNull();
  });
});

describe('rowIsReadOnly / readOnlyRowLabel', () => {
  it('freezes every row of a finished review, and an imported row in any review', () => {
    for (const status of ['pending', 'approved', 'skipped', 'imported']) {
      expect(rowIsReadOnly(status, true)).toBe(true);
    }
    expect(rowIsReadOnly('imported', false)).toBe(true);
    for (const status of ['pending', 'approved', 'skipped']) {
      expect(rowIsReadOnly(status, false)).toBe(false);
    }
  });

  it('says what became of a read-only row in place of its buttons', () => {
    expect(readOnlyRowLabel('imported')).toBe('Imported');
    expect(readOnlyRowLabel('skipped')).toBe('Ignored');
    expect(readOnlyRowLabel('approved')).toBe('Not imported');
    expect(readOnlyRowLabel('pending')).toBe('Not triaged');
  });
});
