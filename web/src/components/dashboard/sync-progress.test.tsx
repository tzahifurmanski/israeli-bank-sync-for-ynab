// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { SyncProgress } from './sync-progress';
import {
  SYNC_STEPS,
  type AccountStatus,
  type CancelOptions,
  type CancelOutcome,
  type SyncPhase,
  type SyncRunner,
  type SyncRunnerHandlers,
  type SyncSnapshot,
} from '@/lib/sync-runner';
import type { SyncPlanItem } from '@sync/sync-plan';
import { DemoModeProvider } from '@/lib/demo-context';
import { itemAt } from '@sync/test-support';
import { ERROR_CODES } from '@sync/error-codes';
import { accountFailureCode } from '@sync/failure-code';
import type { SyncErrorType } from '@sync/sync-events';

afterEach(() => cleanup());

// next/link needs the app-router context to render; stub it to a plain anchor.
vi.mock('next/link', () => import('@/test-support/next-link-stub'));

const item = (over: Partial<SyncPlanItem> = {}): SyncPlanItem => ({
  acct: 'a',
  name: 'Acct A',
  provider: 'max',
  fetched: 20,
  matched: 14,
  neu: 3,
  pending: 1,
  ...over,
});

// A fake runner that immediately drives every account to "done" — proves the
// seam: the screen renders entirely from runner-emitted snapshots, no timers.
const doneRunner: SyncRunner = {
  start(plan, { onProgress, onDone }) {
    onProgress({
      statuses: plan.map(() => ({ phase: 'done', stepIdx: SYNC_STEPS.length, fetched: 0 })),
      overall: 100,
    });
    onDone();
    return () => Promise.resolve('cancelled');
  },
};

// A fake runner that only paints the initial "queued" frame (sync still running).
const queuedRunner: SyncRunner = {
  start(plan, { onProgress }) {
    onProgress({
      statuses: plan.map(() => ({ phase: 'queued', stepIdx: -1, fetched: 0 })),
      overall: 0,
    });
    return () => Promise.resolve('cancelled');
  },
};

/** Build an AccountStatus for a named phase (stepIdx derived from SYNC_STEPS). */
function statusFor(phase: SyncPhase): AccountStatus {
  if (phase === 'queued') return { phase, stepIdx: -1, fetched: 0 };
  if (phase === 'done' || phase === 'error')
    return { phase, stepIdx: SYNC_STEPS.length, fetched: 0 };
  return { phase, stepIdx: SYNC_STEPS.findIndex((s) => s.key === phase), fetched: 0 };
}

/** A runner the test drives by hand: captures the handlers, emits snapshots on demand;
 * `stop` is the cancel fn it hands the screen. */
function makeManualRunner() {
  let handlers: SyncRunnerHandlers | null = null;
  const stop = vi.fn((_opts?: CancelOptions) => Promise.resolve<CancelOutcome>('failed'));
  const runner: SyncRunner = {
    start(_plan, h) {
      handlers = h;
      return stop;
    },
  };
  /** Emit a whole snapshot (a start time, an elapsed time). */
  const snap = (snapshot: SyncSnapshot) => act(() => handlers?.onProgress(snapshot));
  return {
    runner,
    stop,
    snap,
    emit: (statuses: AccountStatus[], overall = 30) => snap({ statuses, overall }),
    done: () => act(() => handlers?.onDone()),
    fail: (message: string) => act(() => handlers?.onError(message)),
  };
}

/** OneZero's code request and verify both succeed, so the refresh dialog reaches its end. */
function stubRefreshFetch() {
  global.fetch = vi.fn(async (input: unknown) => {
    const url = String(input);
    const body = url.endsWith('/request') ? { flowId: 'f1' } : { ok: true, persisted: true };
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  });
}

/** A runner that records every job the screen starts, with that job's handlers. */
function recordingRunner() {
  const starts: Array<{ plan: SyncPlanItem[]; handlers: SyncRunnerHandlers }> = [];
  const runner: SyncRunner = {
    start(plan, handlers) {
      starts.push({ plan, handlers });
      return () => Promise.resolve('cancelled');
    },
  };
  return { runner, starts };
}

/** Refresh token → enter the code → verify, as the owner does in the dialog. */
async function refreshToken() {
  fireEvent.click(screen.getByRole('button', { name: /refresh token/i }));
  fireEvent.change(await screen.findByLabelText(/verification code/i), {
    target: { value: '123456' },
  });
  fireEvent.click(screen.getByRole('button', { name: /verify code/i }));
}

/** Move the fake clock (and its timers) on, inside React's act. */
function tick(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe('SyncProgress (driven by an injected runner)', () => {
  it('shows the Review CTA when the runner completes; clicking it calls onComplete', () => {
    const onComplete = vi.fn();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'a', name: 'Acct A', neu: 3, pending: 1 }),
          item({ acct: 'b', name: 'Acct B', neu: 2, pending: 0 }),
        ]}
        onComplete={onComplete}
        onCancel={vi.fn()}
        runner={doneRunner}
      />
    );
    const cta = screen.getByRole('button', { name: /review 6 transactions/i });
    fireEvent.click(cta);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('renders per-account done pills (N new and All matched)', () => {
    render(
      <SyncProgress
        plan={[
          item({ acct: 'a', name: 'Has Work', neu: 3, pending: 1 }),
          item({ acct: 'b', name: 'No Work', neu: 0, pending: 0 }),
        ]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={doneRunner}
      />
    );
    expect(screen.getByText('3 new')).toBeInTheDocument();
    expect(screen.getByText('All matched')).toBeInTheDocument();
  });

  it('does not show the CTA while the sync is still running', () => {
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={queuedRunner} />
    );
    expect(screen.queryByRole('button', { name: /review/i })).toBeNull();
    expect(screen.getByText(/securely via 1Password/i)).toBeInTheDocument();
  });
});

describe('SyncProgress — footer wording in a demo', () => {
  it('says nothing about 1Password in a demo', () => {
    render(
      <DemoModeProvider value>
        <SyncProgress
          plan={[item()]}
          onComplete={vi.fn()}
          onCancel={vi.fn()}
          runner={queuedRunner}
        />
      </DemoModeProvider>
    );
    expect(screen.getByText('Demo data · no bank, no 1Password')).toBeInTheDocument();
    expect(screen.queryByText(/securely via 1Password/i)).toBeNull();
  });

  it('keeps the real footer outside a demo', () => {
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={queuedRunner} />
    );
    expect(
      screen.getByText('Fetching securely via 1Password · no credentials stored')
    ).toBeInTheDocument();
    expect(screen.queryByText(/Demo data/)).toBeNull();
  });
});

describe('SyncProgress — interactive-browser banner (hapoalim)', () => {
  const BANNER = /Chromium window will open/i;

  it('shows the banner while a hapoalim account is in connect, and keeps it through fetch', () => {
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'h', name: 'Checking - Poalim', provider: 'hapoalim' }),
          item({ acct: 'b', name: 'Acct B' }),
        ]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    // Still queued — no banner yet.
    expect(screen.queryByText(BANNER)).toBeNull();

    emit([statusFor('connect'), statusFor('queued')]);
    expect(screen.getByText(BANNER)).toBeInTheDocument();

    emit([statusFor('fetch'), statusFor('queued')]);
    expect(screen.getByText(BANNER)).toBeInTheDocument();
  });

  it('hides the banner once the hapoalim account moves past fetch', () => {
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'h', name: 'Checking - Poalim', provider: 'hapoalim' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([statusFor('fetch')]);
    expect(screen.getByText(BANNER)).toBeInTheDocument();

    emit([statusFor('match')]);
    expect(screen.queryByText(BANNER)).toBeNull();

    emit([statusFor('done')]);
    expect(screen.queryByText(BANNER)).toBeNull();
  });

  it('never lingers on error: banner disappears when the hapoalim account errors mid-run', () => {
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'h', name: 'Checking - Poalim', provider: 'hapoalim' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([statusFor('connect')]);
    expect(screen.getByText(BANNER)).toBeInTheDocument();

    emit([{ ...statusFor('error'), error: 'login timed out' }]);
    expect(screen.queryByText(BANNER)).toBeNull();
  });

  it('names the provider whose window is open, and the "verify you are human" box', () => {
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'h', name: 'Checking - Poalim', provider: 'hapoalim' }),
          item({ acct: 'i', name: 'Isracard - 7105 (A)', provider: 'isracard' }),
          item({ acct: 'm', name: 'Max', provider: 'max' }),
        ]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([statusFor('done'), statusFor('connect'), statusFor('queued')]);
    expect(screen.getByText(/Chromium window will open for Isracard/)).toBeInTheDocument();
    expect(screen.getByText(/verify you are human/)).toBeInTheDocument();
    expect(screen.queryByText(/Bank Hapoalim/)).toBeNull();

    emit([statusFor('connect'), statusFor('fetch'), statusFor('queued')]);
    expect(
      screen.getByText(/Chromium window will open for Bank Hapoalim and Isracard/)
    ).toBeInTheDocument();
  });

  it('names Amex, which signs in on Isracard’s platform in a visible window too', () => {
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'x', name: 'Amex - 7105 (Sam)', provider: 'amex' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([statusFor('connect')]);
    expect(screen.getByText(/Chromium window will open for Amex/)).toBeInTheDocument();
  });

  it('in a demo, says a real sync opens the window and that nothing opens now', () => {
    const { runner, emit } = makeManualRunner();
    render(
      <DemoModeProvider value>
        <SyncProgress
          plan={[item({ acct: 'x', name: 'Amex - 7105 (Sam)', provider: 'amex' })]}
          onComplete={vi.fn()}
          onCancel={vi.fn()}
          runner={runner}
        />
      </DemoModeProvider>
    );
    emit([statusFor('connect')]);
    expect(screen.getByText('A real sync opens a Chromium window for Amex')).toBeInTheDocument();
    expect(screen.getByText(/the demo bank signs in without one/)).toBeInTheDocument();
    expect(screen.queryByText(BANNER)).toBeNull();
    expect(screen.queryByText(/SMS code/)).toBeNull();
  });

  it('never shows the banner for headless-only plans, even mid connect/fetch', () => {
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'a', provider: 'max' }),
          item({ acct: 'b', name: 'Acct B', provider: 'onezero' }),
        ]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([statusFor('connect'), statusFor('fetch')]);
    expect(screen.queryByText(BANNER)).toBeNull();
  });
});

describe('SyncProgress — tokenExpired refresh CTA', () => {
  // Opening the dialog immediately POSTs /api/onezero/otp/request — park it
  // in-flight so these tests only exercise the screen-side wiring.
  function stubPendingFetch() {
    global.fetch = vi.fn(() => new Promise<Response>(() => {}));
  }

  it('a tokenExpired error renders the notice + Refresh token button; other errors keep the raw message', () => {
    stubPendingFetch();
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'oz', name: 'One Zero Checking', provider: 'onezero' }),
          item({ acct: 'b', name: 'Acct B' }),
        ]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([
      { ...statusFor('error'), error: 'login failed', errorType: 'tokenExpired' },
      { ...statusFor('error'), error: 'wrong password', errorType: 'auth' },
    ]);

    expect(screen.getByText('OneZero needs a new code')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /refresh token/i })).toBeInTheDocument();
    // The auth-errored account keeps its plain message and gets NO refresh button.
    expect(screen.getByText('wrong password')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /refresh token/i })).toHaveLength(1);
  });

  it('clicking Refresh token opens the token-refresh dialog', async () => {
    stubPendingFetch();
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'oz', name: 'One Zero Checking', provider: 'onezero' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([{ ...statusFor('error'), error: 'login failed', errorType: 'tokenExpired' }]);

    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /refresh token/i }));
    const dialog = await screen.findByRole('dialog', { name: /refresh onezero token/i });
    expect(dialog).toBeInTheDocument();
  });

  it('after a successful refresh, "Sync again" re-runs ONLY the token-expired account and keeps the others', async () => {
    stubRefreshFetch();
    const { runner, starts } = recordingRunner();
    const onComplete = vi.fn();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'b', name: 'Acct B' }),
          item({ acct: 'oz', name: 'One Zero Checking', provider: 'onezero' }),
        ]}
        onComplete={onComplete}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    act(() => {
      itemAt(starts, 0).handlers.onProgress({
        statuses: [
          { ...statusFor('done'), neu: 2, pending: 0 },
          { ...statusFor('error'), error: 'login failed', errorType: 'tokenExpired' },
        ],
        overall: 100,
      });
      itemAt(starts, 0).handlers.onDone();
    });
    expect(screen.getByText('Sync complete')).toBeInTheDocument();

    await refreshToken();
    fireEvent.click(await screen.findByRole('button', { name: /sync again/i }));

    // A second job, for the OneZero account alone — never the whole plan again.
    expect(starts).toHaveLength(2);
    expect(starts[1]?.plan.map((p) => p.acct)).toEqual(['oz']);
    expect(screen.queryByText('Sync complete')).toBeNull();
    expect(screen.queryByText('OneZero needs a new code')).toBeNull();

    act(() => {
      itemAt(starts, 1).handlers.onProgress({
        statuses: [{ ...statusFor('done'), neu: 1, pending: 3 }],
        overall: 100,
      });
      itemAt(starts, 1).handlers.onDone();
    });
    // Both accounts' work is reviewable: B's first-run result was kept.
    fireEvent.click(screen.getByRole('button', { name: /review 6 transactions/i }));
    expect(onComplete).toHaveBeenCalledWith(['b', 'oz']);
  });

  it('while other accounts are still syncing, a successful refresh offers no "Sync again"', async () => {
    stubRefreshFetch();
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'oz', name: 'One Zero Checking', provider: 'onezero' }),
          item({ acct: 'b', name: 'Acct B' }),
        ]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([
      { ...statusFor('error'), error: 'login failed', errorType: 'tokenExpired' },
      statusFor('fetch'),
    ]);

    await refreshToken();

    expect(await screen.findByRole('button', { name: /^done$/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /sync again/i })).toBeNull();
  });

  it('accounts failing with other errorTypes render no refresh affordance at all', () => {
    stubPendingFetch();
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'a', name: 'Acct A' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([{ ...statusFor('error'), error: 'network down', errorType: 'network' }]);

    expect(screen.queryByRole('button', { name: /refresh token/i })).toBeNull();
    expect(screen.queryByText('OneZero needs a new code')).toBeNull();
    expect(screen.getByText('network down')).toBeInTheDocument();
  });
});

describe('SyncProgress — blocked error chip', () => {
  it('a blocked error shows a short "Blocked or rate-limited" chip with the full message as text', () => {
    const MESSAGE =
      "oneZero's server answered with a web page instead of data (HTTP 403) — usually its bot protection refusing the request.";
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'oz', name: 'One Zero Checking', provider: 'onezero' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([{ ...statusFor('error'), error: MESSAGE, errorType: 'blocked' }]);

    expect(screen.getByText('Blocked or rate-limited')).toBeInTheDocument();
    expect(screen.getByText(MESSAGE)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /refresh token/i })).toBeNull();
  });
});

describe('SyncProgress — a sync with nothing new', () => {
  it('offers a way back to the dashboard, never "Review 0 transactions"', () => {
    const onComplete = vi.fn();
    const { runner, emit, done } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ neu: 0, pending: 0 })]}
        onComplete={onComplete}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([{ ...statusFor('done'), neu: 0, pending: 0 }], 100);
    done();

    expect(screen.getByText('Sync complete')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Review/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Nothing new · back to dashboard' }));
    expect(onComplete).toHaveBeenCalledWith([]);
  });
});

describe('SyncProgress — every account failed', () => {
  // One Isracard account, refused at the login page — the
  // screen said a green "Sync complete" and offered "Review 0 transactions".
  const BLOCKED: AccountStatus = {
    ...statusFor('error'),
    error: 'Isracard refused to open its login page (HTTP 403)',
    errorType: 'blocked',
  };

  it('shows "No account synced" with Back to dashboard, never "Sync complete" or a Review CTA', () => {
    const onComplete = vi.fn();
    const { runner, emit, done } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'card-7109', name: 'Isracard - 7109 (A)', provider: 'isracard' })]}
        onComplete={onComplete}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([BLOCKED], 100);
    done();

    expect(screen.getByText('No account synced')).toBeInTheDocument();
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.queryByText('Sync complete')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Review/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to dashboard' }));
    expect(onComplete).toHaveBeenCalledWith([]);
  });

  it('an all-tokenExpired run keeps Refresh token → Sync again reachable under the Failed hero', async () => {
    stubRefreshFetch();
    const { runner, starts } = recordingRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'oz', name: 'One Zero Checking', provider: 'onezero' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    act(() => {
      itemAt(starts, 0).handlers.onProgress({
        statuses: [{ ...statusFor('error'), error: 'login failed', errorType: 'tokenExpired' }],
        overall: 100,
      });
      itemAt(starts, 0).handlers.onDone();
    });
    expect(screen.getByText('No account synced')).toBeInTheDocument();

    await refreshToken();
    fireEvent.click(await screen.findByRole('button', { name: /sync again/i }));

    expect(starts).toHaveLength(2);
    expect(starts[1]?.plan.map((p) => p.acct)).toEqual(['oz']);
    expect(screen.queryByText('No account synced')).toBeNull();
  });

  it('a partial failure (one done, one error) is still "Sync complete" with the Review CTA', () => {
    const { runner, emit, done } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'a', name: 'Acct A', neu: 3, pending: 0 }), item({ acct: 'b' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([{ ...statusFor('done'), neu: 3, pending: 0 }, BLOCKED], 100);
    done();

    expect(screen.getByText('Sync complete')).toBeInTheDocument();
    expect(screen.queryByText('No account synced')).toBeNull();
    expect(screen.getByRole('button', { name: /^Review/ })).toBeInTheDocument();
  });

  it('points at the log file the server named once the run is over and an account failed (DECISIONS #125)', () => {
    let handlers: SyncRunnerHandlers | null = null;
    const runner: SyncRunner = {
      start(_plan, h) {
        handlers = h;
        return () => Promise.resolve('cancelled');
      },
    };
    render(
      <SyncProgress
        plan={[item({ acct: 'a' }), item({ acct: 'b' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    act(() =>
      handlers?.onProgress({
        statuses: [statusFor('done'), BLOCKED],
        overall: 100,
        logFile: 'data/logs/events.jsonl',
      })
    );
    expect(screen.queryByText('data/logs/events.jsonl')).toBeNull(); // not while it runs
    act(() => handlers?.onDone());
    expect(screen.getByText('data/logs/events.jsonl')).toBeInTheDocument();
    expect(screen.getByText(/Details are in/)).toBeInTheDocument();
  });

  it('says nothing about the log when the server named none (logging off or failing)', () => {
    const { runner, emit, done } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'a' }), item({ acct: 'b' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([statusFor('done'), BLOCKED], 100);
    done();
    expect(screen.queryByText(/Details are in/)).toBeNull();
  });

  it('says nothing about the log after a run in which every account synced', () => {
    const { runner, emit, done } = makeManualRunner();
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />
    );
    emit([statusFor('done')], 100);
    done();
    expect(screen.queryByText(/Details are in/)).toBeNull();
  });
});

describe('SyncProgress — runner failure', () => {
  const MESSAGE = 'Sync could not start (HTTP 403): cross-origin request rejected';
  const failingRunner: SyncRunner = {
    start(plan, { onProgress, onError }) {
      onProgress({
        statuses: plan.map(() => ({
          phase: 'error',
          stepIdx: SYNC_STEPS.length,
          fetched: 0,
          error: MESSAGE,
        })),
        overall: 100,
      });
      onError(MESSAGE);
      return () => Promise.resolve('cancelled');
    },
  };

  it('renders "Sync failed" + the message, and a Back-to-dashboard button in place of the Review CTA', () => {
    const onComplete = vi.fn();
    render(
      <SyncProgress
        plan={[item()]}
        onComplete={onComplete}
        onCancel={vi.fn()}
        runner={failingRunner}
      />
    );

    expect(screen.getByText('Sync failed')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(MESSAGE);
    // A failure the client saw (no job, lost polls) is not in the server's log: no hint.
    expect(screen.queryByText(/Details are in/)).toBeNull();
    expect(screen.queryByText('Sync complete')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Review/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Back to dashboard' }));
    expect(onComplete).toHaveBeenCalledWith([]);
  });

  it('a failure wins over a later onDone — the screen never flips to "Sync complete"', () => {
    let handlers: SyncRunnerHandlers | null = null;
    const runner: SyncRunner = {
      start(_plan, h) {
        handlers = h;
        return () => Promise.resolve('cancelled');
      },
    };
    render(
      <SyncProgress plan={[item()]} onComplete={() => {}} onCancel={vi.fn()} runner={runner} />
    );

    act(() => handlers?.onError(MESSAGE));
    act(() => handlers?.onDone());

    expect(screen.getByText('Sync failed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Review/ })).toBeNull();
  });
});

describe('SyncProgress — Cancel sync', () => {
  it('offers Cancel sync while running; confirming stops the job (even before it started) and calls onCancel', async () => {
    const { runner, stop } = makeManualRunner();
    const onCancel = vi.fn();
    const { unmount } = render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={onCancel} runner={runner} />
    );

    fireEvent.click(screen.getByRole('button', { name: /cancel sync/i }));
    expect(screen.getByText('Stop this sync?')).toBeInTheDocument();
    expect(stop).not.toHaveBeenCalled(); // opening the dialog alone stops nothing

    fireEvent.click(screen.getByRole('button', { name: 'Stop sync' }));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith({ evenBeforeStart: true });
    expect(onCancel).toHaveBeenCalledTimes(1);
    // The runner's own outcome is handed on: the page says how the cancel really ended.
    await expect(onCancel.mock.calls[0]?.[0]).resolves.toBe('failed');

    unmount(); // the effect cleanup calls the same idempotent fn, with no options
    expect(stop).toHaveBeenLastCalledWith();
  });

  it('"Keep syncing" closes the dialog without stopping the job', () => {
    const { runner, stop } = makeManualRunner();
    const onCancel = vi.fn();
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={onCancel} runner={runner} />
    );

    fireEvent.click(screen.getByRole('button', { name: /cancel sync/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep syncing' }));

    expect(screen.queryByText('Stop this sync?')).toBeNull();
    expect(stop).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('is offered while running (even with a per-account error), never once done', () => {
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />
    );
    expect(screen.getByRole('button', { name: /cancel sync/i })).toBeInTheDocument();
    emit([statusFor('error')], 100);
    expect(screen.getByRole('button', { name: /cancel sync/i })).toBeInTheDocument();
    cleanup();

    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={doneRunner} />
    );
    expect(screen.queryByRole('button', { name: /cancel sync/i })).toBeNull();
  });

  it('is not offered once the job failed', () => {
    const { runner, fail } = makeManualRunner();
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />
    );
    fail('Lost contact');
    expect(screen.queryByRole('button', { name: /cancel sync/i })).toBeNull();
  });

  it('closes an open confirm dialog when the job finishes meanwhile', () => {
    const { runner, done } = makeManualRunner();
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />
    );
    fireEvent.click(screen.getByRole('button', { name: /cancel sync/i }));
    expect(screen.getByText('Stop this sync?')).toBeInTheDocument();

    done();

    expect(screen.queryByText('Stop this sync?')).toBeNull();
    expect(screen.getByRole('button', { name: /^Review/ })).toBeInTheDocument();
  });
});

// Two banks, two accounts each: the second of each signs in after its bank's pause.
const banks = [
  item({ acct: 'v1', name: 'Visa A', provider: 'cal' }),
  item({ acct: 'v2', name: 'Visa B', provider: 'cal' }),
  item({ acct: 'i1', name: 'Isracard A', provider: 'isracard' }),
  item({ acct: 'i2', name: 'Isracard B', provider: 'isracard' }),
];
/** An account waiting out its bank's 45 s pause, with no end stamped. */
const WAITING: AccountStatus = { phase: 'waiting', stepIdx: -1, fetched: 0, waitMs: 45_000 };

describe('SyncProgress — activity line', () => {
  const plan = [
    item({ acct: 'a', name: 'Acct A' }),
    item({ acct: 'b', name: 'Acct B' }),
    item({ acct: 'c', name: 'Acct C' }),
  ];

  it('names the account and its step while one account is syncing', () => {
    const { runner, emit } = makeManualRunner();
    render(<SyncProgress plan={plan} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />);
    emit([statusFor('done'), statusFor('fetch'), statusFor('queued')]);
    expect(screen.getByText('Fetching from Acct B…')).toBeInTheDocument();
  });

  describe('while a bank waits out its pause between two sign-ins', () => {
    it('the waiting account says how long, not "Queued"', () => {
      const { runner, emit } = makeManualRunner();
      render(<SyncProgress plan={banks} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />);
      emit([statusFor('done'), WAITING, statusFor('fetch'), statusFor('queued')]);
      expect(screen.getByText('Waiting 45 s')).toBeInTheDocument();
      expect(screen.getAllByText('Queued')).toHaveLength(1);
    });

    it('with nothing else syncing, the line names the bank it waits for', () => {
      const { runner, emit } = makeManualRunner();
      render(<SyncProgress plan={banks} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />);
      emit([statusFor('done'), WAITING, statusFor('done'), statusFor('queued')]);
      expect(
        screen.getByText('Waiting 45 s before the next Visa Cal sign-in…')
      ).toBeInTheDocument();
    });

    it('with two banks waiting at once, the line names both', () => {
      const { runner, emit } = makeManualRunner();
      render(<SyncProgress plan={banks} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />);
      emit([statusFor('done'), WAITING, statusFor('done'), WAITING]);
      expect(
        screen.getByText('Waiting before the next Visa Cal and Isracard sign-ins…')
      ).toBeInTheDocument();
    });

    it('a syncing account still wins the line', () => {
      const { runner, emit } = makeManualRunner();
      render(<SyncProgress plan={banks} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />);
      emit([statusFor('done'), WAITING, statusFor('fetch'), statusFor('queued')]);
      expect(screen.getByText('Fetching from Isracard A…')).toBeInTheDocument();
    });
  });

  it('says "Syncing…", not "Starting sync…", between two accounts once one has finished', () => {
    const { runner, emit } = makeManualRunner();
    render(<SyncProgress plan={plan} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />);
    emit([statusFor('done'), statusFor('queued'), statusFor('queued')]);
    expect(screen.getByText('Syncing…')).toBeInTheDocument();
    expect(screen.queryByText('Starting sync…')).toBeNull();
  });

  it('counts the accounts when several banks sync at once (DECISIONS #102)', () => {
    const { runner, emit } = makeManualRunner();
    render(<SyncProgress plan={plan} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />);
    emit([statusFor('fetch'), statusFor('connect'), statusFor('queued')]);
    expect(screen.getByText('Syncing 2 accounts…')).toBeInTheDocument();
    expect(screen.queryByText(/Fetching from/)).toBeNull();
  });
});

describe('SyncProgress — durations', () => {
  it('shows each finished account’s duration, done or failed', () => {
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'a', name: 'Acct A' }), item({ acct: 'b', name: 'Acct B' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([
      { ...statusFor('done'), durationMs: 65_000 },
      { ...statusFor('error'), error: 'bad password', durationMs: 9_000 },
    ]);
    expect(screen.getByText('1m 05s')).toBeInTheDocument();
    expect(screen.getByText('9s')).toBeInTheDocument();
  });

  it('shows no duration for an account still syncing', () => {
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />
    );
    emit([{ ...statusFor('fetch'), durationMs: 5_000 }]);
    expect(screen.queryByText('5s')).toBeNull();
  });

  it('shows how long the whole sync took once it finished', () => {
    const { runner, done } = makeManualRunner();
    let handlers: SyncRunnerHandlers | null = null;
    const capturing: SyncRunner = {
      start(plan, h) {
        handlers = h;
        return runner.start(plan, h);
      },
    };
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={capturing} />
    );
    act(() =>
      handlers?.onProgress({ statuses: [statusFor('fetch')], overall: 40, elapsedMs: 30_000 })
    );
    expect(screen.queryByText(/Finished in/)).toBeNull();
    act(() =>
      handlers?.onProgress({
        statuses: [{ ...statusFor('done'), durationMs: 161_000 }],
        overall: 100,
        elapsedMs: 161_000,
      })
    );
    done();
    expect(screen.getByText('Finished in 2m 41s')).toBeInTheDocument();
  });
});

describe('SyncProgress — live timers (DECISIONS #105)', () => {
  const T0 = Date.parse('2026-11-15T20:00:00.000Z');
  /** An account in its bank's 45 s pause, which ends `endsIn` ms after T0. */
  const waitingFor = (endsIn: number): AccountStatus => ({ ...WAITING, waitUntil: T0 + endsIn });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts up how long the sync has been running, from the run’s start', () => {
    const { runner, snap } = makeManualRunner();
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />
    );
    snap({ statuses: [statusFor('fetch')], overall: 40, startedAt: T0 - 30_000 });
    expect(screen.getByText('Running for 30s')).toBeInTheDocument();

    tick(1000);
    expect(screen.getByText('Running for 31s')).toBeInTheDocument();
    tick(60_000);
    expect(screen.getByText('Running for 1m 31s')).toBeInTheDocument();
  });

  it('shows no running time until the run’s start is known', () => {
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />
    );
    emit([statusFor('fetch')]);
    expect(screen.queryByText(/Running for/)).toBeNull();
  });

  it('once finished, says how long it took and stops ticking', () => {
    const { runner, snap, done } = makeManualRunner();
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />
    );
    snap({ statuses: [statusFor('fetch')], overall: 40, startedAt: T0 });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    snap({ statuses: [statusFor('done')], overall: 100, startedAt: T0, elapsedMs: 161_000 });
    done();
    expect(screen.getByText('Finished in 2m 41s')).toBeInTheDocument();
    expect(screen.queryByText(/Running for/)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts a bank’s pause down to its end, then says the sign-in is starting', () => {
    const { runner, emit } = makeManualRunner();
    render(<SyncProgress plan={banks} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />);
    emit([statusFor('done'), waitingFor(45_000), statusFor('done'), statusFor('queued')]);
    expect(screen.getByText('Waiting 45 s')).toBeInTheDocument();
    expect(screen.getByText('Waiting 45 s before the next Visa Cal sign-in…')).toBeInTheDocument();

    tick(1000);
    expect(screen.getByText('Waiting 44 s')).toBeInTheDocument();
    expect(screen.getByText('Waiting 44 s before the next Visa Cal sign-in…')).toBeInTheDocument();

    tick(43_000);
    expect(screen.getByText('Waiting 1 s')).toBeInTheDocument();
    tick(1000);
    expect(screen.getByText('Starting…')).toBeInTheDocument();
    expect(screen.getByText('Starting the next Visa Cal sign-in…')).toBeInTheDocument();
  });

  it('never shows more than the pause’s length when its clock last ticked before the stamp arrived', () => {
    const { runner, emit } = makeManualRunner();
    render(<SyncProgress plan={banks} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />);
    // The screen's clock read T0; the server stamped the pause 900 ms later, before the next tick.
    vi.setSystemTime(T0 + 900);
    emit([statusFor('done'), waitingFor(45_900), statusFor('done'), statusFor('queued')]);
    expect(screen.getByText('Waiting 45 s')).toBeInTheDocument();
  });

  it('two banks pausing at once: each row counts down on its own', () => {
    const { runner, emit } = makeManualRunner();
    render(<SyncProgress plan={banks} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />);
    emit([statusFor('done'), waitingFor(45_000), statusFor('done'), waitingFor(20_000)]);
    tick(5000);
    expect(screen.getByText('Waiting 40 s')).toBeInTheDocument();
    expect(screen.getByText('Waiting 15 s')).toBeInTheDocument();
    expect(
      screen.getByText('Waiting before the next Visa Cal and Isracard sign-ins…')
    ).toBeInTheDocument();
  });
});

describe('SyncProgress — the running time of a "Sync again" re-run', () => {
  it('counts from the re-run’s own start, never the first run’s', async () => {
    const T0 = Date.parse('2026-11-15T20:00:00.000Z');
    // Only the clock is fake: the dialog's requests and testing-library's waits run on real timers.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(T0);
      stubRefreshFetch();
      const { runner, starts } = recordingRunner();
      render(
        <SyncProgress
          plan={[item({ acct: 'oz', name: 'One Zero Checking', provider: 'onezero' })]}
          onComplete={vi.fn()}
          onCancel={vi.fn()}
          runner={runner}
        />
      );
      act(() => {
        itemAt(starts, 0).handlers.onProgress({
          statuses: [{ ...statusFor('error'), error: 'login failed', errorType: 'tokenExpired' }],
          overall: 100,
          startedAt: T0 - 100_000,
          elapsedMs: 100_000,
        });
        itemAt(starts, 0).handlers.onDone();
      });

      await refreshToken();
      fireEvent.click(await screen.findByRole('button', { name: /sync again/i }));
      expect(starts).toHaveLength(2);
      // The first run's start is gone: no "Running for 1m 40s" before the re-run reports its own.
      expect(screen.queryByText(/Running for/)).toBeNull();

      act(() =>
        itemAt(starts, 1).handlers.onProgress({
          statuses: [statusFor('connect')],
          overall: 20,
          startedAt: T0 - 5_000,
        })
      );
      expect(screen.getByText('Running for 5s')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SyncProgress — configuration errors (DECISIONS #122)', () => {
  const MESSAGE =
    'config/accounts.json is not valid JSON at line 3, column 14: unexpected character. ' +
    'Edit config/accounts.json to fix it; config/accounts.example.json shows the format.';
  const CONFIG_ROW: AccountStatus = { ...statusFor('error'), error: MESSAGE, errorType: 'config' };

  it('a job-level config error: one banner with the file, the problem and the fix; every row failed; no retry', () => {
    const onComplete = vi.fn();
    const { runner, snap, done } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'a', name: 'Max - 7101' }), item({ acct: 'b', name: 'Cal - 7103' })]}
        onComplete={onComplete}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    snap({
      statuses: [CONFIG_ROW, CONFIG_ROW],
      overall: 100,
      jobError: { type: 'config', message: MESSAGE },
    });
    done();

    const banner = screen.getByRole('alert', { name: /fix the configuration/i });
    expect(banner).toHaveTextContent('Nothing was synced: fix the configuration, then sync again.');
    expect(banner).toHaveTextContent(MESSAGE);
    // Said once, in the banner; each row carries the short chip.
    expect(screen.getAllByText(MESSAGE)).toHaveLength(1);
    expect(screen.getAllByText('Configuration error')).toHaveLength(2);
    expect(screen.getByText('The configuration needs a fix')).toBeInTheDocument();
    expect(screen.getByText('Failed')).toBeInTheDocument();
    // Nothing that cannot help: no Refresh token, no Review, no "Sync complete".
    expect(screen.queryByRole('button', { name: 'Refresh token' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Review/ })).toBeNull();
    expect(screen.queryByText('Sync complete')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to dashboard' }));
    expect(onComplete).toHaveBeenCalledWith([]);
  });

  it('per-account config errors: listed by account, one entry per distinct message; the rest of the run stands', () => {
    const TARGET =
      'provider-rules: transfer target account(s) not found among open YNAB accounts: max ' +
      'transferRules → "Max - 7101 (A)". Fix the name in config/provider-rules.json, or rename ' +
      'the account in YNAB.';
    const { runner, emit, done } = makeManualRunner();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'a', name: 'Max - 7101' }),
          item({ acct: 'b', name: 'Max - 7102' }),
          item({ acct: 'c', name: 'Cal - 7103' }),
        ]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit(
      [
        { ...statusFor('error'), error: TARGET, errorType: 'config' },
        { ...statusFor('error'), error: TARGET, errorType: 'config' },
        { ...statusFor('done'), neu: 2, pending: 0 },
      ],
      100
    );
    done();

    const panel = screen.getByRole('alert', { name: /fix the configuration/i });
    expect(panel).toHaveTextContent(
      'Fix the configuration for these accounts, then sync them again.'
    );
    expect(panel).toHaveTextContent(`Max - 7101, Max - 7102: ${TARGET}`);
    expect(screen.getByText('Sync complete')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Review/ })).toBeInTheDocument();
  });

  it('a job-level credentials error keeps its own banner, never the configuration panel', () => {
    const { runner, snap, done } = makeManualRunner();
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />
    );
    const message = 'credentials not loaded — unlock 1Password and retry';
    snap({
      statuses: [{ ...statusFor('error'), error: message, errorType: 'auth' }],
      overall: 100,
      jobError: { type: 'auth', message },
    });
    done();

    expect(screen.getByRole('alert')).toHaveTextContent(`Nothing was synced. ${message}`);
    expect(screen.queryByRole('alert', { name: /fix the configuration/i })).toBeNull();
    expect(screen.getByText('Sync could not start')).toBeInTheDocument();
  });
});

// DECISIONS #154: a failed account can be synced again from this screen, once the job is over.
describe('SyncProgress — Retry a failed account', () => {
  const SIGN_IN_FAILED: AccountStatus = {
    ...statusFor('error'),
    error: 'Sign-in failed — check the saved password.',
    errorType: 'auth',
  };

  /** Finish the first job with these rows. */
  function finishFirst(starts: Array<{ handlers: SyncRunnerHandlers }>, statuses: AccountStatus[]) {
    act(() => {
      itemAt(starts, 0).handlers.onProgress({ statuses, overall: 100 });
      itemAt(starts, 0).handlers.onDone();
    });
  }

  it('re-runs ONLY the failed account, keeps the others, and counts its work in the Review CTA', () => {
    const { runner, starts } = recordingRunner();
    const onComplete = vi.fn();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'b', name: 'Acct B' }),
          item({ acct: 'h', name: 'Checking - Bank', provider: 'hapoalim' }),
        ]}
        onComplete={onComplete}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    finishFirst(starts, [{ ...statusFor('done'), neu: 2, pending: 0 }, SIGN_IN_FAILED]);
    expect(screen.getByText('Sync complete')).toBeInTheDocument();
    // One failed row: its own button, and no "Retry failed (N)" beside the CTA.
    expect(screen.queryByRole('button', { name: /retry failed/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry Checking - Bank' }));

    expect(starts).toHaveLength(2);
    expect(starts[1]?.plan.map((p) => p.acct)).toEqual(['h']);
    expect(screen.queryByText('Sync complete')).toBeNull();
    expect(screen.queryByText(SIGN_IN_FAILED.error ?? '')).toBeNull();
    // Acct B's first-run result stays on screen while the retry runs.
    expect(screen.getByText('2 new')).toBeInTheDocument();

    act(() => {
      itemAt(starts, 1).handlers.onProgress({
        statuses: [{ ...statusFor('done'), neu: 1, pending: 3 }],
        overall: 100,
      });
      itemAt(starts, 1).handlers.onDone();
    });
    fireEvent.click(screen.getByRole('button', { name: /review 6 transactions/i }));
    expect(onComplete).toHaveBeenCalledWith(['b', 'h']);
  });

  it('offers no retry while another account is still syncing', () => {
    const { runner, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'h', name: 'Checking - Bank' }), item({ acct: 'b', name: 'Acct B' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit([SIGN_IN_FAILED, statusFor('fetch')]);

    expect(screen.queryByRole('button', { name: /^retry/i })).toBeNull();
  });

  it('offers no retry for a block, a configuration error or an expired OneZero token', () => {
    const { runner, emit, done } = makeManualRunner();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'i', name: 'Isracard - 7109', provider: 'isracard' }),
          item({ acct: 'm', name: 'Max - 7101' }),
          item({ acct: 'oz', name: 'One Zero Checking', provider: 'onezero' }),
        ]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    emit(
      [
        { ...statusFor('error'), error: 'HTTP 429', errorType: 'blocked' },
        { ...statusFor('error'), error: 'a rule targets a closed card', errorType: 'config' },
        { ...statusFor('error'), error: 'login failed', errorType: 'tokenExpired' },
      ],
      100
    );
    done();

    expect(screen.getByText('No account synced')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^retry/i })).toBeNull();
    // The OneZero row keeps its own way back.
    expect(screen.getByRole('button', { name: /refresh token/i })).toBeInTheDocument();
  });

  it('with two failed accounts, "Retry failed (2)" re-runs both and leaves the blocked one alone', () => {
    const { runner, starts } = recordingRunner();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'h', name: 'Checking - Bank', provider: 'hapoalim' }),
          item({ acct: 'i', name: 'Isracard - 7109', provider: 'isracard' }),
          item({ acct: 'c', name: 'Visa - 7103', provider: 'cal' }),
        ]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    finishFirst(starts, [
      SIGN_IN_FAILED,
      { ...statusFor('error'), error: 'HTTP 429', errorType: 'blocked' },
      { ...statusFor('error'), error: 'socket hang up', errorType: 'network' },
    ]);
    // Every account failed: the retry sits beside "Back to dashboard".
    expect(screen.getByText('No account synced')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to dashboard' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry failed (2)' }));

    expect(starts).toHaveLength(2);
    expect(starts[1]?.plan.map((p) => p.acct)).toEqual(['h', 'c']);
    expect(screen.queryByText('No account synced')).toBeNull();
    // The blocked row keeps its first-run chip.
    expect(screen.getByText('Blocked or rate-limited')).toBeInTheDocument();
  });

  it('a retry that fails again offers its Retry once more', () => {
    const { runner, starts } = recordingRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'b', name: 'Acct B' }), item({ acct: 'h', name: 'Checking - Bank' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    finishFirst(starts, [statusFor('done'), SIGN_IN_FAILED]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry Checking - Bank' }));
    act(() => {
      itemAt(starts, 1).handlers.onProgress({ statuses: [SIGN_IN_FAILED], overall: 100 });
      itemAt(starts, 1).handlers.onDone();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Retry Checking - Bank' }));
    expect(starts).toHaveLength(3);
    expect(starts[2]?.plan.map((p) => p.acct)).toEqual(['h']);
  });

  it('offers no per-account retry after the job itself failed or could not start', () => {
    const { runner, snap, done, fail, emit } = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'h', name: 'Checking - Bank' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    const message = 'credentials not loaded — unlock 1Password and retry';
    snap({
      statuses: [{ ...statusFor('error'), error: message, errorType: 'auth' }],
      overall: 100,
      jobError: { type: 'auth', message },
    });
    done();
    expect(screen.queryByRole('button', { name: /^retry/i })).toBeNull();

    emit([SIGN_IN_FAILED], 100);
    fail('The sync server stopped responding.');
    expect(screen.queryByRole('button', { name: /^retry/i })).toBeNull();
  });

  it('marks a partly synced account "Partly synced" with missing dates, retries only missing windows, and offers no retry on blocked/config/tokenExpired', () => {
    const { runner, starts } = recordingRunner();
    const onComplete = vi.fn();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'a1', name: 'Max - 7101' }),
          item({ acct: 'a2', name: 'Isracard - 8102', provider: 'isracard' }),
        ]}
        onComplete={onComplete}
        onCancel={vi.fn()}
        runner={runner}
      />
    );

    const missing = [{ start: '2026-03-01', end: '2026-06-30' }];
    finishFirst(starts, [
      {
        ...statusFor('error'),
        fetched: 5,
        matched: 2,
        neu: 3,
        pending: 0,
        error: 'Request timed out',
        errorType: 'network',
        missingWindows: missing,
      },
      {
        ...statusFor('error'),
        fetched: 2,
        matched: 0,
        neu: 2,
        pending: 0,
        error: 'HTTP 429',
        errorType: 'blocked',
        missingWindows: [{ start: '2026-04-01', end: '2026-06-30' }],
      },
    ]);

    expect(
      screen.getByText(/Partly synced · missing 2026-03-01\.\.2026-06-30/)
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Partly synced · missing 2026-04-01\.\.2026-06-30/)
    ).toBeInTheDocument();
    expect(screen.queryByText('No account synced')).toBeNull();
    // Both partly synced accounts have new rows, so Review CTA is offered.
    expect(screen.getByRole('button', { name: /Review 5 transactions/i })).toBeInTheDocument();

    // Only the network-failed account gets a Retry button; blocked gets none.
    expect(screen.getByRole('button', { name: 'Retry Max - 7101' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry Isracard - 8102' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry Max - 7101' }));
    expect(starts).toHaveLength(2);
    expect(starts[1]?.plan).toEqual([expect.objectContaining({ acct: 'a1', windows: missing })]);
  });
});

describe('SyncProgress — a partly synced account and what failed', () => {
  it('shows the missing dates and the failure details, whose Retry fetches only those dates', () => {
    const { runner, starts } = recordingRunner();
    render(
      <SyncProgress
        plan={[item({ name: 'Acct A' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    const missing = [{ start: '2025-10-02', end: '2026-02-01' }];
    act(() => {
      itemAt(starts, 0).handlers.onProgress({
        statuses: [
          {
            ...statusFor('error'),
            error: 'Request timed out',
            errorType: 'network',
            missingWindows: missing,
            jobId: 'job-1234',
          },
        ],
        overall: 100,
      });
      itemAt(starts, 0).handlers.onDone();
    });

    expect(screen.getByText('Partly synced · missing 2025-10-02..2026-02-01')).toBeInTheDocument();
    const details = screen.getByRole('group', { name: 'What went wrong with Acct A' });
    expect(details).toHaveTextContent('Request timed out');
    expect(details).toHaveTextContent('BANK_UNREACHABLE');
    const retry = screen.getByRole('button', { name: 'Retry Acct A' });
    expect(details).toContainElement(retry);
    fireEvent.click(retry);
    expect(starts[1]?.plan[0]?.windows).toEqual(missing);
  });
});

describe('SyncProgress — a re-attached retry of missing dates', () => {
  it('still names the missing dates and retries only those after it failed', () => {
    // Back on /sync, the plan is the rows the retry job runs, and the job is attached to by id.
    const manual = makeManualRunner();
    const start = vi.spyOn(manual.runner, 'start');
    const windows = [{ start: '2025-10-02', end: '2026-02-01' }];
    render(
      <SyncProgress
        plan={[item({ windows, priorSessionId: 'prior' })]}
        attachJobId="job-1"
        runner={manual.runner}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    manual.emit([{ ...statusFor('error'), errorType: 'network' }], 100);
    manual.done();

    expect(screen.getByText('Partly synced · missing 2025-10-02..2026-02-01')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Retry/ }));
    expect(start.mock.lastCall?.[0]).toMatchObject([{ windows, priorSessionId: 'prior' }]);
  });
});

describe('SyncProgress — a retry of missing dates that could not start', () => {
  it('is a failure, not "Done"', () => {
    const manual = makeManualRunner();
    const message = 'credentials not loaded';
    render(
      <SyncProgress
        plan={[item({ windows: [{ start: '2025-10-02', end: '2026-02-01' }] })]}
        runner={manual.runner}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    manual.snap({
      statuses: [{ ...statusFor('error'), error: message, errorType: 'auth' }],
      overall: 100,
      jobError: { type: 'auth', message },
    });
    manual.done();

    expect(screen.getByText(/^Failed$/)).toBeInTheDocument();
    expect(screen.queryByText(/^Done$/)).toBeNull();
  });
});

describe('SyncProgress — a retry that could not start, after rows were saved', () => {
  const message = 'credentials not loaded';
  const failed = { ...statusFor('error'), error: 'x', errorType: 'network' as const };
  const notStarted = {
    statuses: [{ ...statusFor('error'), error: message, errorType: 'auth' as const }],
    overall: 100,
    jobError: { type: 'auth' as const, message },
  };

  it.each([
    ['another account synced', [{ ...statusFor('done'), neu: 5 }, failed], 5],
    [
      'the account itself was partly synced',
      [
        failed,
        {
          ...failed,
          neu: 3,
          sessionId: 'prior',
          missingWindows: [{ start: '2025-10-02', end: '2026-02-01' }],
        },
      ],
      3,
    ],
  ])('still leads to the review when %s', (_what, first: AccountStatus[], rows) => {
    const { runner, starts } = recordingRunner();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'a', name: 'Acct A', neu: 0, pending: 0 }),
          item({ acct: 'b', name: 'Acct B', neu: 0, pending: 0 }),
        ]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    act(() => {
      itemAt(starts, 0).handlers.onProgress({ statuses: first, overall: 100 });
      itemAt(starts, 0).handlers.onDone();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Retry Acct B' }));
    act(() => {
      itemAt(starts, 1).handlers.onProgress(notStarted);
      itemAt(starts, 1).handlers.onDone();
    });

    expect(screen.getByRole('button', { name: `Review ${rows} transactions` })).toBeInTheDocument();
  });
});

describe('SyncProgress — a retry that is out of date', () => {
  it('offers no retry and no saved counts, and links to the review', () => {
    const { runner, starts } = recordingRunner();
    render(
      <SyncProgress
        plan={[item({ neu: 0, pending: 0 })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    const first: AccountStatus[] = [
      {
        ...statusFor('error'),
        errorType: 'network',
        neu: 3,
        pending: 1,
        sessionId: 'prior',
        missingWindows: [{ start: '2025-10-02', end: '2026-02-01' }],
      },
    ];
    act(() => {
      itemAt(starts, 0).handlers.onProgress({ statuses: first, overall: 100 });
      itemAt(starts, 0).handlers.onDone();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Retry Acct A' }));
    act(() => {
      itemAt(starts, 1).handlers.onProgress({
        statuses: [{ ...statusFor('error'), errorType: 'stale', error: 'A newer sync' }],
        overall: 100,
      });
      itemAt(starts, 1).handlers.onDone();
    });

    expect(screen.queryByRole('button', { name: /^Retry/ })).toBeNull();
    expect(screen.queryByText(/Partly synced/)).toBeNull();
    expect(screen.queryByText('3 new')).toBeNull();
    expect(screen.getByRole('link', { name: 'Open review' })).toHaveAttribute('href', '/review');
  });
});

describe('SyncProgress — a balance check (kind: check)', () => {
  const NO_BANK = { phase: 'error', stepIdx: SYNC_STEPS.length, fetched: 0 } as const;

  it('titles itself "Checking balances" and has no import counts', () => {
    render(
      <SyncProgress
        plan={[item()]}
        kind="check"
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={queuedRunner}
      />
    );
    expect(screen.getByText('Checking balances')).toBeInTheDocument();
    expect(screen.queryByText('Syncing')).toBeNull();
    expect(screen.queryByText('To update')).toBeNull();
    expect(screen.getByRole('button', { name: /cancel check/i })).toBeInTheDocument();
  });

  it('uses check wording, not sync wording, for the hero and a row with no message', () => {
    const { runner, starts } = recordingRunner();
    render(
      <SyncProgress
        plan={[item()]}
        kind="check"
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    act(() => {
      itemAt(starts, 0).handlers.onProgress({ statuses: [{ ...NO_BANK }], overall: 100 });
      itemAt(starts, 0).handlers.onDone();
    });
    expect(screen.getByRole('group', { name: /what went wrong/i })).toHaveTextContent(
      'Check failed'
    );
    expect(screen.queryByText(/sync/i)).toBeNull();
  });

  it('says "Check complete" in the hero once a check finishes', () => {
    render(
      <SyncProgress
        plan={[item()]}
        kind="check"
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={doneRunner}
      />
    );
    expect(screen.getAllByText('Check complete')).toHaveLength(2); // the hero label and the line
  });

  it('links a finished row to its reconcile page, never to Review', () => {
    const onComplete = vi.fn();
    render(
      <SyncProgress
        plan={[item({ acct: 'acct 1', neu: 4, pending: 2 })]}
        kind="check"
        onComplete={onComplete}
        onCancel={vi.fn()}
        runner={doneRunner}
      />
    );
    expect(screen.getByRole('link', { name: /details/i })).toHaveAttribute(
      'href',
      '/reconcile/acct%201'
    );
    expect(screen.queryByText(/Review \d+ transactions/)).toBeNull();
    // The plan's seeded review counts never make a check "have work".
    fireEvent.click(screen.getByRole('button', { name: /back to dashboard/i }));
    expect(onComplete).toHaveBeenCalledWith([]);
  });

  it('shows a config refusal (an account with a waiting session) as a configuration problem', () => {
    const { runner, starts } = recordingRunner();
    render(
      <SyncProgress
        plan={[item()]}
        kind="check"
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    act(() => {
      itemAt(starts, 0).handlers.onProgress({
        statuses: [{ ...NO_BANK, error: 'Finish the review first.', errorType: 'config' }],
        overall: 100,
      });
      itemAt(starts, 0).handlers.onDone();
    });
    // In the configuration panel, and under the account.
    expect(screen.getAllByText('Finish the review first.')).toHaveLength(2);
    expect(
      screen.getByText(/Fix the configuration for these accounts, then check them again\./)
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it('Retry starts the same runner again for the failed account only', () => {
    const { runner, starts } = recordingRunner();
    render(
      <SyncProgress
        plan={[item({ acct: 'a', name: 'Acct A' }), item({ acct: 'b', name: 'Acct B' })]}
        kind="check"
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    act(() => {
      itemAt(starts, 0).handlers.onProgress({
        statuses: [statusFor('done'), { ...NO_BANK, error: 'Sign-in failed', errorType: 'auth' }],
        overall: 100,
      });
      itemAt(starts, 0).handlers.onDone();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Retry Acct B' }));
    expect(starts).toHaveLength(2);
    expect(starts[1]?.plan.map((p) => p.acct)).toEqual(['b']);
  });

  it('keeps missingWindows, saved counts, priorSessionId, and the Review CTA when a retry fails completely on a zero-count plan', () => {
    const { runner, starts } = recordingRunner();
    const onComplete = vi.fn();
    render(
      <SyncProgress
        plan={[item({ acct: 'a', name: 'Acct A', neu: 0, pending: 0, matched: 0, fetched: 0 })]}
        onComplete={onComplete}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    const missing = [{ start: '2025-10-02', end: '2026-02-01' }];
    act(() => {
      itemAt(starts, 0).handlers.onProgress({
        statuses: [
          {
            ...NO_BANK,
            error: 'Request timed out',
            errorType: 'network',
            missingWindows: missing,
            sessionId: 'sess-partial-1',
            neu: 2,
            pending: 0,
            matched: 1,
            fetched: 3,
          },
        ],
        overall: 100,
      });
      itemAt(starts, 0).handlers.onDone();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Retry Acct A' }));
    expect(starts[1]?.plan[0]?.windows).toEqual(missing);
    expect(starts[1]?.plan[0]?.priorSessionId).toBe('sess-partial-1');

    // Retry fails completely without emitting missingWindows or counts:
    act(() => {
      itemAt(starts, 1).handlers.onProgress({
        statuses: [{ ...NO_BANK, error: 'Request timed out again', errorType: 'network' }],
        overall: 100,
      });
      itemAt(starts, 1).handlers.onDone();
    });

    expect(screen.getByText('Partly synced · missing 2025-10-02..2026-02-01')).toBeInTheDocument();
    const reviewBtn = screen.getByRole('button', { name: /Review 2 transactions/i });
    fireEvent.click(reviewBtn);
    expect(onComplete).toHaveBeenCalledWith(['a']);

    fireEvent.click(screen.getByRole('button', { name: 'Retry Acct A' }));
    expect(starts).toHaveLength(3);
    expect(starts[2]?.plan[0]?.windows).toEqual(missing);
    expect(starts[2]?.plan[0]?.priorSessionId).toBe('sess-partial-1');
  });

  it('offers no Retry on a partly synced account for a blocked, config or expired-token failure', () => {
    const { runner, starts } = recordingRunner();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'a', name: 'Blocked Acct' }),
          item({ acct: 'b', name: 'Config Acct' }),
          item({ acct: 'c', name: 'Token Acct', provider: 'onezero' }),
        ]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    const missingWindows = [{ start: '2025-10-02', end: '2026-02-01' }];
    act(() => {
      itemAt(starts, 0).handlers.onProgress({
        statuses: [
          { ...NO_BANK, error: '429', errorType: 'blocked', missingWindows },
          { ...NO_BANK, error: 'Bad rule', errorType: 'config', missingWindows },
          { ...NO_BANK, error: 'Token expired', errorType: 'tokenExpired', missingWindows },
        ],
        overall: 100,
      });
      itemAt(starts, 0).handlers.onDone();
    });

    expect(screen.getAllByText('Partly synced · missing 2025-10-02..2026-02-01')).toHaveLength(3);
    expect(screen.queryByRole('button', { name: /^retry/i })).toBeNull();
  });

  it('shows the error-type label beside "Partly synced" for blocked, config and auth failures', () => {
    const { runner, starts } = recordingRunner();
    render(
      <SyncProgress
        plan={[
          item({ acct: 'a', name: 'Blocked Acct' }),
          item({ acct: 'b', name: 'Config Acct' }),
          item({ acct: 'c', name: 'Auth Acct' }),
        ]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={runner}
      />
    );
    const missing = [{ start: '2025-10-02', end: '2026-02-01' }];
    act(() => {
      itemAt(starts, 0).handlers.onProgress({
        statuses: [
          { ...NO_BANK, error: '429', errorType: 'blocked', missingWindows: missing },
          { ...NO_BANK, error: 'Bad rule', errorType: 'config', missingWindows: missing },
          { ...NO_BANK, error: 'Invalid credentials', errorType: 'auth', missingWindows: missing },
        ],
        overall: 100,
      });
      itemAt(starts, 0).handlers.onDone();
    });

    expect(screen.getByText('Blocked or rate-limited')).toBeInTheDocument();
    expect(screen.getByText('Configuration error')).toBeInTheDocument();
    expect(screen.getByText('Invalid credentials')).toBeInTheDocument();
    expect(screen.getAllByText('Partly synced · missing 2025-10-02..2026-02-01')).toHaveLength(3);
  });
});

describe('SyncProgress — what a failed account says', () => {
  const TYPES = Object.keys({
    requires2FA: 0,
    auth: 0,
    blocked: 0,
    network: 0,
    tokenExpired: 0,
    config: 0,
    stale: 0,
    unknown: 0,
  } satisfies Record<SyncErrorType, 0>) as SyncErrorType[];

  function renderFailed(row: Partial<AccountStatus>) {
    const manual = makeManualRunner();
    render(
      <SyncProgress
        plan={[item({ name: 'Acct A' })]}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
        runner={manual.runner}
      />
    );
    manual.emit([{ ...statusFor('error'), ...row }], 100);
    manual.done();
    return manual;
  }

  const details = () => screen.getByRole('group', { name: 'What went wrong with Acct A' });

  it.each(TYPES)('%s: the message, a next step, the code and the reference', (errorType) => {
    const error = `The full message of a ${errorType} failure.`;
    renderFailed({ error, errorType, jobId: 'job-1234' });

    const code = accountFailureCode({ type: errorType, message: error, provider: 'max' });
    expect(details()).toHaveTextContent(error);
    expect(details()).toHaveTextContent(`What to do: ${ERROR_CODES[code].todo}`);
    expect(details()).toHaveTextContent(code);
    expect(details()).toHaveTextContent('job-1234');
  });

  it('can be reached by keyboard, with nothing hidden from a screen reader', () => {
    renderFailed({ error: 'It failed.', errorType: 'network' });

    expect(details()).toHaveAttribute('tabindex', '0');
    expect(details().closest('[aria-hidden="true"]')).toBeNull();
    expect(screen.getByText('It failed.').closest('[title]')).toBeNull();
    // The actions sit with the message.
    expect(details()).toContainElement(screen.getByRole('button', { name: 'Retry Acct A' }));
  });

  it('copies the code and the reference, and says so', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderFailed({ error: 'It failed.', errorType: 'network', jobId: 'job-1234' });

    fireEvent.click(screen.getByRole('button', { name: 'Copy code and reference for Acct A' }));

    expect(await screen.findByText('Copied')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith('BANK_UNREACHABLE, reference job-1234');
  });

  it('says when the copy did not work', async () => {
    const writeText = vi.fn(async () => Promise.reject(new Error('denied')));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderFailed({ error: 'It failed.', errorType: 'network' });

    fireEvent.click(screen.getByRole('button', { name: 'Copy code and reference for Acct A' }));

    expect(await screen.findByText('Copy failed: select the text instead')).toBeInTheDocument();
  });

  it('a job-level failure says its next step, code and reference once, in the banner', () => {
    const message = 'credentials not loaded — unlock 1Password and retry';
    const { runner, snap, done } = makeManualRunner();
    render(
      <SyncProgress plan={[item()]} onComplete={vi.fn()} onCancel={vi.fn()} runner={runner} />
    );
    snap({
      statuses: [{ ...statusFor('error'), error: message, errorType: 'auth', jobId: 'job-9' }],
      overall: 100,
      jobError: { type: 'auth', message },
      jobId: 'job-9',
    });
    done();

    const banner = screen.getByRole('alert');
    expect(banner).toHaveTextContent(`What to do: ${ERROR_CODES.JOB_FAILED.todo}`);
    expect(banner).toHaveTextContent('JOB_FAILED');
    expect(banner).toHaveTextContent('job-9');
    expect(screen.queryByRole('group', { name: /what went wrong/i })).toBeNull();
  });
});
