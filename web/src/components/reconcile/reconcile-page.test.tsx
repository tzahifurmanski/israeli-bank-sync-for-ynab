// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, within, fireEvent, waitFor, act } from '@testing-library/react';
import { itemAt, reconcileCheck } from '@sync/test-support';
import type { ReconcileAccountView } from '@/lib/reconcile-status';
import { useJourneyStore } from '@/stores/journey-store';
import { ReconcileAccount } from './reconcile-account';
import ReconcilePage from '@/app/reconcile/[accountId]/page';

const nav = vi.hoisted(() => ({ accountId: 'acct-1', push: vi.fn() }));
vi.mock('next/navigation', () => ({
  useParams: () => ({ accountId: nav.accountId }),
  useRouter: () => ({ push: nav.push }),
}));
vi.mock('next/link', () => import('@/test-support/next-link-stub'));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function view(over: Partial<ReconcileAccountView> = {}): ReconcileAccountView {
  return {
    ynabAccountId: 'acct-1',
    ynabAccountName: 'Visa 7101',
    provider: 'max',
    state: 'mismatch',
    differenceMilli: -412_360,
    liveClearedMilli: -1_000_000,
    lastReconciledAt: null,
    reconciledAt: null,
    billingDate: null,
    bill: null,
    billCandidates: [],
    laterBillCleared: 0,
    laterBillReconciled: 0,
    reconcileCount: 0,
    paymentsNotCleared: 0,
    check: reconcileCheck({ providerBalanceMilli: -587_640, basis: 'creditUsed' }),
    ...over,
  };
}

const row = (payee: string, amountMilli: number) => ({ date: '2026-05-10', amountMilli, payee });

describe('ReconcileAccount', () => {
  it('renders the provider balance, YNAB cleared balance and difference, each dir="ltr"', () => {
    render(<ReconcileAccount account={view()} />);
    for (const text of ['−₪587.64', '−₪1,000.00', '−₪412.36']) {
      expect(screen.getByText(text).closest('[dir="ltr"]')).not.toBeNull();
    }
    expect(screen.getByText('Off by ₪412.36')).toBeInTheDocument();
  });

  it('says which balance the provider gave, one line per basis', () => {
    const lines = {
      bankBalance: "The bank's current balance.",
      bill: "The card's bill.",
      creditUsed: 'The credit used on the card.',
    } as const;
    for (const [basis, line] of Object.entries(lines) as [keyof typeof lines, string][]) {
      render(<ReconcileAccount account={view({ check: reconcileCheck({ basis }) })} />);
      expect(screen.getByText(line)).toBeInTheDocument();
      cleanup();
    }
  });

  it('renders each of the four lists under its heading, with its rows', () => {
    render(
      <ReconcileAccount
        account={view({
          check: reconcileCheck({
            atSourceNotInYnab: [row('Cafe Alex', -42_500)],
            clearedInYnabNotAtSource: [row('Shop Sam', -9_900)],
            pendingAtSource: [row('Kiosk 7102', -1_200)],
            completedAtSourceUnclearedInYnab: [row('Store 7103', 120_000)],
            transfersNotChecked: 3,
          }),
        })}
      />
    );
    const section = (heading: string) =>
      within(screen.getByRole('heading', { name: heading }).closest('section') as HTMLElement);
    expect(section('At the bank, not in YNAB').getByText('Cafe Alex')).toBeInTheDocument();
    expect(section('At the bank, not in YNAB').getByText('−₪42.50')).toBeInTheDocument();
    expect(section('Cleared in YNAB, not at the bank').getByText('Shop Sam')).toBeInTheDocument();
    expect(
      section('Pending at the bank, cleared in YNAB').getByText('Kiosk 7102')
    ).toBeInTheDocument();
    expect(
      section('Done at the bank, uncleared in YNAB').getByText('+₪120.00')
    ).toBeInTheDocument();
    expect(screen.getByText('3 transfers not checked')).toBeInTheDocument();
  });

  it('shows the left-out note when a row is labelled ignored or skipped by a rule', () => {
    render(
      <ReconcileAccount
        account={view({
          check: reconcileCheck({
            atSourceNotInYnab: [{ ...row('Cafe Alex', -5_000), label: 'ignored' }],
          }),
        })}
      />
    );
    expect(screen.getByText(/cannot match while they are left out/i)).toBeInTheDocument();
    expect(screen.getByText('Ignored')).toBeInTheDocument();
  });

  it('shows no left-out note when the only labelled row is for ₪0', () => {
    render(
      <ReconcileAccount
        account={view({
          check: reconcileCheck({
            atSourceNotInYnab: [{ ...row('Cafe Alex', 0), label: 'ignored' }],
          }),
        })}
      />
    );
    expect(screen.queryByText(/cannot match while they are left out/i)).toBeNull();
    expect(screen.getByText('Ignored')).toBeInTheDocument();
  });

  it('shows the left-out note when a ₪0 labelled row sits beside a non-zero one', () => {
    render(
      <ReconcileAccount
        account={view({
          check: reconcileCheck({
            atSourceNotInYnab: [
              { ...row('Cafe Alex', 0), label: 'ignored' },
              { ...row('Cafe Sam', -5_000), label: 'skippedByRule' },
            ],
          }),
        })}
      />
    );
    expect(screen.getByText(/cannot match while they are left out/i)).toBeInTheDocument();
  });

  it('says YNAB has changed when its cleared balance is not what the check saw', () => {
    render(
      <ReconcileAccount
        account={view({
          liveClearedMilli: -1_000_000,
          check: reconcileCheck({ ynabClearedAtCheck: -900_000 }),
        })}
      />
    );
    expect(screen.getByText('YNAB has changed since this check.')).toBeInTheDocument();
  });

  it('says rows imported after a bank check are not in its balance, only while it is off', () => {
    const NOTE = /Rows you imported after it are not in the provider balance/;
    const check = reconcileCheck({ ynabClearedAtCheck: -900_000 });
    render(<ReconcileAccount account={view({ check })} />);
    expect(screen.getByText(NOTE)).toBeInTheDocument();
    cleanup();
    render(<ReconcileAccount account={view({ check, state: 'matches', differenceMilli: 0 })} />);
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it('says nothing about a change when its cleared balance is what the check saw', () => {
    render(
      <ReconcileAccount
        account={view({
          liveClearedMilli: -1_000_000,
          check: reconcileCheck({ ynabClearedAtCheck: -1_000_000 }),
        })}
      />
    );
    expect(screen.queryByText('YNAB has changed since this check.')).toBeNull();
  });

  it('shows no left-out note when no row is labelled', () => {
    render(
      <ReconcileAccount
        account={view({ check: reconcileCheck({ atSourceNotInYnab: [row('Cafe Alex', -5_000)] }) })}
      />
    );
    expect(screen.queryByText(/cannot match while they are left out/i)).toBeNull();
  });

  it('says "No balance from provider" and has no write buttons', () => {
    render(
      <ReconcileAccount
        account={view({
          state: 'noBalance',
          differenceMilli: null,
          check: reconcileCheck({ providerBalanceMilli: null }),
        })}
      />
    );
    expect(screen.getAllByText('No balance from provider').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows "—" for the difference when there is none to show', () => {
    render(
      <ReconcileAccount
        account={view({
          state: 'noBalance',
          differenceMilli: null,
          check: reconcileCheck({ providerBalanceMilli: null }),
        })}
      />
    );
    const difference = screen.getByText('Difference').parentElement as HTMLElement;
    expect(within(difference).getByText('—')).toBeInTheDocument();
  });

  it('says a check is needed when the account was never checked', () => {
    render(
      <ReconcileAccount
        account={view({ state: 'notChecked', check: null, differenceMilli: null })}
      />
    );
    expect(screen.getByText(/has not been checked yet/i)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'At the bank, not in YNAB' })).toBeNull();
  });
});

describe('an account whose last sync waits for review', () => {
  const NOTICE =
    "This account's last sync has rows waiting for review. Import or ignore them and finish the review, and its balance is compared without another sign-in.";
  const FIRST =
    "This account's last sync has rows waiting for review. Import or ignore them and finish the review first.";
  const RECONCILED_WAITS =
    "This account's last sync has rows waiting for review. Import or ignore them and finish the review.";
  const LISTS = /At the bank|Cleared in YNAB|Pending at the bank|Done at the bank|not checked/;

  it.each([
    ['a check job’s own check', {}, FIRST],
    ['a sync-saved check', { savedBy: 'sync' as const }, NOTICE],
  ])('shows the notice in place of the comparison: %s', (_name, saved, notice) => {
    render(
      <ReconcileAccount
        account={view({
          state: 'waitingReview',
          differenceMilli: null,
          waitingRows: true,
          check: reconcileCheck({
            atSourceNotInYnab: [row('Cafe Alex', -42_500)],
            ...saved,
          }),
        })}
        onCheckAgain={vi.fn()}
      />
    );

    expect(screen.getByText(notice)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/review');
    expect(screen.getByText('Import its rows first')).toBeInTheDocument();
    // No figure, no list, no check and no reconcile.
    expect(screen.queryByText(/₪/)).toBeNull();
    expect(screen.queryByText(LISTS)).toBeNull();
    expect(screen.queryByText(/Difference|Provider balance/)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows no notice in any other state', () => {
    for (const state of ['matches', 'mismatch', 'stale', 'noBalance', 'reconciled'] as const) {
      render(<ReconcileAccount account={view({ state })} />);
      expect(screen.queryByText(/rows waiting for review/)).toBeNull();
      cleanup();
    }
  });

  it.each([
    ['a stale check', { state: 'stale' as const }],
    [
      'a stale sync-saved check',
      {
        state: 'stale' as const,
        listsNotCompared: true,
        check: reconcileCheck({ savedBy: 'sync' }),
      },
    ],
    ['no check', { state: 'notChecked' as const, check: null }],
  ])('asks to finish the review first, and offers no check: %s', (_name, over) => {
    render(
      <ReconcileAccount
        account={view({ differenceMilli: null, waitingRows: true, ...over })}
        onCheckAgain={vi.fn()}
      />
    );
    expect(screen.getByText(FIRST)).toBeInTheDocument();
    expect(screen.queryByText(/without another sign-in/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/review');
    expect(screen.queryByText(/has not been checked yet/)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each([
    ['a bank or Max account', { state: 'reconciled' as const, differenceMilli: 0 }],
    [
      'a check job’s own card check',
      {
        provider: 'isracard',
        state: 'reconciled' as const,
        differenceMilli: 0,
        billingDate: '2026-12-12',
        check: reconcileCheck({
          basis: 'bill',
          providerBalanceMilli: -1_200_000,
          bill: { billingDate: '2026-12-12', amountMilli: 1_200_000, upToMilli: -1_200_000 },
        }),
      },
    ],
  ])('a reconciled account keeps its figures, says rows wait, offers no check: %s', (_n, over) => {
    render(
      <ReconcileAccount account={view({ ...over, waitingRows: true })} onCheckAgain={vi.fn()} />
    );
    expect(screen.getByText(RECONCILED_WAITS)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/review');
    expect(screen.getByText('Difference')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a reconciled account with no check says rows wait, and is not told to check', () => {
    render(
      <ReconcileAccount
        account={view({ state: 'reconciled', differenceMilli: 0, waitingRows: true, check: null })}
        onCheckAgain={vi.fn()}
      />
    );
    expect(screen.getByText(RECONCILED_WAITS)).toBeInTheDocument();
    expect(screen.queryByText(/has not been checked yet/)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a reconciled card with outdated figures says rows wait, not to check, which is refused', () => {
    render(
      <ReconcileAccount
        account={view({
          provider: 'isracard',
          state: 'reconciled',
          differenceMilli: 0,
          billingDate: '2026-12-12',
          waitingRows: true,
          listsNotCompared: true,
          check: reconcileCheck({ savedBy: 'sync', basis: 'bill', providerBalanceMilli: null }),
        })}
        onCheckAgain={vi.fn()}
      />
    );
    expect(
      screen.getByText('The figures of this check are from before you reconciled.')
    ).toBeInTheDocument();
    expect(screen.getByText(RECONCILED_WAITS)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/review');
    expect(screen.queryByText(/Check the balance again/)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('a check a sync saved', () => {
  const synced = (over: Parameters<typeof reconcileCheck>[0] = {}) =>
    reconcileCheck({
      savedBy: 'sync',
      checkedAt: '2026-12-19T12:05:00.000Z',
      providerBalanceMilli: -587_640,
      ynabClearedAtCheck: -900_000,
      ...over,
    });
  const CHANGED = 'YNAB has changed since this check.';
  const IMPORTED = /Rows you imported after it are not in the provider balance/;
  const SHORT =
    'This compares the rows of your last sync, which may not reach the bill before this one. Check again to compare them all.';
  const HEADINGS = /At the bank|Cleared in YNAB|Pending at the bank|Done at the bank/;

  it('says when the sync read it, and never that YNAB or the rows moved after it', () => {
    render(<ReconcileAccount account={view({ check: synced() })} />);
    expect(screen.getByText('Read by the sync on 19/12/2026 14:05')).toBeInTheDocument();
    expect(screen.queryByText(/^Checked /)).toBeNull();
    expect(screen.queryByText(CHANGED)).toBeNull();
    expect(screen.queryByText(IMPORTED)).toBeNull();
  });

  it('keeps both lines and the check time for a check job’s own check', () => {
    const { savedBy: _sync, ...dedicated } = synced();
    render(<ReconcileAccount account={view({ check: dedicated })} />);
    expect(screen.getByText(/^Checked 19\/12\/2026 14:05 · rows from/)).toBeInTheDocument();
    expect(screen.getByText(CHANGED)).toBeInTheDocument();
    expect(screen.getByText(IMPORTED)).toBeInTheDocument();
  });

  it.each([
    ['a bank or Max check', synced()],
    ['a card check', synced({ basis: 'bill', providerBalanceMilli: null })],
  ])('once stale, shows only the stale line: %s', (_name, check) => {
    render(
      <ReconcileAccount
        account={view({ state: 'stale', differenceMilli: null, listsNotCompared: true, check })}
        onCheckAgain={vi.fn()}
      />
    );
    expect(
      screen.getByText('This check is over a day old, so YNAB may have changed since.')
    ).toBeInTheDocument();
    expect(screen.queryByText('No balance from provider')).toBeNull();
    expect(screen.queryByText(HEADINGS)).toBeNull();
    expect(screen.queryByText('None')).toBeNull();
    expect(screen.queryByText(/not checked/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
  });

  it('keeps the figures and lists of a stale check job’s own check', () => {
    render(<ReconcileAccount account={view({ state: 'stale', differenceMilli: null })} />);
    expect(screen.getByText('Provider balance')).toBeInTheDocument();
    expect(screen.getAllByText(HEADINGS)).toHaveLength(4);
  });

  it('reconciled by its balance alone, shows the balances and never empty lists', () => {
    render(
      <ReconcileAccount
        account={view({
          state: 'reconciled',
          differenceMilli: 0,
          liveClearedMilli: -587_640,
          listsNotCompared: true,
          check: synced(),
        })}
      />
    );
    expect(screen.getAllByText('−₪587.64')).toHaveLength(2);
    expect(
      screen.getByText('The rows of this sync were not compared with YNAB, so none are listed.')
    ).toBeInTheDocument();
    expect(screen.queryByText(HEADINGS)).toBeNull();
    expect(screen.queryByText('None')).toBeNull();
    expect(screen.queryByText(/transfers? not checked/)).toBeNull();
  });

  it('reconciled and compared, lists its rows', () => {
    render(
      <ReconcileAccount
        account={view({ state: 'reconciled', differenceMilli: 0, check: synced() })}
      />
    );
    expect(screen.getAllByText(HEADINGS)).toHaveLength(4);
  });

  it('says YNAB could not be read, never that the account was not checked', () => {
    render(
      <ReconcileAccount
        account={view({
          state: 'notChecked',
          differenceMilli: null,
          check: null,
          notCompared: true,
        })}
        onCheckAgain={vi.fn()}
      />
    );
    expect(
      screen.getByText(
        'YNAB could not be read, so this balance was not compared yet. Reload the page.'
      )
    ).toBeInTheDocument();
    expect(screen.getByText('Not compared yet')).toBeInTheDocument();
    expect(screen.queryByText(/has not been checked yet/i)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check balance' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reconcile' })).toBeNull();
  });

  it.each([
    ['a sync-saved check', { savedBy: 'sync' as const }, { listsNotCompared: true }],
    ['a check job’s own check', {}, {}],
  ])(
    'a reconciled card says to reload when the read failed, else to check again: %s',
    (_name, saved, flags) => {
      const card = (over: Partial<ReconcileAccountView>) => (
        <ReconcileAccount
          account={view({
            provider: 'isracard',
            state: 'reconciled',
            differenceMilli: 0,
            billingDate: '2026-12-12',
            check: reconcileCheck({ basis: 'bill', providerBalanceMilli: null, ...saved }),
            ...flags,
            ...over,
          })}
          onCheckAgain={vi.fn()}
        />
      );
      const RELOAD =
        'The figures of this check are from before you reconciled, and YNAB could not be read to compare it again. Reload the page.';
      const { rerender } = render(card({ readFailed: true }));
      expect(screen.getByText(RELOAD)).toBeInTheDocument();
      expect(screen.queryByText(/Check the balance again/)).toBeNull();
      rerender(card({}));
      expect(screen.queryByText(RELOAD)).toBeNull();
      expect(screen.getByText(/Check the balance again to see them/)).toBeInTheDocument();
    }
  );

  describe('older than the last sync', () => {
    const LATER = 'Rows from a later sync are not in this balance. Check again to compare them.';
    const shown = (over: Partial<ReconcileAccountView>, canCheck = true) => {
      render(
        <ReconcileAccount
          account={view({ laterSync: true, check: synced(), ...over })}
          {...(canCheck ? { onCheckAgain: vi.fn() } : {})}
        />
      );
      const said = screen.queryByText(LATER) !== null;
      const offered = screen.queryByRole('button', { name: 'Check again' }) !== null;
      cleanup();
      return { said, offered };
    };

    it('says so beside a comparison, with Check again', () => {
      for (const state of ['mismatch', 'matches'] as const) {
        expect(shown({ state })).toEqual({ said: true, offered: true });
      }
      const bill = { billingDate: '2026-12-12', amountMilli: 100_000, upToMilli: -60_000 };
      const check = synced({ basis: 'bill', bill });
      expect(shown({ provider: 'isracard', check }).said).toBe(true);
    });

    it('says nothing for the newest sync’s own check', () => {
      expect(shown({ laterSync: false }).said).toBe(false);
    });

    it('says nothing in a state that compares nothing', () => {
      for (const state of ['noBalance', 'stale', 'notChecked', 'waitingReview'] as const) {
        expect(shown({ state, differenceMilli: null }).said).toBe(false);
      }
    });

    it('says nothing when no check may be offered', () => {
      expect(shown({}, false)).toEqual({ said: false, offered: false });
      expect(shown({ waitingRows: true })).toEqual({ said: false, offered: false });
    });
  });

  it('says the window may be short only when a card is off, and keeps Check again', () => {
    const card = (over: Partial<ReconcileAccountView>) => (
      <ReconcileAccount
        account={view({
          provider: 'isracard',
          shortWindow: true,
          check: synced({
            basis: 'bill',
            bill: { billingDate: '2026-12-12', amountMilli: 100_000, upToMilli: -60_000 },
          }),
          ...over,
        })}
        onCheckAgain={vi.fn()}
      />
    );
    const { rerender } = render(card({ state: 'mismatch' }));
    expect(screen.getByText(SHORT)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
    rerender(card({ state: 'matches', differenceMilli: 0 }));
    expect(screen.queryByText(SHORT)).toBeNull();
    rerender(card({ state: 'mismatch', shortWindow: false }));
    expect(screen.queryByText(SHORT)).toBeNull();
  });
});

describe('Reconcile page', () => {
  const stubFetch = (status: number, body: unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: status < 300, status, json: async () => body }))
    );

  beforeEach(() => {
    nav.accountId = 'acct-1';
  });

  it('loads GET /api/reconcile and shows the account named in the address', async () => {
    stubFetch(200, {
      accounts: [view(), view({ ynabAccountId: 'other', ynabAccountName: 'Other' })],
    });
    render(<ReconcilePage />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Visa 7101' })).toBeInTheDocument();
  });

  it.each([
    ['Check again', reconcileCheck()],
    ['Check balance', null],
  ])('"%s" starts a check of this account alone', async (name, check) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({ accounts: [view({ check }), view({ ynabAccountId: 'acct-2' })] }),
      }))
    );
    nav.push.mockClear();
    render(<ReconcilePage />);
    fireEvent.click(await screen.findByRole('button', { name }));
    expect(useJourneyStore.getState().syncScope).toEqual(['acct-1']);
    expect(useJourneyStore.getState().plan).toEqual([
      expect.objectContaining({ acct: 'acct-1', name: 'Visa 7101', provider: 'max' }),
    ]);
    expect(nav.push).toHaveBeenCalledWith('/sync?kind=check');
  });

  it('says to reload when the view says that the read of YNAB failed', async () => {
    const card = view({
      provider: 'isracard',
      state: 'reconciled',
      differenceMilli: 0,
      billingDate: '2026-12-12',
      readFailed: true,
      check: reconcileCheck({ basis: 'bill', providerBalanceMilli: null }),
    });
    stubFetch(200, { accounts: [card] });
    render(<ReconcilePage />);
    expect(await screen.findByText(/YNAB could not be read to compare it again/)).toBeVisible();
  });

  it('shows a plain not-found state for an unknown account id', async () => {
    nav.accountId = 'nope';
    stubFetch(200, { accounts: [view()] });
    render(<ReconcilePage />);
    expect(await screen.findByText('Account not found')).toBeInTheDocument();
  });

  it('drops a view whose check has the wrong shape, so the account is not found', async () => {
    stubFetch(200, { accounts: [view({ check: { checkedAt: 5 } as never })] });
    render(<ReconcilePage />);
    expect(await screen.findByText('Account not found')).toBeInTheDocument();
  });

  it('shows the config message from a 409 and no account', async () => {
    stubFetch(409, { error: 'config/accounts.json cannot be used: fix it' });
    render(<ReconcilePage />);
    expect(await screen.findByText(/config\/accounts\.json cannot be used/)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: 'Visa 7101' })).toBeNull();
  });
});

describe('a bill account (decision 0163)', () => {
  const BILL = { billingDate: '2026-12-12', amountMilli: 1_200_000, upToMilli: -1_200_000 };
  const billView = (over: Partial<ReconcileAccountView> = {}) =>
    view({
      provider: 'isracard',
      state: 'matches',
      differenceMilli: 0,
      liveClearedMilli: -9_000_000,
      billingDate: BILL.billingDate,
      bill: BILL,
      billCandidates: [
        {
          billingDate: '2026-12-12',
          amountMilli: 1_200_000,
          upToMilli: -1_200_000,
          pendingPaymentsMilli: 0,
        },
        {
          billingDate: '2026-11-12',
          amountMilli: 900_000,
          upToMilli: -862_500,
          pendingPaymentsMilli: 0,
        },
        {
          billingDate: '2026-10-12',
          amountMilli: 700_000,
          upToMilli: null,
          pendingPaymentsMilli: 0,
          skipped: 'foreignCurrency',
        },
      ],
      check: reconcileCheck({
        basis: 'bill',
        providerBalanceMilli: null,
        bill: BILL,
        ynabClearedAtCheck: -9_000_000,
      }),
      ...over,
    });

  it('shows the bill, YNAB up to it and the difference, each amount in dir="ltr"', () => {
    render(<ReconcileAccount account={billView({ differenceMilli: -5_000 })} />);
    expect(screen.getByText('Bill of 12 Dec')).toBeInTheDocument();
    expect(screen.getByText('YNAB up to that bill')).toBeInTheDocument();
    expect(screen.getByText('Difference')).toBeInTheDocument();
    expect(screen.getAllByText('−₪1,200.00').length).toBeGreaterThan(0);
    for (const el of screen.getAllByText('−₪1,200.00')) {
      expect(el.closest('[dir="ltr"]')).not.toBeNull();
    }
    expect(screen.getByText('Matches the 12 Dec bill')).toBeInTheDocument();
  });

  it('lists each candidate bill with its own difference, and says when one was skipped', () => {
    render(<ReconcileAccount account={billView()} />);
    const section = within(
      screen.getByRole('heading', { name: 'Bills compared' }).closest('section') as HTMLElement
    );
    const items = section.getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent('12 Dec');
    expect(items[0]).toHaveTextContent('Matches');
    expect(items[1]).toHaveTextContent('12 Nov');
    expect(items[1]).toHaveTextContent('Off by ₪37.50');
    expect(items[2]).toHaveTextContent('12 Oct');
    expect(items[2]).toHaveTextContent('skipped: foreign currency');
  });

  const PAYMENT = { id: 'pay1', date: '2026-12-01', amountMilli: 50_000, payee: 'Transfer : Bank' };
  const withPayment = (over: Partial<ReconcileAccountView> = {}) =>
    billView({
      state: 'matches',
      differenceMilli: 0,
      bill: { ...BILL, upToMilli: -1_250_000 },
      billCandidates: [
        {
          billingDate: '2026-12-12',
          amountMilli: 1_200_000,
          upToMilli: -1_250_000,
          pendingPaymentsMilli: 50_000,
        },
      ],
      check: reconcileCheck({
        basis: 'bill',
        providerBalanceMilli: null,
        bill: { ...BILL, upToMilli: -1_250_000 },
        paymentsToClear: [PAYMENT],
        ynabClearedAtCheck: -9_000_000,
      }),
      ...over,
    });

  it('lists the card payments to clear, and counts them in the candidate bill', () => {
    render(<ReconcileAccount account={withPayment()} />);
    const section = within(
      screen
        .getByRole('heading', { name: 'Card payments to clear' })
        .closest('section') as HTMLElement
    );
    expect(section.getByText('Transfer : Bank')).toBeInTheDocument();
    expect(section.getByText('+₪50.00').closest('[dir="ltr"]')).not.toBeNull();
    expect(section.getByRole('button', { name: 'Mark cleared' })).toBeInTheDocument();
    // The bill matches once the payment clears: the candidate list agrees with the chip.
    const compared = within(
      screen.getByRole('heading', { name: 'Bills compared' }).closest('section') as HTMLElement
    );
    expect(compared.getByRole('listitem')).toHaveTextContent('Matches');
    expect(
      screen.getByText('Matches the 12 Dec bill once its payment is cleared')
    ).toBeInTheDocument();
  });

  it('shows no payments section when none waits, or on a reconciled account', () => {
    render(<ReconcileAccount account={billView()} />);
    expect(screen.queryByRole('heading', { name: 'Card payments to clear' })).toBeNull();
    cleanup();
    render(<ReconcileAccount account={withPayment({ state: 'reconciled' })} />);
    expect(screen.queryByRole('heading', { name: 'Card payments to clear' })).toBeNull();
  });

  it('shows the payments to clear as their own figure beside the bill, YNAB up to it and the difference', () => {
    render(<ReconcileAccount account={withPayment()} />);
    const label = screen.getByText('Payments to clear');
    const figure = label.parentElement as HTMLElement;
    expect(within(figure).getByText('+₪50.00').closest('[dir="ltr"]')).not.toBeNull();
    // The bill, YNAB up to it, the payments and the difference all add up on screen.
    expect(screen.getByText('YNAB up to that bill')).toBeInTheDocument();
    expect(screen.getByText('−₪1,250.00').closest('[dir="ltr"]')).not.toBeNull();
    expect(screen.getByText('Difference')).toBeInTheDocument();
  });

  it('shows no payments figure when none waits', () => {
    render(<ReconcileAccount account={billView()} />);
    expect(screen.queryByText('Payments to clear')).toBeNull();
  });

  it('says how many rows on later bills stay cleared and how many card payments toward later bills are not cleared', () => {
    const { unmount } = render(
      <ReconcileAccount account={billView({ laterBillCleared: 4, paymentsNotCleared: 2 })} />
    );
    expect(screen.getByText('4 rows on later bills stay cleared')).toBeInTheDocument();
    expect(
      screen.getByText('2 card payments toward later bills are not cleared in YNAB')
    ).toBeInTheDocument();
    unmount();
    render(<ReconcileAccount account={billView({ paymentsNotCleared: 1 })} />);
    expect(
      screen.getByText('1 card payment toward a later bill is not cleared in YNAB')
    ).toBeInTheDocument();
  });

  it('leaves the payments it lists to clear out of the later-bill payment note', () => {
    // Every listed payment is among those counted: only the rest count toward a later bill.
    const { unmount } = render(
      <ReconcileAccount account={withPayment({ paymentsNotCleared: 1 })} />
    );
    expect(screen.queryByText(/not cleared in YNAB/)).toBeNull();
    unmount();
    render(<ReconcileAccount account={withPayment({ paymentsNotCleared: 2 })} />);
    expect(
      screen.getByText('1 card payment toward a later bill is not cleared in YNAB')
    ).toBeInTheDocument();
  });

  it('says how many rows are reconciled on a later bill', () => {
    const { unmount } = render(<ReconcileAccount account={billView({ laterBillReconciled: 3 })} />);
    expect(screen.getByText('3 rows reconciled on a later bill')).toBeInTheDocument();
    unmount();
    render(<ReconcileAccount account={billView({ laterBillReconciled: 1 })} />);
    expect(screen.getByText('1 row reconciled on a later bill')).toBeInTheDocument();
  });

  it('never counts a card payment as a transfer not checked', () => {
    // The bill rules count the card's payments; the row comparison's transfer count is not shown.
    const base = billView();
    render(
      <ReconcileAccount
        account={{
          ...base,
          check: reconcileCheck({
            basis: 'bill',
            providerBalanceMilli: null,
            bill: BILL,
            ynabClearedAtCheck: -9_000_000,
            transfersNotChecked: 2,
          }),
        }}
      />
    );
    expect(screen.queryByText(/not checked/)).toBeNull();
  });

  it('says nothing about later bills or payments when there are none', () => {
    render(<ReconcileAccount account={billView()} />);
    expect(screen.queryByText(/stay cleared/)).toBeNull();
    expect(screen.queryByText(/not cleared in YNAB/)).toBeNull();
    expect(screen.queryByText(/reconciled on a later bill/)).toBeNull();
  });

  it('keeps the "YNAB has changed" line, as information only', () => {
    render(<ReconcileAccount account={billView({ liveClearedMilli: -9_500_000 })} />);
    expect(screen.getByText('YNAB has changed since this check.')).toBeInTheDocument();
  });

  const matchingBill = (
    over: Partial<ReconcileAccountView> = {},
    checkOver: Parameters<typeof reconcileCheck>[0] = {}
  ) =>
    billView({
      ...over,
      check: reconcileCheck({
        basis: 'bill',
        bill: BILL,
        providerBalanceMilli: -1_200_000,
        ynabClearedAtCheck: -9_000_000,
        ...checkOver,
      }),
    });

  it('offers Reconcile for a matching bill check, with no "not available" line', () => {
    render(<ReconcileAccount account={matchingBill({ reconcileCount: 2 })} />);
    expect(screen.getByRole('button', { name: 'Reconcile' })).toBeInTheDocument();
    expect(screen.queryByText(/not available yet/)).toBeNull();
  });

  it('confirms by the bill, counting the rows and the payments to clear', () => {
    const payment = { id: 'p1', date: '2026-12-01', amountMilli: 50_000, payee: 'Transfer : Bank' };
    render(
      <ReconcileAccount
        account={matchingBill({ reconcileCount: 2 }, { paymentsToClear: [payment] })}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile' }));
    expect(
      within(screen.getByRole('alertdialog')).getByText(
        'Reconcile 3 rows up to the 12 Dec bill? They lock in YNAB.'
      )
    ).toBeInTheDocument();
  });

  it('says "1 row" for a bill of one row', () => {
    render(<ReconcileAccount account={matchingBill({ reconcileCount: 1 })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile' }));
    expect(
      within(screen.getByRole('alertdialog')).getByText(
        'Reconcile 1 row up to the 12 Dec bill? They lock in YNAB.'
      )
    ).toBeInTheDocument();
  });

  it('POSTs the row count and the bill its dialog names', async () => {
    const payment = { id: 'p1', date: '2026-12-01', amountMilli: 50_000, payee: 'Transfer : Bank' };
    const fn = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ reconciled: 3 }),
    }));
    vi.stubGlobal('fetch', fn);
    render(
      <ReconcileAccount
        account={matchingBill({ reconcileCount: 2 }, { paymentsToClear: [payment] })}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile' }));
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reconcile' })
    );
    expect(await screen.findByText('Reconciled 3 rows.')).toBeInTheDocument();
    expect(JSON.parse(itemAt(fn.mock.calls, 0)[1]?.body as string)).toEqual({
      expectedClearedBalance: -1_200_000,
      checkedAt: '2026-05-31T12:00:00.000Z',
      expectedRows: 3,
      expectedBillingDate: '2026-12-12',
    });
  });

  it('shows the server refusal when the payment is not cleared yet', async () => {
    const message = "Mark the card's payment cleared first, on this page.";
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 409,
        json: async () => ({ error: message, reason: 'paymentNotCleared' }),
      }))
    );
    render(<ReconcileAccount account={matchingBill({ reconcileCount: 2 })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile' }));
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reconcile' })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
  });

  it('shows a reconciled bill account as Reconciled to the bill', () => {
    render(
      <ReconcileAccount
        account={billView({ state: 'reconciled', reconciledAt: '2026-12-13T08:00:00.000Z' })}
      />
    );
    expect(screen.getByText('Reconciled to the 12 Dec bill')).toBeInTheDocument();
    // Its figures are the recorded bill's, so they stay.
    expect(screen.getByText('Bill of 12 Dec')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Bills compared' })).toBeInTheDocument();
    expect(screen.queryByText(BEFORE_RECONCILE)).toBeNull();
  });

  const BEFORE_RECONCILE =
    'The figures of this check are from before you reconciled. Check the balance again to see them as they are now.';

  it.each([
    ['adds up to less than the bill', { ...BILL, upToMilli: -1_150_000 }],
    ['is of another bill', { ...BILL, billingDate: '2026-11-12' }],
    ['found no bill', null],
  ])(
    'shows a sentence, and no figures or lists, when a reconciled check %s',
    (_name, storedBill) => {
      const row = (payee: string) => ({
        ynabId: payee,
        date: '2026-12-02',
        amountMilli: -50_000,
        payee,
      });
      render(
        <ReconcileAccount
          account={billView({
            state: 'reconciled',
            reconciledAt: '2026-12-13T08:00:00.000Z',
            laterBillCleared: 4,
            laterBillReconciled: 2,
            paymentsNotCleared: 3,
            check: reconcileCheck({
              basis: 'bill',
              providerBalanceMilli: null,
              bill: storedBill,
              atSourceNotInYnab: [row('Cafe Alex')],
              clearedInYnabNotAtSource: [row('Shop Sam')],
              pendingAtSource: [row('Kiosk 7102')],
              completedAtSourceUnclearedInYnab: [row('Store 7103')],
            }),
          })}
          onCheckAgain={vi.fn()}
        />
      );

      expect(screen.getByText(BEFORE_RECONCILE)).toBeInTheDocument();
      // The heading, the chip, Check again and when the check ran stay.
      expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual(['Visa 7101']);
      expect(screen.getByText('Reconciled to the 12 Dec bill')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
      expect(screen.getByText(/^Checked /)).toBeInTheDocument();
      expect(screen.queryByText(/₪/)).toBeNull();
      expect(screen.queryByText(/Bill of|YNAB up to|Difference|Provider balance/)).toBeNull();
      expect(screen.queryByText(/Cafe Alex|Shop Sam|Kiosk 7102|Store 7103/)).toBeNull();
      expect(screen.queryByText(/later bill/)).toBeNull();
    }
  );

  it('keeps the figures of a bill check that is not reconciled, whatever they add up to', () => {
    render(
      <ReconcileAccount
        account={matchingBill(
          { state: 'mismatch', differenceMilli: 50_000 },
          { bill: { ...BILL, upToMilli: -1_150_000 } }
        )}
      />
    );
    expect(screen.getByText('Bill of 12 Dec')).toBeInTheDocument();
    expect(screen.queryByText(BEFORE_RECONCILE)).toBeNull();
  });

  it('shows and sends what the dialog showed when it opened, whatever a refetch brings', async () => {
    const fn = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ reconciled: 2 }),
    }));
    vi.stubGlobal('fetch', fn);
    const listed = { ynabId: 't1', date: '2026-12-02', amountMilli: -5_000, payee: 'Shop Sam' };
    const { rerender } = render(
      <ReconcileAccount
        account={matchingBill({ reconcileCount: 2 }, { clearedInYnabNotAtSource: [listed] })}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile' }));
    const text = screen.getByRole('alertdialog').textContent;
    expect(text).toContain('Reconcile 2 rows up to the 12 Dec bill? They lock in YNAB.');
    expect(text).toContain('The balance matches, but 1 row above differs from the bank.');

    const nextBill = { billingDate: '2027-01-10', amountMilli: 900_000, upToMilli: -900_000 };
    const next = matchingBill(
      { reconcileCount: 7, billingDate: nextBill.billingDate, bill: nextBill },
      { bill: nextBill, providerBalanceMilli: -900_000, checkedAt: '2026-06-01T12:00:00.000Z' }
    );
    // Still matching, then not at all: neither changes the dialog nor closes it.
    for (const account of [next, { ...next, state: 'mismatch' as const }]) {
      rerender(<ReconcileAccount account={account} />);
      expect(screen.getByRole('alertdialog').textContent).toBe(text);
    }
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reconcile' })
    );

    expect(await screen.findByText('Reconciled 2 rows.')).toBeInTheDocument();
    expect(JSON.parse(itemAt(fn.mock.calls, 0)[1]?.body as string)).toEqual({
      expectedClearedBalance: -1_200_000,
      checkedAt: '2026-05-31T12:00:00.000Z',
      expectedRows: 2,
      expectedBillingDate: '2026-12-12',
    });
    // Closed for good: a later refetch does not open it again.
    rerender(<ReconcileAccount account={matchingBill({ reconcileCount: 2 })} />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('opens again with what the page shows then, after a cancel', () => {
    const { rerender } = render(<ReconcileAccount account={matchingBill({ reconcileCount: 2 })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    rerender(<ReconcileAccount account={matchingBill({ reconcileCount: 5 })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Reconcile 5 rows up to the 12 Dec');
  });
});

describe('Reconcile actions', () => {
  const MATCH = {
    state: 'matches' as const,
    differenceMilli: 0,
    check: reconcileCheck({
      providerBalanceMilli: -5_000,
      ynabClearedAtCheck: -5_000,
      checkedAt: '2026-05-31T12:00:00.000Z',
    }),
  };
  const STILL_LISTED =
    'A row changed here is still listed: the lists could not be matched with YNAB again. Check the balance again to refresh them.';
  const withRows = (over: Partial<ReturnType<typeof reconcileCheck>> = {}) =>
    view({ ...MATCH, check: { ...MATCH.check, ...over } });
  const yrow = (ynabId: string, payee: string, amountMilli = -2_000) => ({
    ynabId,
    date: '2026-05-10',
    amountMilli,
    payee,
  });

  /** A fetch stub that answers GET /api/reconcile with `views` and each POST with `post`. */
  function stubRoutes(
    views: () => ReconcileAccountView[],
    post: (url: string) => { status: number; body: unknown } = () => ({
      status: 200,
      body: { reconciled: 3, reconciledAt: 'x', clearedBalance: -5_000, changed: 1 },
    })
  ) {
    const fn = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const { status, body } = post(url);
        return { ok: status < 300, status, json: async () => body };
      }
      return { ok: true, status: 200, json: async () => ({ accounts: views() }) };
    });
    vi.stubGlobal('fetch', fn);
    return fn;
  }
  const posts = (fn: ReturnType<typeof stubRoutes>): [string, RequestInit][] =>
    (fn.mock.calls as unknown as [string, RequestInit | undefined][]).filter(
      (c): c is [string, RequestInit] => c[1]?.method === 'POST'
    );

  beforeEach(() => {
    nav.accountId = 'acct-1';
  });

  it.each(['mismatch', 'noBalance', 'stale', 'notChecked', 'reconciled'] as const)(
    'has no Reconcile button when the state is %s',
    (state) => {
      render(<ReconcileAccount account={view({ state })} />);
      expect(screen.queryByRole('button', { name: 'Reconcile' })).toBeNull();
    }
  );

  it('has a Reconcile button when the state is matches', () => {
    render(<ReconcileAccount account={view(MATCH)} />);
    expect(screen.getByRole('button', { name: 'Reconcile' })).toBeInTheDocument();
  });

  it('shows the reconciled chip with its date', () => {
    render(
      <ReconcileAccount
        account={view({ state: 'reconciled', reconciledAt: '2026-12-12T10:00:00.000Z' })}
      />
    );
    expect(screen.getByText('Reconciled 12 Dec')).toBeInTheDocument();
  });

  it('opens a dialog with the title, the amount inside dir="ltr" and the lock sentence', () => {
    render(<ReconcileAccount account={view(MATCH)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile' }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Reconcile Visa 7101?')).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Marks every cleared row of this account in YNAB as reconciled/)
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        /Reconciled rows lock in YNAB, and this app never un-reconciles them\./
      )
    ).toBeInTheDocument();
    expect(within(dialog).getByText('−₪5.00').closest('[dir="ltr"]')).not.toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Reconcile' })).toBeInTheDocument();
  });

  it('shows the differ line only when the lists are non-empty', () => {
    const { unmount } = render(<ReconcileAccount account={view(MATCH)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile' }));
    expect(screen.queryByText(/The balance matches, but/)).toBeNull();
    unmount();
    render(
      <ReconcileAccount
        account={withRows({
          clearedInYnabNotAtSource: [yrow('t1', 'Shop Sam')],
          pendingAtSource: [yrow('t2', 'Kiosk 7102')],
        })}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile' }));
    expect(
      screen.getByText('The balance matches, but 2 rows above differ from the bank.')
    ).toBeInTheDocument();
  });

  it('confirm POSTs the provider balance and checkedAt, then shows the count and refetches', async () => {
    const fn = stubRoutes(() => [view(MATCH)]);
    render(<ReconcilePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconcile' }));
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reconcile' })
    );
    expect(await screen.findByText('Reconciled 3 rows.')).toBeInTheDocument();
    const [url, init] = itemAt(posts(fn), 0);
    expect(url).toBe('/api/reconcile/acct-1');
    expect(JSON.parse(init.body as string)).toEqual({
      expectedClearedBalance: -5_000,
      checkedAt: '2026-05-31T12:00:00.000Z',
    });
    await waitFor(() =>
      expect(fn.mock.calls.filter(([, i]) => i?.method !== 'POST').length).toBeGreaterThan(1)
    );
  });

  it('shows a 409 refusal text as it is', async () => {
    stubRoutes(
      () => [view(MATCH)],
      () => ({ status: 409, body: { error: 'YNAB has changed since this check.', reason: 'x' } })
    );
    render(<ReconcilePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconcile' }));
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reconcile' })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'YNAB has changed since this check.'
    );
  });

  it('puts Mark uncleared on a row with a ynabId in the two cleared-in-YNAB lists', () => {
    render(
      <ReconcileAccount
        account={withRows({
          clearedInYnabNotAtSource: [
            yrow('t1', 'Shop Sam'),
            { date: '2026-05-10', amountMilli: -3_000, payee: 'No id' },
          ],
          pendingAtSource: [yrow('t2', 'Kiosk 7102')],
          completedAtSourceUnclearedInYnab: [yrow('t3', 'Store 7103')],
          atSourceNotInYnab: [{ date: '2026-05-10', amountMilli: -1, payee: 'Bank only' }],
        })}
      />
    );
    expect(screen.getAllByRole('button', { name: 'Mark uncleared' })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Mark cleared' })).toHaveLength(1);
  });

  it('Mark uncleared POSTs to /cleared, then the row reads Marked uncleared across the refetch', async () => {
    const fn = stubRoutes(() => [
      withRows({
        clearedInYnabNotAtSource: [yrow('t1', 'Shop Sam')],
        pendingAtSource: [yrow('t2', 'Kiosk 7102')],
      }),
    ]);
    render(<ReconcilePage />);
    const [first] = await screen.findAllByRole('button', { name: 'Mark uncleared' });
    expect(screen.queryByText(STILL_LISTED)).toBeNull();
    fireEvent.click(first as HTMLElement);
    expect(await screen.findByText('Marked uncleared')).toBeInTheDocument();
    const [url, init] = itemAt(posts(fn), 0);
    expect(url).toBe('/api/reconcile/acct-1/cleared');
    expect(JSON.parse(init.body as string)).toEqual({
      transactionIds: ['t1'],
      cleared: 'uncleared',
      checkedAt: '2026-05-31T12:00:00.000Z',
    });
    await waitFor(() =>
      expect(fn.mock.calls.filter(([, i]) => i?.method !== 'POST').length).toBeGreaterThan(1)
    );
    expect(screen.getAllByRole('button', { name: 'Mark uncleared' })).toHaveLength(1);
    expect(screen.getByText('Marked uncleared')).toBeInTheDocument();
    expect(screen.getByText(STILL_LISTED)).toBeInTheDocument();
    // The dialog's count no longer counts the changed row.
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile' }));
    expect(
      screen.getByText('The balance matches, but 1 row above differs from the bank.')
    ).toBeInTheDocument();
  });

  it('says the same of a card whose changed row is still listed', async () => {
    const BILL = { billingDate: '2026-12-12', amountMilli: 2_000, upToMilli: -2_000 };
    stubRoutes(() => [
      view({
        provider: 'isracard',
        state: 'matches',
        differenceMilli: 0,
        billingDate: BILL.billingDate,
        bill: BILL,
        billCandidates: [{ ...BILL, pendingPaymentsMilli: 0 }],
        check: reconcileCheck({
          basis: 'bill',
          providerBalanceMilli: null,
          bill: BILL,
          clearedInYnabNotAtSource: [yrow('t1', 'Shop Sam')],
        }),
      }),
    ]);
    render(<ReconcilePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Mark uncleared' }));
    expect(await screen.findByText('Marked uncleared')).toBeInTheDocument();
    expect(screen.getByText(STILL_LISTED)).toBeInTheDocument();
  });

  it('Mark cleared on a card payment does not ask for a new check', async () => {
    const BILL = { billingDate: '2026-12-12', amountMilli: 1_200_000, upToMilli: -1_250_000 };
    const payment = {
      id: 'pay1',
      date: '2026-12-01',
      amountMilli: 50_000,
      payee: 'Transfer : Bank',
    };
    let posted = false;
    const fn = stubRoutes(() => [
      view({
        provider: 'isracard',
        state: 'matches',
        differenceMilli: 0,
        billingDate: BILL.billingDate,
        bill: BILL,
        billCandidates: [{ ...BILL, pendingPaymentsMilli: posted ? 0 : 50_000 }],
        check: reconcileCheck({
          basis: 'bill',
          providerBalanceMilli: null,
          bill: BILL,
          paymentsToClear: posted ? [] : [payment],
          checkedAt: '2026-05-31T12:00:00.000Z',
        }),
      }),
    ]);
    render(<ReconcilePage />);
    const button = await screen.findByRole('button', { name: 'Mark cleared' });
    posted = true;
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Card payments to clear' })).toBeNull()
    );
    expect(itemAt(posts(fn), 0)[0]).toBe('/api/reconcile/acct-1/cleared');
    await waitFor(() =>
      expect(fn.mock.calls.filter(([, i]) => i?.method !== 'POST').length).toBeGreaterThan(1)
    );
    expect(screen.queryByText(/still listed/)).toBeNull();
    expect(screen.queryByText(/Check the balance again/)).toBeNull();
  });

  it('says the same of a card whose cleared payment is still listed', async () => {
    const BILL = { billingDate: '2026-12-12', amountMilli: 1_200_000, upToMilli: -1_250_000 };
    const payment = {
      id: 'pay1',
      date: '2026-12-01',
      amountMilli: 50_000,
      payee: 'Transfer : Bank',
    };
    stubRoutes(() => [
      view({
        provider: 'isracard',
        state: 'matches',
        differenceMilli: 0,
        billingDate: BILL.billingDate,
        bill: BILL,
        billCandidates: [{ ...BILL, pendingPaymentsMilli: 50_000 }],
        check: reconcileCheck({
          basis: 'bill',
          providerBalanceMilli: null,
          bill: BILL,
          paymentsToClear: [payment],
        }),
      }),
    ]);
    render(<ReconcilePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Mark cleared' }));
    expect(await screen.findByText(STILL_LISTED)).toBeInTheDocument();
  });

  it('drops a changed row the refetch no longer lists, with no still-listed note', async () => {
    let posted = false;
    const fn = stubRoutes(() => [
      withRows({
        clearedInYnabNotAtSource: posted ? [] : [yrow('t1', 'Shop Sam')],
        pendingAtSource: [yrow('t2', 'Kiosk 7102')],
      }),
    ]);
    render(<ReconcilePage />);
    const [first] = await screen.findAllByRole('button', { name: 'Mark uncleared' });
    posted = true;
    fireEvent.click(first as HTMLElement);
    await waitFor(() =>
      expect(fn.mock.calls.filter(([, i]) => i?.method !== 'POST').length).toBeGreaterThan(1)
    );
    await waitFor(() => expect(screen.queryByText('Shop Sam')).toBeNull());
    expect(screen.queryByText('Marked uncleared')).toBeNull();
    expect(screen.queryByText(/still listed|stay listed/)).toBeNull();
  });

  it('Mark cleared POSTs cleared and the row reads Marked cleared', async () => {
    const fn = stubRoutes(() => [
      withRows({ completedAtSourceUnclearedInYnab: [yrow('t3', 'Store 7103')] }),
    ]);
    render(<ReconcilePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Mark cleared' }));
    expect(await screen.findByText('Marked cleared')).toBeInTheDocument();
    const [, init] = itemAt(posts(fn), 0);
    expect(JSON.parse(init.body as string)).toMatchObject({
      transactionIds: ['t3'],
      cleared: 'cleared',
    });
  });

  it('Mark cleared on a card payment POSTs its id and it reads Marked cleared', async () => {
    const pay = { id: 'pay1', date: '2026-12-01', amountMilli: 50_000, payee: 'Transfer : Bank' };
    const BILL = { billingDate: '2026-12-12', amountMilli: 1_200_000, upToMilli: -1_250_000 };
    const fn = stubRoutes(() => [
      view({
        provider: 'isracard',
        state: 'matches',
        differenceMilli: 0,
        billingDate: BILL.billingDate,
        bill: BILL,
        billCandidates: [{ ...BILL, pendingPaymentsMilli: 50_000 }],
        check: reconcileCheck({
          basis: 'bill',
          providerBalanceMilli: null,
          bill: BILL,
          paymentsToClear: [pay],
        }),
      }),
    ]);
    render(<ReconcilePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Mark cleared' }));
    expect(await screen.findByText('Marked cleared')).toBeInTheDocument();
    expect(JSON.parse(itemAt(posts(fn), 0)[1].body as string)).toMatchObject({
      transactionIds: ['pay1'],
      cleared: 'cleared',
    });
    // A cleared payment is done; it never asks for a new check.
    expect(screen.queryByText(/keeps the lists as of the check/)).toBeNull();
  });

  it('shows a 409 from a row action as it is and keeps the button', async () => {
    stubRoutes(
      () => [withRows({ clearedInYnabNotAtSource: [yrow('t1', 'Shop Sam')] })],
      () => ({ status: 409, body: { error: 'Already changed. Check the balance again.' } })
    );
    render(<ReconcilePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Mark uncleared' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Already changed.');
    expect(screen.getByRole('button', { name: 'Mark uncleared' })).toBeInTheDocument();
    expect(screen.queryByText('Marked uncleared')).toBeNull();
  });

  it.each([502, 409])(
    'refetches after a %i from a row action, still showing the error',
    async (status) => {
      const fn = stubRoutes(
        () => [withRows({ clearedInYnabNotAtSource: [yrow('t1', 'Shop Sam')] })],
        () => ({ status, body: { error: 'Some rows changed. Check the balance again.' } })
      );
      render(<ReconcilePage />);
      fireEvent.click(await screen.findByRole('button', { name: 'Mark uncleared' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Some rows changed.');
      await waitFor(() =>
        expect(fn.mock.calls.filter(([, i]) => i?.method !== 'POST').length).toBeGreaterThan(1)
      );
      expect(screen.getByRole('alert')).toHaveTextContent('Some rows changed.');
    }
  );

  it('refetches after a 502 or a 409 from Reconcile, and not after a 500', async () => {
    for (const [status, refetches] of [
      [502, true],
      [409, true],
      [500, false],
    ] as const) {
      const fn = stubRoutes(
        () => [view(MATCH)],
        () => ({ status, body: { error: 'Refused.' } })
      );
      render(<ReconcilePage />);
      fireEvent.click(await screen.findByRole('button', { name: 'Reconcile' }));
      fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reconcile' })
      );
      expect(await screen.findByRole('alert')).toHaveTextContent('Refused.');
      await new Promise((r) => setTimeout(r, 20));
      const gets = fn.mock.calls.filter(([, i]) => i?.method !== 'POST').length;
      expect(gets > 1).toBe(refetches);
      expect(screen.getByRole('alert')).toHaveTextContent('Refused.');
      cleanup();
    }
  });

  const urlsRead = (fn: ReturnType<typeof stubRoutes>): string[] =>
    fn.mock.calls.filter(([, i]) => i?.method !== 'POST').map(([url]) => url);

  it('asks for its own account, on the first load and after a row click', async () => {
    const fn = stubRoutes(() => [withRows({ clearedInYnabNotAtSource: [yrow('t1', 'Shop Sam')] })]);
    render(<ReconcilePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Mark uncleared' }));
    await waitFor(() => expect(urlsRead(fn).length).toBe(2));
    expect(urlsRead(fn)).toEqual([
      '/api/reconcile?accountId=acct-1',
      '/api/reconcile?accountId=acct-1',
    ]);
  });

  describe('two reads answered out of order', () => {
    const named = (ynabAccountName: string) => ({
      ...withRows({
        clearedInYnabNotAtSource: [yrow('t1', 'Shop Sam')],
        pendingAtSource: [yrow('t2', 'Kiosk 7102')],
      }),
      ynabAccountName,
    });
    const heading = (name: string) => screen.queryByRole('heading', { level: 1, name });

    /** The page on its first read's answer, with two more reads sent by two row clicks. */
    async function twoReadsWaiting() {
      const reads: { answer: (name: string) => void; fail: () => void }[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn((_url: string, init?: RequestInit) => {
          const response = (body: unknown, status = 200) => ({
            ok: status < 300,
            status,
            json: async () => body,
          });
          if (init?.method === 'POST') return Promise.resolve(response({ changed: 1 }));
          return new Promise((resolve) =>
            reads.push({
              answer: (name) => resolve(response({ accounts: [named(name)] })),
              fail: () => resolve(response({ error: 'Failed' }, 500)),
            })
          );
        })
      );
      render(<ReconcilePage />);
      itemAt(reads, 0).answer('Visa 7101');
      const [first] = await screen.findAllByRole('button', { name: 'Mark uncleared' });
      fireEvent.click(first as HTMLElement);
      await waitFor(() => expect(reads.length).toBe(2));
      fireEvent.click(await screen.findByRole('button', { name: 'Mark uncleared' }));
      await waitFor(() => expect(reads.length).toBe(3));
      return { older: itemAt(reads, 1), newest: itemAt(reads, 2) };
    }

    it('drops the answer of an older read that arrives after a newer one', async () => {
      const { older, newest } = await twoReadsWaiting();

      await act(async () => newest.answer('Later 7103'));
      await act(async () => older.answer('Older 7102'));

      expect(heading('Later 7103')).toBeInTheDocument();
      expect(heading('Older 7102')).toBeNull();
    });

    it('drops it too when the newest read failed, and keeps the screen as it was', async () => {
      const { older, newest } = await twoReadsWaiting();

      await act(async () => newest.fail());
      await act(async () => older.answer('Older 7102'));

      expect(heading('Visa 7101')).toBeInTheDocument();
      expect(heading('Older 7102')).toBeNull();
      expect(screen.queryByText('Couldn’t load the balance check')).toBeNull();
    });
  });

  it('shows no row actions when the account is reconciled', () => {
    render(
      <ReconcileAccount
        account={withRows({
          clearedInYnabNotAtSource: [yrow('t1', 'Shop Sam')],
          completedAtSourceUnclearedInYnab: [yrow('t3', 'Store 7103')],
        })}
      />
    );
    expect(screen.getAllByRole('button', { name: /Mark (un)?cleared/ })).toHaveLength(2);
    cleanup();
    render(
      <ReconcileAccount
        account={{
          ...withRows({
            clearedInYnabNotAtSource: [yrow('t1', 'Shop Sam')],
            completedAtSourceUnclearedInYnab: [yrow('t3', 'Store 7103')],
          }),
          state: 'reconciled',
        }}
      />
    );
    expect(screen.queryByRole('button', { name: /Mark (un)?cleared/ })).toBeNull();
  });
});
