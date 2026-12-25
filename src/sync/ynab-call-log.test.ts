import { describe, expect, it } from '@jest/globals';
import type { YnabCall } from '../ynab/ynab-client.js';
import { ynabCallLogger } from './ynab-call-log.js';
import { workerLogRecorder } from './test-support/index.js';

const call = (over: Partial<YnabCall> = {}): YnabCall => ({
  method: 'GET',
  path: '/budgets/{budget}/payees',
  durationMs: 12,
  outcome: 'ok',
  status: 200,
  ...over,
});

function logged(c: YnabCall) {
  const recorder = workerLogRecorder();
  ynabCallLogger(recorder.log)(c);
  return recorder.logged;
}

describe('ynabCallLogger', () => {
  it('records a request that worked', () => {
    expect(logged(call())).toMatchObject([
      {
        event: 'ynab.call',
        fields: {
          durationMs: 12,
          attrs: { method: 'GET', path: '/budgets/{budget}/payees', status: 200 },
        },
      },
    ]);
  });

  it('records a failed request with its code, and its error when YNAB did not answer', () => {
    const error = new Error('fetch failed');
    const { status: _none, ...noAnswer } = call({ outcome: 'network', error });
    expect(logged(noAnswer)).toMatchObject([
      {
        event: 'ynab.call_failed',
        fields: { error, code: 'YNAB_CALL_FAILED', attrs: { outcome: 'network' } },
      },
    ]);
    const refusal = '500 internal_server_error';
    const [refused] = logged(call({ outcome: 'refused', status: 500, refusal }));
    expect(refused?.fields).toMatchObject({
      code: 'YNAB_CALL_FAILED',
      attrs: { status: 500, refusal },
    });
    expect(refused?.fields).not.toHaveProperty('error');
  });

  it('records a rate limit and how long the app waits', () => {
    expect(logged(call({ outcome: 'rate_limited', status: 429, waitMs: 2000 }))).toMatchObject([
      {
        event: 'ynab.rate_limited',
        fields: { code: 'YNAB_RATE_LIMITED', attrs: { waitMs: 2000 } },
      },
    ]);
  });
});
