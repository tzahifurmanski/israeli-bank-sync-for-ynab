'use client';

/* ============================================================
   The review notices (DECISIONS #134): what the last imports and closes left
   to tell the person, kept up until dismissed. A capture into the decisions
   ledger or the learned payee aliases that failed, or a store file the server
   set aside or copied, used to reach only the terminal and the log.

   The notices live in the journey store, not in the page: an import or a
   finished review navigates to the dashboard, and the notice must still be
   there. So the same component sits on the review screens and the dashboard,
   in the attention style of the dashboard's ConfigNotice.
   ============================================================ */

import { FileWarning, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useJourneyStore } from '@/stores/journey-store';
import {
  reviewNoticeKey,
  reviewNoticeParts,
  reviewNoticesTitle,
  type ReviewNotice,
} from '@sync/review-notices';

/** One notice's text, with its paths as code. */
function NoticeText({ notice }: { notice: ReviewNotice }) {
  return (
    <>
      {reviewNoticeParts(notice).map((part, i) =>
        typeof part === 'string' ? (
          <span key={i}>{part}</span>
        ) : (
          <code key={i} className="break-all text-[13px] text-text-primary">
            {part.code}
          </code>
        )
      )}
    </>
  );
}

/** The notices, if any, with one button that dismisses them all. `className` places the box. */
export function ReviewNotices({ className }: { className?: string }) {
  const notices = useJourneyStore((s) => s.reviewNotices);
  const dismiss = useJourneyStore((s) => s.dismissReviewNotices);
  if (notices.length === 0) return null;

  return (
    <div className={cn('mx-auto max-w-[1180px] px-7 pt-6', className)}>
      <section
        role="alert"
        aria-labelledby="review-notices-title"
        className="flex items-start gap-3 rounded-2xl border border-warning/30 bg-warning/12 px-5 py-4 shadow-[var(--sh-1)]"
      >
        <FileWarning
          className="mt-0.5 size-[18px] shrink-0 text-[color:var(--warn-ink)]"
          strokeWidth={2.2}
        />
        <div className="min-w-0 flex-1 text-sm leading-relaxed">
          <h2 id="review-notices-title" className="font-semibold text-[color:var(--warn-ink)]">
            {reviewNoticesTitle(notices)}
          </h2>
          <ul className="mt-2 flex flex-col gap-2 text-text-secondary">
            {notices.map((notice) => (
              <li key={reviewNoticeKey(notice)} className="break-words" dir="auto">
                <NoticeText notice={notice} />
              </li>
            ))}
          </ul>
        </div>
        <button
          type="button"
          onClick={dismiss}
          aria-label="Dismiss these notices"
          className="grid size-7 shrink-0 place-items-center rounded-full text-[color:var(--warn-ink)] transition hover:bg-warning/20"
        >
          <X className="size-4" strokeWidth={2.4} />
        </button>
      </section>
    </div>
  );
}
