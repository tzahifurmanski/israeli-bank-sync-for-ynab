// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import { reconcileCheck } from '@sync/test-support';
import type { ReconcileAccountView } from '@/lib/reconcile-status';
import { ReconcileAccount } from './reconcile-account';
import ReconcilePage from '@/app/reconcile/[accountId]/page';

const nav = vi.hoisted(() => ({ accountId: 'acct-1' }));
vi.mock('next/navigation', () => ({ useParams: () => ({ accountId: nav.accountId }) }));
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
      nextCharge: "The card's next charge.",
      creditUsed: 'The credit used on the card.',
      cardList: 'The amount on the card list.',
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
