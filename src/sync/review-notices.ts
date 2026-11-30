/**
 * The notices the review screens keep up until the person dismisses them (DECISIONS #134).
 *
 * After an import or a close the server records into the decisions ledger and the learned payee
 * aliases, best effort (DECISIONS #69). Its answer names what the person must know as
 * `StoreNotice`s: a capture that failed, a store file it set aside or copied. This module turns
 * them into the words the screens show, beside the one notice the review screen raises itself
 * (a review it could not finish after an import). Pure and import-light, so the browser bundle
 * can take it; it never sees a file's content or an absolute path, only what the server sent.
 */
import { LOG_FILE_RELATIVE_PATH } from './log-path.js';
import type { StoreName, StoreNotice } from './types.js';

/** A session the review screen asked the server to close, and the close failed. */
export interface FailedClose {
  sessionId: string;
  /** The account's name as the screen showed it (the session id when it was not loaded). */
  accountName: string;
  /** The server's own refusal text, or why the request got no answer. */
  message: string;
}

/** One thing to tell the person. */
export type ReviewNotice =
  /** What the server said about a store after an import or a close. */
  | { kind: 'store'; notice: StoreNotice }
  /** After an import, a review that had nothing approved could not be finished. */
  | ({ kind: 'close-failed' } & FailedClose);

/** A piece of a notice's text: words, or a path to show as code. */
export type NoticePart = string | { code: string };

/** Each store's file, from the project root, and how a sentence names it. */
const STORES: Record<StoreName, { label: string; file: string }> = {
  ledger: { label: 'The decisions ledger', file: 'data/sync-decisions.json' },
  aliases: { label: 'The learned payee aliases', file: 'config/payee-aliases.json' },
};

/** What a failed capture into each store did not record. */
const NOT_RECORDED: Record<StoreName, string> = {
  ledger:
    "so this review's ignored rows and reconciled pending updates were not recorded, and the next sync may offer them again.",
  aliases: 'so the payee renames from this import were not learned.',
};

/** A notice's text, in parts: words, and the paths it names as code. */
export function reviewNoticeParts(notice: ReviewNotice): NoticePart[] {
  if (notice.kind === 'close-failed') {
    return [
      `The import went through, but the review of ${notice.accountName} could not be finished (${notice.message}), so the dashboard still shows it waiting. Open that review and press Finish review to try again.`,
    ];
  }
  const { store, kind, keptPath } = notice.notice;
  const { label, file } = STORES[store];
  const named: NoticePart[] = [`${label} (`, { code: file }, ')'];
  switch (kind) {
    case 'capture-failed':
      return [
        ...named,
        ` could not be updated, ${NOT_RECORDED[store]} The file was not overwritten. The log (`,
        { code: LOG_FILE_RELATIVE_PATH },
        ') says why.',
      ];
    case 'set-aside':
      return [
        ...named,
        ' could not be used, so it was moved, unchanged, to ',
        { code: keptPath ?? 'its backups folder' },
        ' and a new one was started. Nothing was deleted. To bring its entries back, stop the app, repair that copy, add to it what the new file has gained, and put it in place of the new one.',
      ];
    case 'before-drop':
      return [
        ...named,
        ' held entries this version cannot use, and the file just written leaves them out. A copy of the file as it was is at ',
        { code: keptPath ?? 'its backups folder' },
        '.',
      ];
  }
}

/** A notice's text as one string (for a test, a log line or a title attribute). */
export function reviewNoticeText(notice: ReviewNotice): string {
  return reviewNoticeParts(notice)
    .map((part) => (typeof part === 'string' ? part : part.code))
    .join('');
}

/** Two notices with the same key say the same thing: the second is not shown again. */
export function reviewNoticeKey(notice: ReviewNotice): string {
  if (notice.kind === 'close-failed') return `close:${notice.sessionId}:${notice.message}`;
  const { store, kind, keptPath } = notice.notice;
  return `store:${store}:${kind}:${keptPath ?? ''}`;
}

/** The heading over a set of notices: the most serious thing they say. */
export function reviewNoticesTitle(notices: readonly ReviewNotice[]): string {
  if (notices.some((n) => n.kind === 'close-failed')) return 'A review could not be finished';
  if (notices.some((n) => n.kind === 'store' && n.notice.kind === 'capture-failed')) {
    return 'Part of a review was not recorded';
  }
  return 'The app kept a copy of a file it records into';
}

/** The closes that failed, as review notices. */
export function fromFailedCloses(failed: readonly FailedClose[]): ReviewNotice[] {
  return failed.map((f) => ({ kind: 'close-failed', ...f }));
}

/** The server's notices as review notices. */
export function fromStoreNotices(notices: readonly StoreNotice[] | undefined): ReviewNotice[] {
  return (notices ?? []).map((notice) => ({ kind: 'store', notice }));
}
