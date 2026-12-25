import type { JobState } from '@sync/sync-events';
import type { SyncPlanItem } from '@sync/sync-plan';
import { toProviderKey } from '@sync/dashboard-view';
import { apiFetch } from './api-fetch';

/** What `GET /api/sync/current` says of the running job; `months` is a sync's lookback. */
export interface RunningJob {
  job: JobState;
  months?: number;
}

/** The running job, or null when none runs. Throws when the app could not say. */
export async function fetchRunningJob(): Promise<RunningJob | null> {
  const res = await apiFetch('/api/sync/current');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { job?: JobState | null; months?: number };
  return body.job ? { ...body, job: body.job } : null;
}

/**
 * The sync screen's rows for a job this page did not launch. The job carries the config's
 * provider string (`visaCal`), the screen wants its key (`cal`). An account with no provider is
 * not in `config/accounts.json`: it was refused before the job began and has no row to draw.
 */
export function planFromJob(job: JobState): SyncPlanItem[] {
  return job.accounts.flatMap((a) => {
    const provider = toProviderKey(a.provider);
    return provider === null
      ? []
      : [
          {
            acct: a.accountId,
            name: a.name ?? a.accountId,
            provider,
            fetched: 0,
            matched: 0,
            neu: 0,
            pending: 0,
            ...a.retry,
          },
        ];
  });
}

/** The sync screen of a job of this kind. */
export const syncHref = (kind: JobState['kind']): string =>
  kind === 'check' ? '/sync?kind=check' : '/sync';
