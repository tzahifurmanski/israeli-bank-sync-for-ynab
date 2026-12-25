import { describe, expect, it } from 'vitest';
import { initJobState } from '@sync/job-state';
import { planFromJob } from './running-job';

describe('planFromJob', () => {
  it('names the missing dates and the session of a retry the page did not start', () => {
    const windows = [{ start: '2025-10-02', end: '2026-02-01' }];
    const job = initJobState('job-1', [
      {
        accountId: 'a1',
        name: 'Card',
        provider: 'visaCal',
        retry: { windows, priorSessionId: 's1' },
      },
      { accountId: 'a2', name: 'Bank', provider: 'max' },
    ]);

    const [retried, whole] = planFromJob(job);
    expect(retried).toMatchObject({ acct: 'a1', windows, priorSessionId: 's1' });
    expect(whole).not.toHaveProperty('windows');
    expect(whole).not.toHaveProperty('priorSessionId');
  });
});
