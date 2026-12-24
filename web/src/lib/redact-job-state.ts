import { redact } from '@sync/redact';
import type { JobState } from '@sync/sync-events';

/**
 * Every per-account message is already redacted where it is produced — the worker's
 * `makeEmitter` (sync-cli-core.ts) and the synthetic builders in sync-jobs.ts — so this is
 * the last line, not the first: nothing crosses to the browser un-scrubbed even if a future
 * producer forgets.
 */
export function redactJobState(state: JobState): JobState {
  return {
    ...state,
    accounts: state.accounts.map((a) =>
      a.error ? { ...a, error: { ...a.error, message: redact(a.error.message) } } : a
    ),
    // The job-level error (DECISIONS #122) crosses to the browser too.
    ...(state.error ? { error: { ...state.error, message: redact(state.error.message) } } : {}),
  };
}
