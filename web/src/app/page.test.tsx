// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { useJourneyStore } from '@/stores/journey-store';
import Home from './page';
import { reconcileCheck } from '@sync/test-support';
import { formatCheckLine, type NamedResult } from '../../../src/launcher/doctor';

const nav = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: nav.push }) }));
// next/link needs the app-router context to render; stub it to a plain anchor.
vi.mock('next/link', () => import('@/test-support/next-link-stub'));

describe('dashboard setup', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows a retry message without exposing a failed setup request’s details', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/setup') throw new Error('Private request details');
        return { ok: true, json: async () => ({ accounts: [], plan: [] }) };
      })
    );
    render(<Home />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Couldn’t load setup checks. Reload this page to try again.'
    );
    expect(document.body).not.toHaveTextContent('Private request details');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows doctor results with no mappings and checks 1Password only on a click', async () => {
    const checks: NamedResult[] = [
      { name: 'Chrome', status: 'ok', detail: 'Chrome starts.' },
      {
        name: 'config/accounts.json',
        status: 'problem',
        detail: 'Invalid JSON.',
        fix: 'repair the file',
      },
      { name: '1Password', status: 'warning', detail: 'Skipped.', skipped: '--no-op' },
    ];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const clicked = new Headers(init?.headers).get('X-Check-1Password') === '1';
      const results = clicked
        ? [{ name: '1Password', status: 'ok', detail: 'Signed in.' }]
        : checks;
      return {
        ok: true,
        json: async () => (url === '/api/setup' ? { results } : { accounts: [], plan: [] }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<Home />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Setup' })).toBeInTheDocument();
    expect(await screen.findByText(/Chrome starts/)).toBeInTheDocument();
    expect(Array.from(container.querySelectorAll('ul > li'), (row) => row.textContent)).toEqual(
      checks.map((check) => formatCheckLine(check.name, check).replace(/\s+/g, ' '))
    );
    expect(document.body).toHaveTextContent('Map accounts');
    expect(document.body).toHaveTextContent('Choose logins');
    expect(document.body).toHaveTextContent(/reads each login item in full/i);
    expect(document.body).toHaveTextContent(
      /discards field values without printing or logging them/i
    );
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/dashboard', '/api/setup']);
    fireEvent.click(screen.getByRole('button', { name: 'Check 1Password' }));
    await waitFor(() => expect(document.body).toHaveTextContent('ok 1Password: Signed in.'));
    expect(screen.getByText(/Chrome starts/)).toBeInTheDocument();
    expect(screen.queryByText(/Skipped/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Sync sessions' })).toHaveAttribute(
      'href',
      '/sessions'
    );
  });
});

afterEach(() => cleanup());

describe('dashboard page — a config/accounts.json that is missing or cannot be used (DECISIONS #122)', () => {
  const stubDashboard = (body: Record<string, unknown>): void => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({
        ok: true,
        json: () =>
          Promise.resolve(
            url === '/api/setup'
              ? {
                  results:
                    body.configStatus === 'missing'
                      ? [
                          {
                            name: 'config/accounts.json',
                            status: 'warning',
                            detail:
                              'not there. Copy config/accounts.example.json to config/accounts.json.',
                          },
                        ]
                      : [{ name: 'Node.js', status: 'ok', detail: 'Ready.' }],
                }
              : { accounts: [], plan: [], budgetName: 'YNAB', ...body }
          ),
      }))
    );
  };
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('missing: names the file and the example to copy, and keeps the page', async () => {
    stubDashboard({
      configStatus: 'missing',
      configFiles: [
        {
          file: 'config/accounts.json',
          status: 'missing',
          advice:
            'No accounts are set up. Copy config/accounts.example.json to config/accounts.json and fill in your YNAB account ids.',
        },
      ],
    });
    render(<Home />);

    expect(await screen.findByRole('heading', { level: 1, name: 'Setup' })).toBeInTheDocument();
    expect(await screen.findByText(/Copy config\/accounts.example.json/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('link', { name: 'Sync sessions' })).toHaveAttribute(
      'href',
      '/sessions'
    );
  });

  it('invalid: Setup keeps the reason and fix for the file', async () => {
    stubDashboard({
      configStatus: 'invalid',
      configReason: 'is not valid JSON at line 3, column 14: unexpected character',
      configFiles: [
        {
          file: 'config/accounts.json',
          status: 'invalid',
          reason: 'is not valid JSON at line 3, column 14: unexpected character',
          advice:
            'Edit config/accounts.json to fix it; config/accounts.example.json shows the format.',
        },
      ],
    });
    render(<Home />);

    expect(await screen.findByRole('heading', { level: 1, name: 'Setup' })).toBeInTheDocument();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(
      'config/accounts.json is not valid JSON at line 3, column 14: unexpected character.'
    );
    expect(alert).toHaveTextContent(
      'Edit config/accounts.json to fix it; config/accounts.example.json shows the format. Then reload this page.'
    );
    expect(screen.getByRole('link', { name: 'Sync sessions' })).toHaveAttribute(
      'href',
      '/sessions'
    );
  });
});

describe('dashboard page — per-account Sync', () => {
  beforeEach(() => {
    useJourneyStore.setState({ plan: [], syncScope: [] });
    nav.push.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: () =>
          Promise.resolve({
            results: [{ name: 'Node.js', status: 'ok', detail: 'Ready.' }],
            accounts: [
              {
                id: 'acct-1',
                name: 'Max',
                provider: 'max',
                kind: 'card',
                owner: 'Shared',
                lastSync: 'never',
                state: 'stale',
                pending: 0,
              },
            ],
            // The plan lacks the account: /sync used to be launched with [] and bounce home silently.
            plan: [],
            budgetName: 'YNAB',
          }),
      }))
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('opens setup from a populated dashboard and returns to the account list', async () => {
    render(<Home />);
    const setup = await screen.findByRole('button', { name: 'Setup' });
    expect(screen.queryByRole('heading', { name: 'Setup' })).toBeNull();
    fireEvent.click(setup);
    fireEvent.click(await screen.findByRole('button', { name: 'Back to dashboard' }));
    expect(await screen.findByRole('button', { name: 'Sync this account' })).toBeInTheDocument();
  });

  it('launches a one-item plan derived from the account even when the dashboard plan lacks it', async () => {
    render(<Home />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sync this account' }));

    expect(useJourneyStore.getState().plan).toEqual([
      { acct: 'acct-1', name: 'Max', provider: 'max', fetched: 0, matched: 0, neu: 0, pending: 0 },
    ]);
    expect(useJourneyStore.getState().syncScope).toEqual(['acct-1']);
    expect(nav.push).toHaveBeenCalledWith('/sync');
  });
});

describe('dashboard page — the review notices an import or a close left (DECISIONS #134)', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: () =>
          Promise.resolve({
            accounts: [
              {
                id: 'acct-7102',
                name: 'Visa - 7102',
                provider: 'cal',
                kind: 'card',
                owner: 'Sam',
                lastSync: 'never',
                state: 'review',
                pending: 1,
              },
            ],
            plan: [],
            budgetName: 'YNAB',
          }),
      }))
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useJourneyStore.setState({ reviewNotices: [] });
  });

  it('shows a review the import could not finish, where the person lands after it', async () => {
    useJourneyStore.getState().addReviewNotices([
      {
        kind: 'close-failed',
        sessionId: 'sB',
        accountName: 'Visa - 7102',
        message: 'Failed to close session',
      },
    ]);

    render(<Home />);

    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent('A review could not be finished');
    expect(notice).toHaveTextContent('the review of Visa - 7102 could not be finished');
  });
});

describe('dashboard page — balance checks', () => {
  const dash = {
    accounts: [
      {
        id: 'acct-1',
        name: 'Max',
        provider: 'max',
        kind: 'card',
        owner: 'Shared',
        lastSync: 'never',
        state: 'stale',
        pending: 0,
      },
    ],
    plan: [],
    budgetName: 'YNAB',
  };

  const view = (over: Record<string, unknown> = {}) => ({
    ynabAccountId: 'acct-1',
    ynabAccountName: 'Max',
    provider: 'max',
    state: 'matches',
    differenceMilli: 0,
    liveClearedMilli: 0,
    lastReconciledAt: null,
    reconciledAt: null,
    billingDate: null,
    bill: null,
    billCandidates: [],
    laterBillCleared: 0,
    laterBillReconciled: 0,
    reconcileCount: 0,
    paymentsNotCleared: 0,
    check: null,
    ...over,
  });

  /** One fetch stub that answers each URL: the dashboard and the reconcile route. */
  const stubRoutes = (reconcile: { status: number; body: unknown }) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/reconcile'
          ? {
              ok: reconcile.status < 300,
              status: reconcile.status,
              json: () => Promise.resolve(reconcile.body),
            }
          : { ok: true, status: 200, json: () => Promise.resolve(dash) }
      )
    );

  beforeEach(() => {
    useJourneyStore.setState({ plan: [], syncScope: [] });
    nav.push.mockClear();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows each account its chip from GET /api/reconcile', async () => {
    stubRoutes({
      status: 200,
      body: {
        accounts: [view({ state: 'mismatch', differenceMilli: 412_360 })],
      },
    });
    render(<Home />);
    expect(await screen.findByText('Off by ₪412.36')).toBeInTheDocument();
  });

  it('tells a bill that waits for a payment to be cleared on its chip', async () => {
    const BILL = { billingDate: '2026-12-12', amountMilli: 1_000, upToMilli: -1_050 };
    stubRoutes({
      status: 200,
      body: {
        accounts: [
          view({
            provider: 'isracard',
            billingDate: BILL.billingDate,
            bill: BILL,
            billCandidates: [{ ...BILL, pendingPaymentsMilli: 50 }],
            check: reconcileCheck({
              basis: 'bill',
              providerBalanceMilli: null,
              bill: BILL,
              paymentsToClear: [{ id: 'p1', date: '2026-12-01', amountMilli: 50, payee: 'Bank' }],
            }),
          }),
        ],
      },
    });
    render(<Home />);
    expect(
      await screen.findByText('Matches the 12 Dec bill once its payment is cleared')
    ).toBeInTheDocument();
  });

  it('"Check balances" launches a check plan and opens /sync?kind=check', async () => {
    stubRoutes({ status: 200, body: { accounts: [] } });
    render(<Home />);
    const button = await screen.findByRole('button', { name: 'Check balances' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(useJourneyStore.getState().syncScope).toEqual(['acct-1']);
    expect(nav.push).toHaveBeenCalledWith('/sync?kind=check');
  });

  it('coming back to the dashboard reuses a check from today instead of offering a first one', async () => {
    const checkedAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    stubRoutes({
      status: 200,
      body: { accounts: [view({ check: reconcileCheck({ checkedAt }) })] },
    });
    render(<Home />);
    expect(await screen.findByRole('button', { name: 'Check again' })).toBeEnabled();
    expect(screen.getByText(/^Balances read by a check or a sync/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check balances' })).toBeNull();
    expect(nav.push).not.toHaveBeenCalled();
  });

  it('holds the check button until the saved results are read', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const pending = new Promise((resolve) => {
      answer = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url === '/api/reconcile'
          ? pending
          : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(dash) })
      )
    );
    render(<Home />);
    const button = await screen.findByRole('button', { name: 'Check balances' });
    expect(button).toBeDisabled();
    // Even a failed read frees it: a check is then the only way to know.
    answer({ ok: false, status: 500, json: () => Promise.resolve({ error: 'boom' }) });
    await waitFor(() => expect(button).toBeEnabled());
  });

  it('a 409 shows its message and no chips, and the dashboard still loads', async () => {
    // The body carries a chip too: a refusal's accounts are never shown.
    stubRoutes({
      status: 409,
      body: {
        error: 'config/accounts.json cannot be used: fix it',
        accounts: [view({ state: 'mismatch', differenceMilli: 5_000 })],
      },
    });
    render(<Home />);
    expect(
      await screen.findByText(/config\/accounts\.json cannot be used: fix it/)
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check balances' })).toBeInTheDocument();
    expect(screen.queryByText(/^Off by/)).toBeNull();
  });

  it('any other failure of the reconcile route leaves the dashboard without chips and without noise', async () => {
    stubRoutes({
      status: 500,
      body: { error: 'boom', accounts: [view({ state: 'mismatch', differenceMilli: 5_000 })] },
    });
    render(<Home />);
    expect(await screen.findByRole('button', { name: 'Check balances' })).toBeInTheDocument();
    expect(screen.queryByText('boom')).toBeNull();
    expect(screen.queryByText(/^Off by/)).toBeNull();
  });

  it('drops a view of the wrong shape instead of showing a chip for it', async () => {
    stubRoutes({
      status: 200,
      body: { accounts: [view({ state: 'bogus' }), view({ ynabAccountId: 7 })] },
    });
    render(<Home />);
    expect(await screen.findByRole('button', { name: 'Check balances' })).toBeInTheDocument();
    expect(screen.queryByText('Matches')).toBeNull();
  });
});

describe('dashboard page — a sync already running', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useJourneyStore.getState().setRunning(null);
    useJourneyStore.getState().clearSync();
  });

  it('Sync all shows the running job and launches no other', async () => {
    const account = { id: 'a', name: 'Acct A', provider: 'max', kind: 'card', owner: 'Alex' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: () =>
          Promise.resolve({
            accounts: [{ ...account, state: 'stale', pending: 0, lastSync: 'never' }],
            plan: [],
            budgetName: 'YNAB',
          }),
      }))
    );
    useJourneyStore.getState().setRunning({
      job: {
        jobId: 'j1',
        status: 'running',
        accounts: [{ accountId: 'b', provider: 'max', phase: 'fetch', fetched: 0 }],
      },
    });
    render(<Home />);

    fireEvent.click(await screen.findByRole('button', { name: /sync all accounts/i }));

    expect(nav.push).toHaveBeenCalledWith('/sync');
    expect(useJourneyStore.getState().job).toMatchObject({ id: 'j1' });
  });
});

describe('dashboard page — a job that ends while it is open', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useJourneyStore.getState().setRunning(null);
  });

  it('reads the dashboard again', async () => {
    const fetcher = vi.fn(async (_url: string) => ({
      ok: true,
      json: () => Promise.resolve({ accounts: [], plan: [], budgetName: 'YNAB' }),
    }));
    vi.stubGlobal('fetch', fetcher);
    const reads = () => fetcher.mock.calls.filter(([url]) => url === '/api/dashboard').length;
    useJourneyStore
      .getState()
      .setRunning({ job: { jobId: 'j1', status: 'running', accounts: [] } });
    render(<Home />);
    await waitFor(() => expect(reads()).toBe(1));

    act(() => useJourneyStore.getState().setRunning(null));

    await waitFor(() => expect(reads()).toBe(2));
  });
});
