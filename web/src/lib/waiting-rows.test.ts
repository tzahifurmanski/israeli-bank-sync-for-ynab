// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sessionSummary } from '@sync/test-support';

const mocks = vi.hoisted(() => ({ readSessions: vi.fn() }));
vi.mock('./session-store', () => ({ readSessions: mocks.readSessions }));

import { ApiError } from './api-errors';
import { accountHasWaitingRows, hasWaitingRows } from './waiting-rows';

const waiting = (
  ynabAccountId: string,
  counts: { new: number; pendingUpdates: number },
  overrides: Parameters<typeof sessionSummary>[0] = {}
) => sessionSummary({ ynabAccountId, waiting: counts, ...overrides });

const onDisk = (sessions: unknown[], skipped: string[] = []) =>
  mocks.readSessions.mockResolvedValue({ sessions, skipped });

beforeEach(() => {
  mocks.readSessions.mockReset();
  onDisk([]);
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
    onDisk([waiting('acct-1', { new: 1, pendingUpdates: 0 })]);

    expect(await accountHasWaitingRows('acct-1')).toBe(true);
    expect(await accountHasWaitingRows('acct-2')).toBe(false);
  });

  it('refuses to answer "no" while a session file cannot be read, and names the file', async () => {
    onDisk([waiting('acct-2', { new: 1, pendingUpdates: 0 })], ['2026-12-01_max_7101.json']);

    const error: unknown = await accountHasWaitingRows('acct-1').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, body: { reason: 'sessionUnreadable' } });
    expect((error as ApiError).message).toContain('data/sessions/2026-12-01_max_7101.json');
    expect((error as ApiError).logText).not.toContain('7101');
  });

  it('names three files at most, and counts the rest', async () => {
    onDisk([], ['a.json', 'b.json', 'c.json', 'd.json', 'e.json']);
    await expect(accountHasWaitingRows('acct-1')).rejects.toThrow(
      /data\/sessions\/a\.json, data\/sessions\/b\.json, data\/sessions\/c\.json and 2 more/
    );
  });

  it('still says "yes" for an account whose own review is there to read', async () => {
    onDisk([waiting('acct-1', { new: 1, pendingUpdates: 0 })], ['torn.json']);
    expect(await accountHasWaitingRows('acct-1')).toBe(true);
  });
});
