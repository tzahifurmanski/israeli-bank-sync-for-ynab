// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { Dashboard, ownerHues } from './dashboard';
import type { ReconcileChipData } from '@/components/reconcile/reconcile-chip';
import { buildDashboardAccounts, type DashAccount } from '@sync/dashboard-view';
import { itemAt, sessionSummary } from '@sync/test-support';

afterEach(() => cleanup());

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
    ['stale', 'Check is over an hour old'],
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

  it('sends no Isracard or Amex account id to onCheck', () => {
    const { onCheck } = renderChecked([], undefined, [
      ...MIXED,
      acct({ id: 'i', name: 'Isracard 7107', provider: 'isracard' }),
      acct({ id: 'a', name: 'Amex 7105', provider: 'amex' }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Check balances' }));
    expect(onCheck).toHaveBeenCalledWith(['r', 'f']);
  });

  it('disables "Check balances" when only Isracard and Amex accounts are left', () => {
    const { onCheck } = renderChecked([], undefined, [
      acct({ id: 'i', name: 'Isracard 7107', provider: 'isracard' }),
      acct({ id: 'a', name: 'Amex 7105', provider: 'amex' }),
    ]);
    const button = screen.getByRole('button', { name: 'Check balances' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onCheck).not.toHaveBeenCalled();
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
