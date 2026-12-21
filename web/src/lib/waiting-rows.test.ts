// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sessionSummary } from '@sync/test-support';

const mocks = vi.hoisted(() => ({ listSessions: vi.fn() }));
vi.mock('./session-store', () => ({ listSessions: mocks.listSessions }));

import { accountHasWaitingRows, hasWaitingRows } from './waiting-rows';

const waiting = (
  ynabAccountId: string,
  counts: { new: number; pendingUpdates: number },
  overrides: Parameters<typeof sessionSummary>[0] = {}
) => sessionSummary({ ynabAccountId, waiting: counts, ...overrides });

beforeEach(() => {
  mocks.listSessions.mockReset();
  mocks.listSessions.mockResolvedValue([]);
});

describe('hasWaitingRows', () => {
  it('is false for an account with no session', () => {
    expect(hasWaitingRows([], 'acct-1')).toBe(false);
  });

  it('is true when the waiting session still has new rows', () => {
    expect(hasWaitingRows([waiting('acct-1', { new: 2, pendingUpdates: 0 })], 'acct-1')).toBe(true);
  });

  it('is true when it still has pending updates', () => {
    expect(hasWaitingRows([waiting('acct-1', { new: 0, pendingUpdates: 1 })], 'acct-1')).toBe(true);
  });

  it('is false for a waiting session with no rows left', () => {
    expect(hasWaitingRows([waiting('acct-1', { new: 0, pendingUpdates: 0 })], 'acct-1')).toBe(
      false
    );
  });

  it('is false when the latest session of the account is done', () => {
    const done = waiting('acct-1', { new: 3, pendingUpdates: 0 }, { status: 'closed' });
    expect(hasWaitingRows([done], 'acct-1')).toBe(false);
  });

  it("ignores another account's waiting session", () => {
    expect(hasWaitingRows([waiting('acct-2', { new: 5, pendingUpdates: 0 })], 'acct-1')).toBe(
      false
    );
  });
});

describe('accountHasWaitingRows', () => {
  it('reads the sessions and applies the same rule', async () => {
    mocks.listSessions.mockResolvedValue([waiting('acct-1', { new: 1, pendingUpdates: 0 })]);

    expect(await accountHasWaitingRows('acct-1')).toBe(true);
    expect(await accountHasWaitingRows('acct-2')).toBe(false);
  });
});
