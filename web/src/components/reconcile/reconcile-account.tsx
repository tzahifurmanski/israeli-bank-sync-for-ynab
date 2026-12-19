'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { MonoTile, PROVIDERS } from '@/components/shared/provider-tile';
import { ReconcileChip } from '@/components/reconcile/reconcile-chip';
import type { ReconcileAccountView } from '@/lib/reconcile-status';
import { toProviderKey } from '@sync/dashboard-view';
import { formatAmount } from '@sync/money-format';
import type { BalanceBasis } from '@sync/provider-balance';
import type { CheckRow, ReconcileCheck } from '@sync/reconcile-check';

/** What the provider's balance means, one line per basis (`BALANCE_BASIS`). */
const BASIS_LINE: Record<BalanceBasis, string> = {
  bankBalance: "The bank's current balance.",
  nextCharge: "The card's next charge.",
  creditUsed: 'The credit used on the card.',
  cardList: 'The amount on the card list.',
};

const ROW_LABEL: Record<NonNullable<CheckRow['label']>, string> = {
  ignored: 'Ignored',
  skippedByRule: 'Skipped by rule',
};

/** An amount, always left-to-right so its sign and shekel sign keep their place in Hebrew pages. */
function Amount({ milli }: { milli: number }) {
  const { text, tone } = formatAmount(milli);
  return (
    <span
      dir="ltr"
      className={
        tone === 'in'
          ? 'font-mono tabular-nums text-[color:var(--pos-ink)]'
          : 'font-mono tabular-nums'
      }
    >
      {text}
    </span>
  );
}

function Balance({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-xl bg-surface-raised px-4 py-3">
      <span className="text-xs font-semibold uppercase tracking-[0.06em] text-text-muted">
        {label}
      </span>
      <span className="text-xl font-bold">{children}</span>
    </div>
  );
}

function RowList({
  title,
  rows,
  note,
}: {
  title: string;
  rows: readonly CheckRow[];
  note?: ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-border bg-surface p-5 shadow-[var(--sh-1)]">
      <div className="flex items-baseline gap-2">
        <h2 className="text-base font-bold tracking-tight">{title}</h2>
        <span className="text-sm font-semibold text-text-muted">{rows.length}</span>
      </div>
      {note}
      {rows.length === 0 ? (
        <p className="mt-2 text-sm text-text-muted">None</p>
      ) : (
        <ul className="mt-2 divide-y divide-border">
          {rows.map((r, i) => (
            <li
              key={`${r.ynabId ?? 'bank'}-${r.date}-${r.amountMilli}-${i}`}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2 text-sm"
            >
              <span className="flex min-w-0 items-center gap-3">
                <span dir="ltr" className="shrink-0 font-mono tabular-nums text-text-secondary">
                  {r.date}
                </span>
                <span dir="auto" className="min-w-0 break-words">
                  {r.payee}
                </span>
                {r.label && (
                  <span className="shrink-0 rounded-full bg-warning/12 px-2 py-0.5 text-xs font-semibold text-[color:var(--warn-ink)]">
                    {ROW_LABEL[r.label]}
                  </span>
                )}
              </span>
              <Amount milli={r.amountMilli} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** When the check ran and what it covered, in Israel time. */
function checkedLine(check: ReconcileCheck): string {
  const at = new Date(check.checkedAt);
  const when = Number.isNaN(at.getTime())
    ? check.checkedAt
    : `${at.toLocaleDateString('en-GB', { timeZone: 'Asia/Jerusalem' })} ${at.toLocaleTimeString(
        'en-GB',
        { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' }
      )}`;
  return `Checked ${when} · rows from ${check.window.start} to ${check.window.end}`;
}

/**
 * One account's balance check: the provider's balance against YNAB's cleared balance, then the
 * rows that explain the difference. Read-only: PR A writes nothing to YNAB, so there is no button.
 */
export function ReconcileAccount({ account }: { account: ReconcileAccountView }) {
  const { check } = account;
  const providerKey = toProviderKey(account.provider);
  // A left-out row of ₪0 does not keep the balance from matching, so it earns no note.
  const labelled =
    check?.atSourceNotInYnab.some((r) => r.label !== undefined && r.amountMilli !== 0) ?? false;

  return (
    <div className="mx-auto flex max-w-[880px] flex-col gap-5 px-7 pb-14 pt-7">
      <Link
        href="/"
        className="inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline"
      >
        <ArrowLeft className="size-4" /> Dashboard
      </Link>

      <div className="flex flex-wrap items-center gap-4">
        {providerKey && <MonoTile provider={providerKey} />}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h1 className="text-2xl font-extrabold tracking-tight">{account.ynabAccountName}</h1>
          {providerKey && (
            <span className="text-sm text-text-secondary">{PROVIDERS[providerKey].label}</span>
          )}
        </div>
        <ReconcileChip state={account.state} differenceMilli={account.differenceMilli} />
      </div>

      {check === null ? (
        <p className="rounded-2xl border border-border bg-surface p-5 text-sm text-text-secondary shadow-[var(--sh-1)]">
          This account has not been checked yet. Use Check balances on the dashboard to read its
          balance.
        </p>
      ) : (
        <>
          <div className="rounded-2xl border border-border bg-surface p-5 shadow-[var(--sh-1)]">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Balance label="Provider balance">
                {check.providerBalanceMilli === null ? (
                  <span className="text-base text-text-secondary">No balance from provider</span>
                ) : (
                  <Amount milli={check.providerBalanceMilli} />
                )}
              </Balance>
              <Balance label="YNAB cleared balance">
                <Amount milli={account.liveClearedMilli} />
              </Balance>
              <Balance label="Difference">
                {account.differenceMilli === null ? (
                  <span className="text-text-muted">—</span>
                ) : (
                  <Amount milli={account.differenceMilli} />
                )}
              </Balance>
            </div>
            <p className="mt-3 text-sm text-text-secondary">{BASIS_LINE[check.basis]}</p>
            <p className="mt-1 text-xs text-text-muted">{checkedLine(check)}</p>
            {account.liveClearedMilli !== check.ynabClearedAtCheck && (
              <p className="mt-1 text-xs text-text-muted">YNAB has changed since this check.</p>
            )}
            {account.state === 'stale' && (
              <p className="mt-1 text-xs text-text-muted">
                This check is over an hour old, so YNAB may have changed since.
              </p>
            )}
          </div>

          <RowList
            title="At the bank, not in YNAB"
            rows={check.atSourceNotInYnab}
            note={
              labelled ? (
                <p className="mt-2 text-sm text-text-secondary">
                  Rows marked Ignored or Skipped by rule were left out of YNAB on purpose. The
                  account cannot match while they are left out.
                </p>
              ) : undefined
            }
          />
          <RowList title="Cleared in YNAB, not at the bank" rows={check.clearedInYnabNotAtSource} />
          <RowList title="Pending at the bank, cleared in YNAB" rows={check.pendingAtSource} />
          <RowList
            title="Done at the bank, uncleared in YNAB"
            rows={check.completedAtSourceUnclearedInYnab}
          />

          <p className="text-sm text-text-muted">
            {check.transfersNotChecked} {check.transfersNotChecked === 1 ? 'transfer' : 'transfers'}{' '}
            not checked
          </p>
        </>
      )}
    </div>
  );
}
