// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { render, screen, cleanup, fireEvent, within, waitFor } from '@testing-library/react';
import { Dashboard, ownerHues } from './dashboard';
import type { ReconcileChipData } from '@/components/reconcile/reconcile-chip';
import type { ReconcileAllView } from './reconcile-all';
import { buildDashboardAccounts, type DashAccount } from '@sync/dashboard-view';
import { itemAt, reconcileCheck, sessionSummary } from '@sync/test-support';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// next/link needs the app-router context to render; stub it to a plain anchor.
vi.mock('next/link', () => import('@/test-support/next-link-stub'));

function acct(over: Partial<DashAccount> = {}): DashAccount {
  return {
    id: 'id',
    name: 'Acct',
    provider: 'max',
    kind: 'card',
    owner: 'Shared',
    lastSync: '1 hour ago',
    state: 'fresh',
    pending: 0,
    ...over,
  };
}

function renderDash(accounts: DashAccount[], months = 1) {
  const props = {
    onSyncAll: vi.fn(),
    onReviewAll: vi.fn(),
    onReview: vi.fn(),
    onSyncOne: vi.fn(),
    onMonthsChange: vi.fn(),
  };
  render(<Dashboard accounts={accounts} budgetName="My Budget" months={months} {...props} />);
  return props;
}

const MIXED: DashAccount[] = [
  acct({ id: 'r', name: 'Visa Review', kind: 'card', owner: 'Alex', state: 'review', pending: 5 }),
  acct({
    id: 'f',
    name: 'Poalim Fresh',
    provider: 'hapoalim',
    kind: 'bank',
    owner: 'Shared',
    state: 'fresh',
  }),
];

describe('ownerHues', () => {
  it('gives owners palette hues in order of first appearance, skipping Shared', () => {
    const hues = ownerHues(['Shared', 'Dana', 'Noa', 'Dana']);
    expect([...hues.keys()]).toEqual(['Dana', 'Noa']);
    expect(hues.get('Dana')).not.toBe(hues.get('Noa'));
    expect(hues.has('Shared')).toBe(false);
  });

  it('is deterministic for the same order, whatever the names are', () => {
    expect(ownerHues(['A', 'B'])).toEqual(ownerHues(['A', 'B']));
    expect(ownerHues(['A', 'B']).get('A')).toBe(ownerHues(['X', 'Y']).get('X'));
  });
});

describe('Dashboard', () => {
  it('colours two owners differently, whatever their names', () => {
    renderDash([
      acct({ id: '1', owner: 'Dana' }),
      acct({ id: '2', owner: 'Noa' }),
      acct({ id: '3', owner: 'Dana' }),
    ]);
    const [dana1, dana2] = screen.getAllByText('Dana');
    const [noa] = screen.getAllByText('Noa');
    expect(dana1?.style.background).toBe(dana2?.style.background);
    expect(dana1?.style.background).not.toBe(noa?.style.background);
  });

  describe('the greeting follows the local time of day', () => {
    afterEach(() => vi.useRealTimers());
    const label = () => document.querySelector('.uppercase')?.textContent;

    it.each<[number, string]>([
      [8, 'Good morning'],
      [14, 'Good afternoon'],
      [22, 'Good evening'],
    ])('at %i:00 it says "%s"', (hour, expected) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 10, 29, hour, 0));
      renderDash(MIXED);
      expect(label()).toBe(expected);
    });

    it('renders neutral text on the server, so hydration has nothing to mismatch', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 10, 29, 8, 0));
      const html = renderToString(
        <Dashboard
          accounts={MIXED}
          budgetName="My Budget"
          months={1}
          onSyncAll={vi.fn()}
          onReviewAll={vi.fn()}
          onReview={vi.fn()}
          onSyncOne={vi.fn()}
          onMonthsChange={vi.fn()}
        />
      );
      expect(html).toContain('>Hello<');
      expect(html).not.toContain('Good ');
    });
  });

  it('shows the pending total in the hero', () => {
    renderDash(MIXED);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('5 transactions');
  });

  it('collapses the hero when nothing is pending', () => {
    renderDash([acct({ state: 'fresh', pending: 0 })]);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent("Everything's in sync");
  });

  describe('the headline agrees with the summary tiles', () => {
    const NOW = Date.parse('2026-06-01T12:00:00.000Z');
    const mapping = (id: string, provider: string) => ({
      ynabAccountId: id,
      ynabAccountName: `Card ${id}`,
      provider,
    });
    /** A finished sync of `id`, `hoursAgo` before NOW, with nothing left to review. */
    const finished = (id: string, hoursAgo: number) =>
      sessionSummary({
        id: `sess-${id}`,
        ynabAccountId: id,
        ynabAccountName: `Card ${id}`,
        status: 'imported',
        createdAt: new Date(NOW - hoursAgo * 3_600_000).toISOString(),
      });
    /** The tile's number: the summary card labelled "accounts need syncing". */
    const needSyncTile = () =>
      screen.getByText('accounts need syncing').parentElement?.textContent ?? '';

    it('says how many accounts need syncing when none was ever synced (a fresh demo)', () => {
      const accounts = buildDashboardAccounts({
        mappings: [mapping('a', 'max'), mapping('b', 'visaCal'), mapping('c', 'oneZero')],
        sessions: [],
        now: NOW,
      });
      renderDash(accounts);
      const headline = screen.getByRole('heading', { level: 1 });
      expect(headline).toHaveTextContent('3 accounts need syncing.');
      expect(headline).not.toHaveTextContent("Everything's in sync");
      expect(needSyncTile()).toContain('3');
    });

    it('names one account in the singular, beside an up-to-date one', () => {
      const accounts = buildDashboardAccounts({
        mappings: [mapping('a', 'max'), mapping('b', 'visaCal')],
        sessions: [finished('a', 1)],
        now: NOW,
      });
      renderDash(accounts);
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        '1 account needs syncing.'
      );
    });

    it('says everything is in sync only when every account is up to date and nothing waits', () => {
      const accounts = buildDashboardAccounts({
        mappings: [mapping('a', 'max'), mapping('b', 'visaCal')],
        sessions: [finished('a', 1), finished('b', 2)],
        now: NOW,
      });
      renderDash(accounts);
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        "Everything's in sync. Nicely done."
      );
      expect(needSyncTile()).toContain('0');
    });

    it('leads with the review count, in the singular for one transaction', () => {
      const accounts = buildDashboardAccounts({
        mappings: [mapping('a', 'max'), mapping('b', 'visaCal')],
        sessions: [
          sessionSummary({
            ynabAccountId: 'a',
            ynabAccountName: 'Card a',
            createdAt: new Date(NOW - 3_600_000).toISOString(),
            stats: { totalFetched: 1, matched: 0, pendingMatches: 0, new: 1, skipped: 0 },
          }),
        ],
        now: NOW,
      });
      renderDash(accounts);
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'You have 1 transaction waiting to review.'
      );
    });
  });

  it('groups accounts into bank and card sections', () => {
    renderDash(MIXED);
    expect(screen.getByText('Bank accounts')).toBeInTheDocument();
    expect(screen.getByText('Credit cards')).toBeInTheDocument();
  });

  it('fires onReviewAll with the review account ids, and onSyncAll', () => {
    const { onReviewAll, onSyncAll } = renderDash(MIXED);
    fireEvent.click(screen.getByRole('button', { name: /Review all/ }));
    expect(onReviewAll).toHaveBeenCalledWith(['r']);
    fireEvent.click(screen.getByRole('button', { name: /Sync all accounts/ }));
    expect(onSyncAll).toHaveBeenCalledTimes(1);
    // A 1-month sync is one click: no confirmation.
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  describe('Sync all with a lookback over 1 month', () => {
    it('asks first, naming the window, and syncs only on confirm', () => {
      const { onSyncAll } = renderDash(MIXED, 3);
      fireEvent.click(screen.getByRole('button', { name: /Sync all accounts/ }));
      const dialog = screen.getByRole('alertdialog');
      expect(dialog).toHaveTextContent('Sync all accounts for the last 3 months?');
      expect(dialog).toHaveTextContent(`from all ${MIXED.length} accounts`);
      expect(onSyncAll).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'Sync 3 months' }));
      expect(onSyncAll).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });

    it('Cancel closes the dialog without syncing', () => {
      const { onSyncAll } = renderDash(MIXED, 12);
      fireEvent.click(screen.getByRole('button', { name: /Sync all accounts/ }));
      expect(screen.getByRole('alertdialog')).toHaveTextContent('12 months');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(onSyncAll).not.toHaveBeenCalled();
    });

    it('per-account sync is not gated', () => {
      const { onSyncOne } = renderDash(MIXED, 3);
      fireEvent.click(itemAt(screen.getAllByRole('button', { name: 'Sync this account' }), 0));
      expect(onSyncOne).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });
  });

  it('renders the months-to-sync dropdown showing the current value', () => {
    renderDash(MIXED);
    const trigger = screen.getByRole('combobox', { name: 'Months to sync' });
    expect(trigger).toHaveTextContent('1 month');
  });

  it('selecting another months option fires onMonthsChange with the number', async () => {
    const { onMonthsChange } = renderDash(MIXED);
    const trigger = screen.getByRole('combobox', { name: 'Months to sync' });
    // Radix Select in jsdom: open via keyboard (OPEN_KEYS), select via Enter
    // (SELECTION_KEYS) — no pointer-capture APIs involved.
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const option = await screen.findByRole('option', { name: '3 months' });
    fireEvent.keyDown(option, { key: 'Enter' });
    expect(onMonthsChange).toHaveBeenCalledWith(3);
  });
});

describe('Dashboard — balance checks', () => {
  const view = (
    over: Partial<ReconcileChipData> & Pick<ReconcileChipData, 'ynabAccountId'>
  ): ReconcileChipData => ({ state: 'matches', differenceMilli: 0, ...over });

  function renderChecked(
    reconcile: ReconcileChipData[] | undefined,
    reconcileError?: string,
    accounts: DashAccount[] = MIXED
  ) {
    const onCheck = vi.fn();
    render(
      <Dashboard
        accounts={accounts}
        budgetName="My Budget"
        months={1}
        onSyncAll={vi.fn()}
        onReviewAll={vi.fn()}
        onReview={vi.fn()}
        onSyncOne={vi.fn()}
        onMonthsChange={vi.fn()}
        onCheck={onCheck}
        {...(reconcile ? { reconcile } : {})}
        {...(reconcileError ? { reconcileError } : {})}
      />
    );
    return { onCheck };
  }

  it('renders each state as its chip text', () => {
    renderChecked([
      view({ ynabAccountId: 'r', state: 'mismatch', differenceMilli: -412_360 }),
      view({ ynabAccountId: 'f', state: 'matches' }),
    ]);
    expect(screen.getByText('Off by ₪412.36')).toBeInTheDocument();
    expect(screen.getByText('Matches')).toBeInTheDocument();
  });

  it.each([
    ['noBalance', 'No balance from provider'],
    ['stale', 'Check is over a day old'],
    ['notChecked', 'Not checked'],
  ] as const)('shows the %s chip as "%s"', (state, text) => {
    renderChecked([view({ ynabAccountId: 'r', state, differenceMilli: null })]);
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('links a chip to the account reconcile page', () => {
    renderChecked([view({ ynabAccountId: 'r' })]);
    // The link's name carries the account, so chips on a screen reader's link list differ.
    expect(screen.getByRole('link', { name: 'Visa Review: Matches' })).toHaveAttribute(
      'href',
      '/reconcile/r'
    );
    expect(screen.getByText('Matches')).toBeInTheDocument();
  });

  it('shows no chip for an account the view does not carry', () => {
    renderChecked([view({ ynabAccountId: 'r' })]);
    expect(screen.getAllByText('Matches')).toHaveLength(1);
  });

  it('"Check balances" calls onCheck with every account id, and says nothing is written', () => {
    const { onCheck } = renderChecked([]);
    fireEvent.click(screen.getByRole('button', { name: 'Check balances' }));
    expect(onCheck).toHaveBeenCalledWith(['r', 'f']);
    expect(
      screen.getByText(
        'Signs in to each bank once to read its balance. Nothing is written to YNAB.'
      )
    ).toBeInTheDocument();
  });

  describe('reusing a current check (DECISIONS #168)', () => {
    const NOW = Date.parse('2026-05-31T12:00:00.000Z');
    const checked = (id: string, hoursAgo: number): ReconcileAllView => ({
      ...view({ ynabAccountId: id }),
      check: reconcileCheck({ checkedAt: new Date(NOW - hoursAgo * 60 * 60_000).toISOString() }),
    });
    const renderReused = (reconcile: ReconcileAllView[]) => {
      const onCheck = vi.fn();
      render(
        <Dashboard
          accounts={MIXED}
          budgetName="My Budget"
          months={1}
          onSyncAll={vi.fn()}
          onReviewAll={vi.fn()}
          onReview={vi.fn()}
          onSyncOne={vi.fn()}
          onMonthsChange={vi.fn()}
          onCheck={onCheck}
          reconcile={reconcile}
          reconcileReadAt={NOW}
        />
      );
      return onCheck;
    };

    it('with every account checked, offers "Check again" over all of them and says when', () => {
      const onCheck = renderReused([checked('r', 1), checked('f', 3)]);
      expect(
        screen.getByText(
          'Balances read by a check or a sync today at 12:00. Results are kept for a day.'
        )
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Check balances|Check all/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
      expect(onCheck).toHaveBeenCalledWith(['r', 'f']);
    });

    it('with some checked, checks only the rest, and all of them on "Check all again"', () => {
      const onCheck = renderReused([checked('r', 1), checked('f', 25)]);
      fireEvent.click(screen.getByRole('button', { name: 'Check balances (1)' }));
      expect(onCheck).toHaveBeenLastCalledWith(['f']);
      fireEvent.click(screen.getByRole('button', { name: 'Check all again' }));
      expect(onCheck).toHaveBeenLastCalledWith(['r', 'f']);
      expect(
        screen.getByText(/^1 of 2 balances read by a check or a sync today at 14:00/)
      ).toBeInTheDocument();
    });

    it('with none current, is the plain button over every account', () => {
      const onCheck = renderReused([checked('r', 30)]);
      fireEvent.click(screen.getByRole('button', { name: 'Check balances' }));
      expect(onCheck).toHaveBeenCalledWith(['r', 'f']);
      expect(screen.queryByText(/balances read by/i)).toBeNull();
    });

    const FINISH_REVIEWS = /Finish the waiting reviews first: their rows are not in YNAB yet\./;
    const RELOAD = /YNAB could not be read to compare the balances\. Reload the page\./;
    const waiting = (id: string): ReconcileAllView => ({
      ...checked(id, 1),
      state: 'waitingReview',
      differenceMilli: null,
      waitingRows: true,
    });
    const notCompared = (id: string): ReconcileAllView => ({
      ...view({ ynabAccountId: id, state: 'notChecked', differenceMilli: null }),
      check: null,
      notCompared: true,
    });

    it('with one waiting for review and nothing due, promises a check of the others only', () => {
      const onCheck = renderReused([checked('r', 1), waiting('f')]);
      expect(screen.getByText('Import its rows first')).toBeInTheDocument();
      expect(
        screen.getByText(/^1 of 2 balances read by a check or a sync today at 14:00/)
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Check balances|Check all/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Check again (1)' }));
      expect(onCheck).toHaveBeenCalledWith(['r']);
    });

    it('with one waiting for review and one due, checks the due one alone', () => {
      const onCheck = renderReused([checked('r', 30), waiting('f')]);
      expect(screen.queryByText(/balances read by/i)).toBeNull();
      expect(screen.queryByRole('button', { name: /Check all|Check again/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Check balances (1)' }));
      expect(onCheck).toHaveBeenCalledWith(['r']);
    });

    it('with every account waiting for review, offers no check', () => {
      renderReused([waiting('r'), waiting('f')]);
      expect(screen.getByRole('button', { name: 'Check balances' })).toBeDisabled();
      expect(screen.queryByText(/balances read by/i)).toBeNull();
      expect(screen.getByText(FINISH_REVIEWS)).toBeInTheDocument();
      expect(screen.queryByText(RELOAD)).toBeNull();
      expect(screen.queryByText(/Signs in to each bank once/)).toBeNull();
    });

    it('says why nothing can be checked when YNAB could not be read, alone or with a review', () => {
      renderReused([notCompared('r'), notCompared('f')]);
      expect(screen.getByRole('button', { name: 'Check balances' })).toBeDisabled();
      expect(screen.getAllByText('Not compared yet')).toHaveLength(2);
      expect(screen.getByText(RELOAD)).toBeInTheDocument();
      expect(screen.queryByText(FINISH_REVIEWS)).toBeNull();
      cleanup();
      renderReused([waiting('r'), notCompared('f')]);
      expect(screen.getByText(RELOAD)).toBeInTheDocument();
      expect(screen.getByText(FINISH_REVIEWS)).toBeInTheDocument();
    });

    it('gives no such reason while one account can be checked', () => {
      renderReused([checked('r', 1), waiting('f')]);
      expect(screen.queryByText(FINISH_REVIEWS)).toBeNull();
      expect(screen.getByText(/Signs in to each bank once/)).toBeInTheDocument();
    });

    it('offers no check of a stale account whose rows wait', () => {
      const onCheck = renderReused([
        { ...checked('r', 30), state: 'stale', differenceMilli: null, waitingRows: true },
        checked('f', 25),
      ]);
      fireEvent.click(screen.getByRole('button', { name: 'Check balances (1)' }));
      expect(onCheck).toHaveBeenCalledWith(['f']);
    });

    it('a balance YNAB could not be read for is neither due nor counted', () => {
      const onCheck = renderReused([checked('r', 1), notCompared('f')]);
      expect(screen.getByText(/^1 of 2 balances read by/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Check again (1)' }));
      expect(onCheck).toHaveBeenCalledWith(['r']);
    });

    it('with one due, one reused and one waiting, "all" is never said of two', () => {
      const onCheck = vi.fn();
      render(
        <Dashboard
          accounts={[...MIXED, acct({ id: 'w', name: 'Amex 7105', provider: 'amex' })]}
          budgetName="My Budget"
          months={1}
          onSyncAll={vi.fn()}
          onReviewAll={vi.fn()}
          onReview={vi.fn()}
          onSyncOne={vi.fn()}
          onMonthsChange={vi.fn()}
          onCheck={onCheck}
          reconcile={[checked('r', 1), checked('f', 25), waiting('w')]}
          reconcileReadAt={NOW}
        />
      );
      expect(screen.queryByRole('button', { name: /Check all again/ })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Check balances (1)' }));
      expect(onCheck).toHaveBeenLastCalledWith(['f']);
      fireEvent.click(screen.getByRole('button', { name: 'Check again (2)' }));
      expect(onCheck).toHaveBeenLastCalledWith(['r', 'f']);
    });
  });

  it('sends every account id to onCheck, Isracard and Amex among them', () => {
    const { onCheck } = renderChecked([], undefined, [
      ...MIXED,
      acct({ id: 'i', name: 'Isracard 7107', provider: 'isracard' }),
      acct({ id: 'a', name: 'Amex 7105', provider: 'amex' }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Check balances' }));
    expect(onCheck).toHaveBeenCalledWith(['r', 'f', 'i', 'a']);
  });

  it('enables "Check balances" for Isracard and Amex accounts alone', () => {
    const { onCheck } = renderChecked([], undefined, [
      acct({ id: 'i', name: 'Isracard 7107', provider: 'isracard' }),
      acct({ id: 'a', name: 'Amex 7105', provider: 'amex' }),
    ]);
    const button = screen.getByRole('button', { name: 'Check balances' });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(onCheck).toHaveBeenCalledWith(['i', 'a']);
  });

  it('shows no check button when the screen gives no onCheck', () => {
    renderDash(MIXED);
    expect(screen.queryByRole('button', { name: 'Check balances' })).toBeNull();
  });

  it('shows the reconcile message and no chips when the state could not be read', () => {
    renderChecked(undefined, 'config/accounts.json cannot be used');
    expect(screen.getByText(/config\/accounts\.json cannot be used/)).toBeInTheDocument();
    expect(screen.queryByText('Matches')).toBeNull();
    expect(screen.queryByText('Not checked')).toBeNull();
  });
});

describe('Dashboard: Reconcile all matching', () => {
  const ACCOUNTS: DashAccount[] = [
    acct({ id: 'a', name: 'Visa 7101' }),
    acct({ id: 'b', name: 'Visa 7102' }),
    acct({ id: 'c', name: 'Visa 7103' }),
    acct({ id: 'd', name: 'Visa 7104' }),
  ];
  const item = (
    id: string,
    name: string,
    state: ReconcileChipData['state'],
    balance: number,
    over: Parameters<typeof reconcileCheck>[0] = {}
  ): ReconcileAllView => ({
    ynabAccountId: id,
    ynabAccountName: name,
    state,
    differenceMilli: 0,
    reconciledAt: null,
    check: reconcileCheck({ ynabAccountId: id, providerBalanceMilli: balance, ...over }),
  });
  const row = { ynabId: 'r1', date: '2026-05-10', amountMilli: -100, payee: 'Cafe Alex' };

  function renderAll(
    views: ReconcileAllView[],
    onReconciled = vi.fn(),
    accounts: DashAccount[] = ACCOUNTS
  ) {
    render(
      <Dashboard
        accounts={accounts}
        budgetName="My Budget"
        months={1}
        onSyncAll={vi.fn()}
        onReviewAll={vi.fn()}
        onReview={vi.fn()}
        onSyncOne={vi.fn()}
        onMonthsChange={vi.fn()}
        onCheck={vi.fn()}
        reconcile={views}
        onReconciled={onReconciled}
      />
    );
    return { onReconciled };
  }
  const stubPosts = (answer: (url: string) => { status: number; body: unknown }) => {
    const fn = vi.fn(async (url: string) => {
      const { status, body } = answer(url);
      return { ok: status < 300, status, json: async () => body };
    });
    vi.stubGlobal('fetch', fn);
    return fn;
  };

  it('counts only matching accounts with no differing rows, and shows no button at 0', () => {
    renderAll([
      item('a', 'Visa 7101', 'matches', -5_000),
      item('b', 'Visa 7102', 'matches', -6_000, { pendingAtSource: [row] }),
      item('c', 'Visa 7103', 'mismatch', -7_000),
      item('d', 'Visa 7104', 'reconciled', -8_000),
    ]);
    expect(screen.getByRole('button', { name: 'Reconcile all matching (1)' })).toBeInTheDocument();
    cleanup();
    renderAll([item('c', 'Visa 7103', 'mismatch', -7_000)]);
    expect(screen.queryByRole('button', { name: /Reconcile all matching/ })).toBeNull();
  });

  it('counts a matching bill account and lists it by its bill, leaving one with payments out', () => {
    const BILL = { billingDate: '2026-12-12', amountMilli: 6_000, upToMilli: -6_000 };
    const payment = { id: 'p1', date: '2026-12-01', amountMilli: 50, payee: 'Bank' };
    renderAll([
      item('a', 'Visa 7101', 'matches', -5_000),
      {
        ...item('b', 'Visa 7102', 'matches', -6_000, { basis: 'bill', bill: BILL }),
        billingDate: BILL.billingDate,
        reconcileCount: 4,
      },
      {
        ...item('c', 'Visa 7103', 'matches', -6_000, {
          basis: 'bill',
          bill: BILL,
          paymentsToClear: [payment],
        }),
        billingDate: BILL.billingDate,
      },
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile all matching (2)' }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Visa 7102: the 12 Dec bill, 4 rows')).toBeInTheDocument();
    expect(within(dialog).queryByText(/Visa 7103/)).toBeNull();
  });

  it('includes a matching account whose only listed row is ₪0', () => {
    renderAll([
      item('a', 'Visa 7101', 'matches', -5_000, {
        atSourceNotInYnab: [{ date: '2026-05-10', amountMilli: 0, payee: 'Cafe Alex' }],
      }),
    ]);
    expect(screen.getByRole('button', { name: 'Reconcile all matching (1)' })).toBeInTheDocument();
  });

  it('opens a dialog naming each account and amount in dir="ltr", and how many were left out', () => {
    renderAll([
      item('a', 'Visa 7101', 'matches', -5_000),
      item('b', 'Visa 7102', 'matches', 125_000),
      item('c', 'Visa 7103', 'matches', -6_000, { clearedInYnabNotAtSource: [row] }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile all matching (2)' }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Reconcile 2 accounts?')).toBeInTheDocument();
    expect(within(dialog).getByText(/Visa 7101:/)).toBeInTheDocument();
    expect(within(dialog).getByText('−₪5.00').closest('[dir="ltr"]')).not.toBeNull();
    expect(within(dialog).getByText('+₪125.00').closest('[dir="ltr"]')).not.toBeNull();
    expect(
      within(dialog).getByText(
        /Reconciled rows lock in YNAB, and this app never un-reconciles them\./
      )
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        '1 matching account with rows that differ from the bank is left out. Reconcile them from their page.'
      )
    ).toBeInTheDocument();
  });

  it('says nothing about left-out accounts when none was left out', () => {
    renderAll([item('a', 'Visa 7101', 'matches', -5_000)]);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile all matching (1)' }));
    expect(screen.getByText('Reconcile 1 account?')).toBeInTheDocument();
    expect(screen.queryByText(/left out/)).toBeNull();
  });

  it('on confirm POSTs each matching account in turn, then calls onReconciled', async () => {
    const fn = stubPosts(() => ({ status: 200, body: { reconciled: 2 } }));
    const { onReconciled } = renderAll([
      item('a', 'Visa 7101', 'matches', -5_000, { checkedAt: 'T-a' }),
      item('b', 'Visa 7102', 'matches', -6_000, { checkedAt: 'T-b' }),
      item('c', 'Visa 7103', 'mismatch', -7_000),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile all matching (2)' }));
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reconcile' })
    );
    await waitFor(() => expect(onReconciled).toHaveBeenCalledTimes(1));
    const calls = fn.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([u]) => u)).toEqual(['/api/reconcile/a', '/api/reconcile/b']);
    expect(JSON.parse(itemAt(calls, 0)[1].body as string)).toEqual({
      expectedClearedBalance: -5_000,
      checkedAt: 'T-a',
    });
    expect(JSON.parse(itemAt(calls, 1)[1].body as string)).toEqual({
      expectedClearedBalance: -6_000,
      checkedAt: 'T-b',
    });
  });

  it('POSTs a card with its bill and the rows it would lock, and a bank account with neither', async () => {
    const BILL = { billingDate: '2026-12-12', amountMilli: 6_000, upToMilli: -6_000 };
    const fn = stubPosts(() => ({ status: 200, body: { reconciled: 2 } }));
    const { onReconciled } = renderAll([
      { ...item('a', 'Visa 7101', 'matches', -5_000, { checkedAt: 'T-a' }), reconcileCount: 0 },
      {
        ...item('b', 'Visa 7102', 'matches', -6_000, {
          basis: 'bill',
          bill: BILL,
          checkedAt: 'T-b',
        }),
        billingDate: BILL.billingDate,
        reconcileCount: 2,
      },
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile all matching (2)' }));
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reconcile' })
    );
    await waitFor(() => expect(onReconciled).toHaveBeenCalledTimes(1));
    const calls = fn.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([, init]) => JSON.parse(init.body as string) as unknown)).toEqual([
      { expectedClearedBalance: -5_000, checkedAt: 'T-a' },
      {
        expectedClearedBalance: -6_000,
        checkedAt: 'T-b',
        expectedRows: 2,
        expectedBillingDate: '2026-12-12',
      },
    ]);
  });

  it('lists each failure as "<name>: <error>" and still tries the next account', async () => {
    const fn = stubPosts((url) =>
      url.endsWith('/a')
        ? { status: 409, body: { error: 'This check is over a day old.' } }
        : { status: 200, body: { reconciled: 1 } }
    );
    renderAll([
      item('a', 'Visa 7101', 'matches', -5_000),
      item('b', 'Visa 7102', 'matches', -6_000),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile all matching (2)' }));
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reconcile' })
    );
    expect(await screen.findByText('Visa 7101: This check is over a day old.')).toBeInTheDocument();
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe('Dashboard: the reconciled chip', () => {
  it('shows the reconcile date on an account whose state is reconciled', () => {
    render(
      <Dashboard
        accounts={[acct({ id: 'r', name: 'Visa Review' })]}
        budgetName="My Budget"
        months={1}
        onSyncAll={vi.fn()}
        onReviewAll={vi.fn()}
        onReview={vi.fn()}
        onSyncOne={vi.fn()}
        onMonthsChange={vi.fn()}
        reconcile={[
          {
            ynabAccountId: 'r',
            state: 'reconciled',
            differenceMilli: 0,
            reconciledAt: '2026-12-12T10:00:00.000Z',
          },
        ]}
      />
    );
    expect(screen.getByText('Reconciled 12 Dec')).toBeInTheDocument();
  });
});
