/**
 * Each request to YNAB as a record of the app's log (DECISIONS #173). The client reports a call
 * (`onCall`) and knows nothing of the log; the server and the sync worker both log it through
 * here, so a call reads the same whichever of them made it.
 */
import type { YnabCall } from '../ynab/ynab-client.js';
import type { WorkerLog } from './log-file.js';

export function ynabCallLogger(log: WorkerLog): (call: YnabCall) => void {
  return ({ method, path, status, durationMs, outcome, refusal, waitMs, error }) => {
    const what = `[ynab] ${method} ${path}`;
    if (outcome === 'ok') {
      log('ynab.call', { msg: what, durationMs, attrs: { method, path, status } });
    } else if (outcome === 'rate_limited') {
      log('ynab.rate_limited', {
        msg: `${what}: too many requests, trying once more in ${waitMs ?? 0} ms`,
        durationMs,
        code: 'YNAB_RATE_LIMITED',
        attrs: { method, path, waitMs },
      });
    } else {
      log('ynab.call_failed', {
        msg: `${what} failed: ${refusal ?? status ?? outcome}`,
        durationMs,
        ...(error !== undefined ? { error } : {}),
        code: 'YNAB_CALL_FAILED',
        attrs: { method, path, status, outcome, refusal },
      });
    }
  };
}
