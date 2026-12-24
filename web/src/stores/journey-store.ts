'use client';

import { create } from 'zustand';
import type { SyncPlanItem } from '@sync/sync-plan';
import { reviewNoticeKey, type ReviewNotice } from '@sync/review-notices';

/**
 * Ephemeral state for the journey (Dashboard → Sync → Review → Import).
 *
 * Durable scope — which accounts are under review — lives in the URL
 * (`/review?accounts=…`) so it survives refresh and is shareable. This store
 * holds only the in-flight bits that are ugly to URL-encode and shouldn't
 * persist:
 *  - `plan`              — the SyncPlanItem[] the /sync screen reads + animates
 *                          (the one field actually consumed while the sync is simulated).
 *  - `syncScope`         — the account ids the sync was launched for. Today this
 *                          equals plan.map(acct); recorded distinctly because in
 *                          a real sync the plan is built from live fetch results, so
 *                          "what we asked to sync" and "what came back" diverge.
 *  - `lastImportedScope` — which accounts just imported. Recorded by /review on
 *                          import; reserved for a anti-flash optimization.
 *                          NOT read yet — the dashboard relies on server truth
 *                          (it re-fetches /api/dashboard on mount).
 *  - `syncMonths`        — the "Months to sync" lookback picked on the dashboard
 *                          (default 1). Deliberately NOT reset by `clearSync` —
 *                          the choice is sticky for the session, so back-to-back
 *                          syncs keep the same window.
 *  - `launchMonths`      — snapshot of `syncMonths` taken by `setSyncPlan`, i.e.
 *                          at the moment the sync was launched. /sync reads THIS
 *                          (not the live preference) for POST /api/sync, so a
 *                          later dropdown change can never retarget an in-flight
 *                          run.
 *  - `reviewNotices`     — what the last imports and closes left to tell the
 *                          person (DECISIONS #134): a capture that failed, a store
 *                          file set aside. Kept here because the journey moves on
 *                          (an import or a finished review navigates to the
 *                          dashboard) and the notice must follow; `ReviewNotices`
 *                          shows them on the review screens and the dashboard
 *                          until dismissed. A full reload drops them; the log keeps
 *                          the store ones.
 *
 * Kept deliberately separate from `session-store` (which owns durable per-session
 * review data) — one store, one concern.
 */
interface JourneyState {
  plan: SyncPlanItem[];
  syncScope: string[];
  lastImportedScope: string[];
  syncMonths: number;
  launchMonths: number;
  syncRunning: boolean;
  reviewNotices: ReviewNotice[];
  setSyncPlan: (plan: SyncPlanItem[], scope: string[]) => void;
  clearSync: () => void;
  setSyncRunning: (running: boolean) => void;
  setLastImportedScope: (ids: string[]) => void;
  setSyncMonths: (months: number) => void;
  /** Add notices, each at most once (by `reviewNoticeKey`); nothing changes for none. */
  addReviewNotices: (notices: readonly ReviewNotice[]) => void;
  dismissReviewNotices: () => void;
}

export const useJourneyStore = create<JourneyState>((set) => ({
  plan: [],
  syncScope: [],
  lastImportedScope: [],
  syncMonths: 1,
  launchMonths: 1,
  syncRunning: false,
  reviewNotices: [],
  setSyncPlan: (plan, scope) =>
    set((s) => ({ plan, syncScope: scope, launchMonths: s.syncMonths })),
  clearSync: () => set({ plan: [], syncScope: [] }),
  setSyncRunning: (running) => set({ syncRunning: running }),
  setLastImportedScope: (ids) => set({ lastImportedScope: ids }),
  setSyncMonths: (months) => set({ syncMonths: months }),
  addReviewNotices: (notices) =>
    set((s) => {
      const seen = new Set(s.reviewNotices.map(reviewNoticeKey));
      const fresh: ReviewNotice[] = [];
      for (const notice of notices) {
        const key = reviewNoticeKey(notice);
        if (seen.has(key)) continue;
        seen.add(key);
        fresh.push(notice);
      }
      return fresh.length > 0 ? { reviewNotices: [...s.reviewNotices, ...fresh] } : {};
    }),
  dismissReviewNotices: () => set({ reviewNotices: [] }),
}));
