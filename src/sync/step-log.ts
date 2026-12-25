/**
 * The worker's steps in the app's log (DECISIONS #173). The timing recorder keeps every step in
 * memory and writes its report when the run is over; a worker that is killed leaves none. This
 * watches the same steps and logs each one as it opens and as it ends, so the last step with no
 * end is where the worker was. The report is unchanged.
 *
 * Each step is a span of the job's trace, under the step it belongs to, and `within` runs code
 * inside it, so a YNAB call made for an account is found under that account.
 *
 * Worker only: it needs `./trace-context.ts`. An account's name is never logged, only its id.
 */
import type { EventFields, WorkerLog } from './log-file.js';
import type { SpanWatcher, TimingSpan } from './sync-timings.js';
import {
  childOf,
  currentTrace,
  newTrace,
  runWithTrace,
  type TraceContext,
} from './trace-context.js';

export function stepWatcher(log: WorkerLog): SpanWatcher {
  const contexts = new Map<number, TraceContext>();

  /** The step's place in the trace: under its parent step, or under the code that opened it. */
  const contextOf = (span: Readonly<TimingSpan>): TraceContext => {
    const known = contexts.get(span.id);
    if (known) return known;
    const parent =
      (span.parentId !== undefined ? contexts.get(span.parentId) : undefined) ?? currentTrace();
    const context = parent ? childOf(parent) : newTrace();
    contexts.set(span.id, context);
    return context;
  };

  /** What a step's two records both say. */
  const about = ({
    name,
    attrs,
  }: Readonly<TimingSpan>): Pick<
    EventFields<'worker.step_started'>,
    'provider' | 'accountId' | 'attrs'
  > => ({
    provider: attrs.provider,
    accountId: attrs.accountId,
    attrs: {
      step: name,
      login: attrs.login,
      window: attrs.window,
      waitsOnUser: attrs.waitsOnUser,
      reason: attrs.reason,
    },
  });

  return {
    opened(span): void {
      runWithTrace(contextOf(span), () => {
        log('worker.step_started', { msg: `[sync] ${span.name} started`, ...about(span) });
      });
    },
    closed(span): void {
      const { attrs, ...ids } = about(span);
      const { outcome, rows, loginSubmitted, loginMatchesSaved, loginStatus } = span.attrs;
      runWithTrace(contextOf(span), () => {
        log('worker.step_ended', {
          msg: `[sync] ${span.name} ended`,
          ...ids,
          durationMs: (span.endMs ?? span.startMs) - span.startMs,
          attrs: { ...attrs, outcome, rows, loginSubmitted, loginMatchesSaved, loginStatus },
        });
      });
    },
    within: (span, fn) => runWithTrace(contextOf(span), fn),
  };
}
