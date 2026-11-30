import { describe, it, expect } from '@jest/globals';
import {
  fromFailedCloses,
  fromStoreNotices,
  reviewNoticeKey,
  reviewNoticeParts,
  reviewNoticeText,
  reviewNoticesTitle,
  type ReviewNotice,
} from './review-notices.js';
import { LOG_FILE_RELATIVE_PATH } from './log-path.js';

const store = (notice: Extract<ReviewNotice, { kind: 'store' }>['notice']): ReviewNotice => ({
  kind: 'store',
  notice,
});

const LEDGER_FAILED = store({ store: 'ledger', kind: 'capture-failed' });
const ALIASES_FAILED = store({ store: 'aliases', kind: 'capture-failed' });
const SET_ASIDE = store({
  store: 'ledger',
  kind: 'set-aside',
  keptPath: 'data/backups/sync-decisions.set-aside-2026-06-01T09-00-00-000Z.json',
});
const BEFORE_DROP = store({
  store: 'aliases',
  kind: 'before-drop',
  keptPath: 'config/backups/payee-aliases.before-drop-2026-06-01T09-00-00-000Z.json',
});

describe('reviewNoticeText', () => {
  it('a failed ledger capture: what was not recorded, that the file is safe, and where to look', () => {
    expect(reviewNoticeText(LEDGER_FAILED)).toBe(
      `The decisions ledger (data/sync-decisions.json) could not be updated, so this review's ignored rows and reconciled pending updates were not recorded, and the next sync may offer them again. The file was not overwritten. The log (${LOG_FILE_RELATIVE_PATH}) says why.`
    );
  });

  it('a failed alias capture names the alias file and the renames it did not learn', () => {
    const text = reviewNoticeText(ALIASES_FAILED);
    expect(text).toContain('The learned payee aliases (config/payee-aliases.json)');
    expect(text).toContain('the payee renames from this import were not learned');
  });

  it('a set-aside file: where the original went and how to bring its entries back', () => {
    const text = reviewNoticeText(SET_ASIDE);
    expect(text).toContain(
      'moved, unchanged, to data/backups/sync-decisions.set-aside-2026-06-01T09-00-00-000Z.json'
    );
    expect(text).toContain('Nothing was deleted.');
    expect(text).toContain('stop the app, repair that copy');
  });

  it('a before-drop copy: what was left out and where the copy is', () => {
    expect(reviewNoticeText(BEFORE_DROP)).toContain(
      'A copy of the file as it was is at config/backups/payee-aliases.before-drop-2026-06-01T09-00-00-000Z.json.'
    );
  });

  it('shows the file, the kept copy and the log as code parts', () => {
    expect(reviewNoticeParts(SET_ASIDE).filter((p) => typeof p !== 'string')).toEqual([
      { code: 'data/sync-decisions.json' },
      { code: 'data/backups/sync-decisions.set-aside-2026-06-01T09-00-00-000Z.json' },
    ]);
    expect(reviewNoticeParts(LEDGER_FAILED).filter((p) => typeof p !== 'string')).toEqual([
      { code: 'data/sync-decisions.json' },
      { code: LOG_FILE_RELATIVE_PATH },
    ]);
  });

  it('still reads when a kept copy has no path', () => {
    expect(reviewNoticeText(store({ store: 'ledger', kind: 'set-aside' }))).toContain(
      'to its backups folder'
    );
    expect(reviewNoticeText(store({ store: 'ledger', kind: 'before-drop' }))).toContain(
      'is at its backups folder'
    );
  });
});

describe('reviewNoticeKey, reviewNoticesTitle, fromStoreNotices', () => {
  it('gives the same notice the same key, and different ones different keys', () => {
    const keys = [LEDGER_FAILED, ALIASES_FAILED, SET_ASIDE, BEFORE_DROP].map(reviewNoticeKey);
    expect(new Set(keys).size).toBe(4);
    expect(reviewNoticeKey(store({ store: 'ledger', kind: 'capture-failed' }))).toBe(
      reviewNoticeKey(LEDGER_FAILED)
    );
  });

  it('heads a set by its most serious notice', () => {
    expect(reviewNoticesTitle([SET_ASIDE, LEDGER_FAILED])).toBe(
      'Part of a review was not recorded'
    );
    expect(reviewNoticesTitle([SET_ASIDE, BEFORE_DROP])).toBe(
      'The app kept a copy of a file it records into'
    );
  });

  it('wraps what the server sent, and nothing when it sent nothing', () => {
    expect(fromStoreNotices(undefined)).toEqual([]);
    expect(fromStoreNotices([{ store: 'ledger', kind: 'capture-failed' }])).toEqual([
      LEDGER_FAILED,
    ]);
  });
});

describe('a review that could not be finished after an import', () => {
  const FAILED = {
    sessionId: 'sB',
    accountName: 'Visa - 7102',
    message: 'Failed to close session',
  };

  it('says the import went through, which review is still waiting, why, and what to do', () => {
    expect(reviewNoticeText(fromFailedCloses([FAILED])[0]!)).toBe(
      'The import went through, but the review of Visa - 7102 could not be finished (Failed to close session), so the dashboard still shows it waiting. Open that review and press Finish review to try again.'
    );
  });

  it('heads the set above any store notice, and keys each session apart', () => {
    const [one] = fromFailedCloses([FAILED]);
    const [other] = fromFailedCloses([{ ...FAILED, sessionId: 'sC' }]);
    expect(reviewNoticesTitle([LEDGER_FAILED, one!])).toBe('A review could not be finished');
    expect(reviewNoticeKey(one!)).not.toBe(reviewNoticeKey(other!));
  });
});
