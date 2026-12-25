import type { AccountProgress, JobState } from '../sync-events.js';

/** Default `AccountProgress` fixture for notification and job-state tests. */
export function accountProgress(overrides: Partial<AccountProgress> = {}): AccountProgress {
  return {
    accountId: 'acc-1',
    name: 'Alex Checking 12-345-67890',
    provider: 'hapoalim',
    phase: 'queued',
    fetched: 0,
    ...overrides,
  };
}

/** Default `JobState` fixture for notification and job-state tests. */
export function jobState(overrides: Partial<JobState> = {}): JobState {
  return {
    jobId: 'job-1',
    status: 'running',
    accounts: [accountProgress()],
    ...overrides,
  };
}
