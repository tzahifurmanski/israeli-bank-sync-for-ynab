import { describe, it, expect, beforeEach } from 'vitest';
import { useJourneyStore } from './journey-store';
import type { SyncPlanItem } from '@sync/sync-plan';
import type { ReviewNotice } from '@sync/review-notices';

const item = (over: Partial<SyncPlanItem> = {}): SyncPlanItem => ({
  acct: 'id-1',
  name: 'Acct 1',
  provider: 'max',
  fetched: 10,
  matched: 7,
  neu: 2,
  pending: 1,
  ...over,
});

beforeEach(() => {
  // Zustand stores are module singletons — reset between tests.
  useJourneyStore.setState({
    plan: [],
    syncScope: [],
    lastImportedScope: [],
    syncMonths: 1,
    launchMonths: 1,
    reviewNotices: [],
  });
});

describe('journey-store', () => {
  it('starts empty', () => {
    const s = useJourneyStore.getState();
    expect(s.plan).toEqual([]);
    expect(s.syncScope).toEqual([]);
    expect(s.lastImportedScope).toEqual([]);
  });

  it('setSyncPlan sets the plan and scope together', () => {
    const plan = [item({ acct: 'a' }), item({ acct: 'b' })];
    useJourneyStore.getState().setSyncPlan(plan, ['a', 'b']);
    const s = useJourneyStore.getState();
    expect(s.plan).toEqual(plan);
    expect(s.syncScope).toEqual(['a', 'b']);
  });

  it('clearSync empties plan + scope but preserves lastImportedScope', () => {
    useJourneyStore.getState().setSyncPlan([item()], ['id-1']);
    useJourneyStore.getState().setLastImportedScope(['id-1']);
    useJourneyStore.getState().clearSync();
    const s = useJourneyStore.getState();
    expect(s.plan).toEqual([]);
    expect(s.syncScope).toEqual([]);
    expect(s.lastImportedScope).toEqual(['id-1']); // survives the sync reset
  });

  it('setLastImportedScope records the just-imported account ids', () => {
    useJourneyStore.getState().setLastImportedScope(['x', 'y']);
    expect(useJourneyStore.getState().lastImportedScope).toEqual(['x', 'y']);
  });

  it('syncMonths defaults to 1, is settable, and survives clearSync (sticky)', () => {
    expect(useJourneyStore.getState().syncMonths).toBe(1);
    useJourneyStore.getState().setSyncMonths(3);
    useJourneyStore.getState().setSyncPlan([item()], ['id-1']);
    useJourneyStore.getState().clearSync();
    expect(useJourneyStore.getState().syncMonths).toBe(3); // deliberately NOT reset
  });

  it('setSyncPlan snapshots syncMonths into launchMonths; later edits do not retarget it', () => {
    useJourneyStore.getState().setSyncMonths(4);
    useJourneyStore.getState().setSyncPlan([item()], ['id-1']);
    expect(useJourneyStore.getState().launchMonths).toBe(4);
    useJourneyStore.getState().setSyncMonths(6); // preference changes after launch…
    expect(useJourneyStore.getState().launchMonths).toBe(4); // …launch snapshot doesn't
  });
});

describe('journey-store — review notices (DECISIONS #134)', () => {
  const failed: ReviewNotice = {
    kind: 'store',
    notice: { store: 'ledger', kind: 'capture-failed' },
  };
  const setAside: ReviewNotice = {
    kind: 'store',
    notice: { store: 'ledger', kind: 'set-aside', keptPath: 'data/backups/x.json' },
  };

  it('adds each notice once, in order, and keeps them until they are dismissed', () => {
    const { addReviewNotices } = useJourneyStore.getState();
    addReviewNotices([failed, setAside]);
    addReviewNotices([failed]); // the same notice from a second session's import
    expect(useJourneyStore.getState().reviewNotices).toEqual([failed, setAside]);

    // Moving on through the journey does not clear them.
    useJourneyStore.getState().clearSync();
    expect(useJourneyStore.getState().reviewNotices).toHaveLength(2);

    useJourneyStore.getState().dismissReviewNotices();
    expect(useJourneyStore.getState().reviewNotices).toEqual([]);
  });

  it('changes nothing when there is nothing to add', () => {
    useJourneyStore.getState().addReviewNotices([failed]);
    const before = useJourneyStore.getState().reviewNotices;
    useJourneyStore.getState().addReviewNotices([]);
    useJourneyStore.getState().addReviewNotices([failed]);
    expect(useJourneyStore.getState().reviewNotices).toBe(before);
  });
});
