import { describe, expect, it } from '@jest/globals';
import { stepWatcher } from './step-log.js';
import { createTimingRecorder } from './sync-timings.js';
import { itemAt } from './test-support/index.js';
import { currentTrace, newTrace, runWithTrace, type TraceContext } from './trace-context.js';

/** One record as the watcher asked for it, with the trace it was asked in. */
interface Seen {
  event: string;
  fields: Record<string, unknown>;
  trace: TraceContext | undefined;
}

function watched(): { seen: Seen[]; timer: ReturnType<typeof createTimingRecorder> } {
  const seen: Seen[] = [];
  let clock = 1000;
  const timer = createTimingRecorder(
    () => (clock += 10),
    stepWatcher((event, fields) =>
      seen.push({ event, fields: { ...fields }, trace: currentTrace() })
    )
  );
  return { seen, timer };
}

describe("the worker's steps in the log", () => {
  it('writes a step when it opens, so a worker that dies in it still says where it was', () => {
    const { seen, timer } = watched();
    timer.start('job').child('fetch', { provider: 'max', login: 'Max', window: 'a..b' });
    expect(seen.map((s) => [s.event, s.fields.attrs])).toEqual([
      ['worker.step_started', { step: 'job' }],
      ['worker.step_started', { step: 'fetch', login: 'Max', window: 'a..b' }],
    ]);
    expect(itemAt(seen, 1).fields).toMatchObject({ provider: 'max' });
  });

  it('writes how a step ended and how long it took, under the same span', () => {
    const { seen, timer } = watched();
    const step = timer.start('fetch', { accountId: 'acct-1' });
    step.end({ outcome: 'error', rows: 3 });
    step.end({ outcome: 'ok' }); // the first call wins, in the log too
    expect(seen).toHaveLength(2);
    const ended = itemAt(seen, 1);
    expect(ended).toMatchObject({
      event: 'worker.step_ended',
      fields: {
        accountId: 'acct-1',
        durationMs: 10,
        attrs: { step: 'fetch', outcome: 'error', rows: 3 },
      },
    });
    expect(ended.trace).toEqual(itemAt(seen, 0).trace);
  });

  it('places each step under the one it belongs to, all in the trace of the job', () => {
    const { seen, timer } = watched();
    const root = newTrace();
    runWithTrace(root, () => {
      const job = timer.start('job');
      job.child('account').add('login.page', 1, 5);
    });
    const [job, account, page] = seen;
    expect(job?.trace).toMatchObject({ traceId: root.traceId, parentSpanId: root.spanId });
    expect(account?.trace?.parentSpanId).toBe(job?.trace?.spanId);
    expect(page?.trace?.parentSpanId).toBe(account?.trace?.spanId);
    expect(page).toMatchObject({ event: 'worker.step_ended', fields: { durationMs: 4 } });
  });

  it('runs code inside a step, so what it logs belongs to the step', async () => {
    const { seen, timer } = watched();
    const step = timer.start('account');
    const inside = await step.run(async () => {
      await Promise.resolve();
      return currentTrace();
    });
    expect(inside).toEqual(itemAt(seen, 0).trace);
  });

  it('never writes the name of an account', () => {
    const { seen, timer } = watched();
    timer.start('account', { accountName: 'Max - 7101 (Alex)' }).end({ outcome: 'ok' });
    expect(JSON.stringify(seen)).not.toContain('7101');
  });
});
