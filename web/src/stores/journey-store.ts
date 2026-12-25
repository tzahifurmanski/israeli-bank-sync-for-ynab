'use client';

import { create } from 'zustand';
import type { SyncPlanItem } from '@sync/sync-plan';
import { reviewNoticeKey, type ReviewNotice } from '@sync/review-notices';
import type { JobKind } from '@/lib/sync-runner';
import { planFromJob, type RunningJob } from '@/lib/running-job';

/** The server job the launched sync follows; `plan` is the rows that job runs. */
export interface FollowedJob {
  id: string;
  kind: JobKind;
  plan: SyncPlanItem[];
}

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
 *  - `job`               — the server job the screen follows, kept when the screen is left
 *                          so a return attaches to it and never starts another.
 *  - `launch`            — counts launches, so a late job id of an earlier one is dropped.
 *  - `running`           — the job the server says is running now (`RunningSyncBar` reads it).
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
  reviewNotices: ReviewNotice[];
  job: FollowedJob | null;
  launch: number;
  running: RunningJob | null;
  setRunning: (running: RunningJob | null) => void;
  /** Record the job of launch `launch`; ignored once another launch or a clear replaced it. */
  setJob: (launch: number, job: FollowedJob) => void;
  /** Follow a running job, unless it is the one already followed. */
  adoptJob: (running: RunningJob) => void;
  setSyncPlan: (plan: SyncPlanItem[], scope: string[]) => void;
  clearSync: () => void;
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
  reviewNotices: [],
  job: null,
  launch: 0,
  running: null,
  setRunning: (running) => set({ running }),
  setJob: (launch, job) => set((s) => (s.launch === launch ? { job } : {})),
  adoptJob: ({ job, months }) =>
    set((s) => {
      if (s.job?.id === job.jobId) return {};
      const plan = planFromJob(job);
      // Its accounts are not resolved yet: follow nothing, and /sync asks the server again.
      const followed = plan.length > 0 ? { id: job.jobId, kind: job.kind ?? 'sync', plan } : null;
      return {
        plan,
        syncScope: plan.map((p) => p.acct),
        launchMonths: months ?? s.syncMonths,
        job: followed,
        launch: s.launch + 1,
      };
    }),
  setSyncPlan: (plan, scope) =>
    set((s) => ({
      plan,
      syncScope: scope,
      launchMonths: s.syncMonths,
      job: null,
      launch: s.launch + 1,
    })),
  clearSync: () => set((s) => ({ plan: [], syncScope: [], job: null, launch: s.launch + 1 })),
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
