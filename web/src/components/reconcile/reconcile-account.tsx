'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { MonoTile, PROVIDERS } from '@/components/shared/provider-tile';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { ReconcileChip, billDayLabel } from '@/components/reconcile/reconcile-chip';
import {
  differingRows,
  postClearedChange,
  postReconcile,
  type BillConfirmation,
} from '@/lib/reconcile-client';
import type { ReconcileAccountView, ReconcileCheckView as CheckView } from '@/lib/reconcile-status';
import { toProviderKey } from '@sync/dashboard-view';
import { formatAmount, formatShekels } from '@sync/money-format';
import type { BalanceBasis } from '@sync/provider-balance';
import { agreesWithBill, type CheckRow, type ReconcileCheck } from '@sync/reconcile-check';

/** What the provider's balance means, one line per basis (`BALANCE_BASIS`). */
const BASIS_LINE: Record<BalanceBasis, string> = {
  bankBalance: "The bank's current balance.",
  bill: "The card's bill.",
  creditUsed: 'The credit used on the card.',
};

/** The sentence both confirm dialogs (this page's and the dashboard's) end on. */
export const RECONCILE_LOCK_SENTENCE =
  'Reconciled rows lock in YNAB, and this app never un-reconciles them.';

/** A count with its noun: `1 row`, `3 rows`. */
export const countOf = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** `12 Dec`, or the raw date text when it does not read as a date. */
const billDay = (billingDate: string): string => billDayLabel(billingDate) ?? billingDate;

type ClearedTarget = 'uncleared' | 'cleared';

/** What a list offers on a row that has a `ynabId`; absent → the list has no row action. */
interface RowAction {
  target: ClearedTarget;
  button: string;
  done: string;
}

const MARK_UNCLEARED: RowAction = {
  target: 'uncleared',
  button: 'Mark uncleared',
  done: 'Marked uncleared',
};
const MARK_CLEARED: RowAction = {
  target: 'cleared',
  button: 'Mark cleared',
  done: 'Marked cleared',
};

const ROW_LABEL: Record<NonNullable<CheckRow['label']>, string> = {
  ignored: 'Ignored',
  skippedByRule: 'Skipped by rule',
};

/**
 * What the confirm dialog says and sends, as it was when a person opened it. A refetch can land
 * while it is open, and a person confirms what they read: the server refuses what moved since.
 */
interface ReconcileConfirmation {
  accountId: string;
  accountName: string;
  balanceMilli: number;
  checkedAt: string;
  /** A card: its bill and how many rows would lock; null for a bank or Max account. */
  bill: BillConfirmation | null;
  /** How many listed rows differ from the bank. */
  differ: number;
}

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

/** What a bill account's check compared: the bills, each with its own difference. */
function BillsCompared({ account }: { account: ReconcileAccountView }) {
  return (
    <section className="rounded-2xl border border-border bg-surface p-5 shadow-[var(--sh-1)]">
      <h2 className="text-base font-bold tracking-tight">Bills compared</h2>
      <ul className="mt-2 divide-y divide-border">
        {account.billCandidates.map((c) => {
          const difference =
            c.upToMilli === null ? null : c.upToMilli + c.pendingPaymentsMilli + c.amountMilli;
          return (
            <li
              key={c.billingDate}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2 text-sm"
            >
              <span className="flex items-center gap-3">
                <span dir="ltr" className="font-mono tabular-nums text-text-secondary">
                  {billDay(c.billingDate)}
                </span>
                <Amount milli={-c.amountMilli} />
              </span>
              <span dir="ltr" className="text-text-secondary">
                {c.skipped === 'foreignCurrency'
                  ? 'skipped: foreign currency'
                  : difference === 0
                    ? 'Matches'
                    : `Off by ${formatShekels(Math.abs(difference ?? 0))}`}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function RowList({
  title,
  rows,
  note,
  action,
  changed,
  busy,
  onAct,
}: {
  title: string;
  rows: readonly CheckRow[];
  note?: ReactNode;
  action?: RowAction | undefined;
  /** The rows changed during this visit, by YNAB id. */
  changed?: ReadonlyMap<string, ClearedTarget>;
  busy?: boolean;
  onAct?: (ynabId: string, target: ClearedTarget) => void;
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
              <span className="flex items-center gap-3">
                {action && r.ynabId !== undefined && (
                  <RowActionControl
                    action={action}
                    row={r.ynabId}
                    changed={changed}
                    busy={busy === true}
                    onAct={onAct}
                  />
                )}
                <Amount milli={r.amountMilli} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RowActionControl({
  action,
  row,
  changed,
  busy,
  onAct,
}: {
  action: RowAction;
  row: string;
  changed: ReadonlyMap<string, ClearedTarget> | undefined;
  busy: boolean;
  onAct: ((ynabId: string, target: ClearedTarget) => void) | undefined;
}) {
  const done = changed?.get(row);
  if (done !== undefined) {
    return (
      <span className="text-xs font-semibold text-text-muted">
        {done === 'uncleared' ? MARK_UNCLEARED.done : MARK_CLEARED.done}
      </span>
    );
  }
  return (
    <Button size="sm" variant="outline" disabled={busy} onClick={() => onAct?.(row, action.target)}>
      {action.button}
    </Button>
  );
}

/** When the check ran and what it covered, or when a sync read the balance, in Israel time. */
function checkedLine(check: Pick<ReconcileCheck, 'checkedAt' | 'window' | 'savedBy'>): string {
  const at = new Date(check.checkedAt);
  const when = Number.isNaN(at.getTime())
    ? check.checkedAt
    : `${at.toLocaleDateString('en-GB', { timeZone: 'Asia/Jerusalem' })} ${at.toLocaleTimeString(
        'en-GB',
        { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' }
      )}`;
  if (check.savedBy === 'sync') return `Read by the sync on ${when}`;
  return `Checked ${when} · rows from ${check.window.start} to ${check.window.end}`;
}

/** What the page says in place of the comparison, with when the check ran under it. */
function InPlaceOfComparison({
  check,
  children,
}: {
  check: CheckView | null;
  children: ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-border bg-surface p-5 shadow-[var(--sh-1)]">
      <p className="text-sm text-text-secondary">{children}</p>
      {check !== null && <p className="mt-1 text-xs text-text-muted">{checkedLine(check)}</p>}
    </div>
  );
}

/** Says that the last sync's rows wait for review, with the way there; `ending` closes it. */
function WaitingNotice({ check, ending }: { check: CheckView | null; ending: string }) {
  return (
    <InPlaceOfComparison check={check}>
      <span>
        This account&apos;s last sync has rows waiting for review. Import or ignore them and finish
        the review{ending}
      </span>{' '}
      <Link href="/review" className="font-semibold text-primary hover:underline">
        Review
      </Link>
    </InPlaceOfComparison>
  );
}

const STALE_LINE = 'This check is over a day old, so YNAB may have changed since.';

/**
 * One account's balance check: the provider's balance against YNAB's cleared balance, then the
 * rows that explain the difference. A matching account has Reconcile; a listed row has a
 * cleared-status button (DECISIONS #157). The rows changed during this visit are kept in state:
 * the refetched view matches the lists again (DECISIONS #161), so a changed row drops off, and
 * one still listed reads as changed. The confirm dialog is open exactly while a snapshot of what
 * it showed exists, so a refetch neither changes, closes nor reopens it.
 * `onChanged` refetches the view; this component stays mounted across it.
 */
export function ReconcileAccount({
  account,
  onChanged,
  onCheckAgain,
}: {
  account: ReconcileAccountView;
  onChanged?: () => void;
  /** Start a new check of this account alone (a bank sign-in). Absent → no button. */
  onCheckAgain?: () => void;
}) {
  const { check } = account;
  const [confirm, setConfirm] = useState<ReconcileConfirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [changed, setChanged] = useState<ReadonlyMap<string, ClearedTarget>>(new Map());

  const providerBalance = check?.providerBalanceMilli ?? null;
  const bill = check?.basis === 'bill';
  const canReconcile = account.state === 'matches' && check !== null && providerBalance !== null;
  // A bill check reconciles its bill's rows and the payments it waits for; the server refuses a
  // click made before the payments are cleared (`paymentNotCleared`) and the page shows why.
  const billDate = bill ? (check?.bill?.billingDate ?? account.billingDate) : null;
  const billRows = account.reconcileCount + (check?.paymentsToClear.length ?? 0);
  // The payments listed to clear are among those counted as not cleared (one rule, stopped at
  // this bill); the rest pay a later bill, and the page has nothing to do about them yet.
  const laterBillPayments = Math.max(
    0,
    account.paymentsNotCleared - (check?.paymentsToClear.length ?? 0)
  );
  const differ = check ? differingRows(check, new Set(changed.keys())) : 0;
  // The server compares the check again after a change, so a changed row or payment normally drops
  // off; one still listed means that could not be done (YNAB unreadable, or a check kept without
  // its rows or bills).
  const changedStillListed =
    check !== null &&
    ([
      ...check.clearedInYnabNotAtSource,
      ...check.pendingAtSource,
      ...check.completedAtSourceUnclearedInYnab,
    ].some((row) => row.ynabId !== undefined && changed.has(row.ynabId)) ||
      check.paymentsToClear.some((payment) => changed.has(payment.id)));
  const reconciled = account.state === 'reconciled';
  // Reconciled by its record alone (the check is stale, or YNAB could not be read): its figures
  // are from before the reconcile and would contradict the chip.
  const figuresOutdated = bill && check !== null && reconciled && !agreesWithBill(check, account);
  const providerKey = toProviderKey(account.provider);
  // The server refuses a check while the last sync's rows wait, so none is offered.
  const waiting = account.waitingRows === true;
  const startCheck = providerKey !== null && !waiting ? onCheckAgain : undefined;
  // The rows a sync fetched are in the balance it read, imported since or not. A later sync's are
  // not, when it saved no balance of its own.
  const bySync = check?.savedBy === 'sync';
  const laterSync =
    account.laterSync === true &&
    startCheck !== undefined &&
    (account.state === 'matches' || account.state === 'mismatch');
  const movedSinceCheck =
    check !== null && !bySync && account.liveClearedMilli !== check.ynabClearedAtCheck;

  const openConfirm = () => {
    if (!check || providerBalance === null) return;
    setConfirm({
      accountId: account.ynabAccountId,
      accountName: account.ynabAccountName,
      balanceMilli: providerBalance,
      checkedAt: check.checkedAt,
      bill: billDate === null ? null : { expectedRows: billRows, expectedBillingDate: billDate },
      differ,
    });
  };

  /** The error stays on screen while the view is read again. */
  const showFailure = (result: { error: string; status: number }) => {
    setError(result.error);
    // A 409 mostly means the page is out of date; after a 502 the change may have landed in part.
    if (result.status === 409 || result.status === 502) onChanged?.();
  };

  const reconcile = async (confirmed: ReconcileConfirmation) => {
    setBusy(true);
    setError(null);
    setDone(null);
    const result = await postReconcile(
      confirmed.accountId,
      confirmed.balanceMilli,
      confirmed.checkedAt,
      confirmed.bill ?? undefined
    );
    setBusy(false);
    if (result.ok) {
      setDone(`Reconciled ${countOf(result.reconciled, 'row')}.`);
      onChanged?.();
    } else {
      showFailure(result);
    }
  };

  const changeRow = async (ynabId: string, target: ClearedTarget) => {
    if (!check) return;
    setBusy(true);
    setError(null);
    setDone(null);
    const result = await postClearedChange(
      account.ynabAccountId,
      [ynabId],
      target,
      check.checkedAt
    );
    setBusy(false);
    if (result.ok) {
      setChanged((prev) => new Map(prev).set(ynabId, target));
      onChanged?.();
    } else {
      showFailure(result);
    }
  };

  const rowActionsOn = !reconciled;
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
        <ReconcileChip
          state={account.state}
          differenceMilli={account.differenceMilli}
          reconciledAt={account.reconciledAt}
          billingDate={account.billingDate}
          paymentsToClear={check?.paymentsToClear.length ?? 0}
          notCompared={account.notCompared === true}
        />
        {startCheck && (
          <Button variant="outline" disabled={busy} onClick={startCheck}>
            {check === null && account.notCompared !== true ? 'Check balance' : 'Check again'}
          </Button>
        )}
        {canReconcile && (
          <Button disabled={busy} onClick={openConfirm}>
            Reconcile
          </Button>
        )}
      </div>

      {done && (
        <p role="status" className="text-sm font-semibold text-[color:var(--pos-ink)]">
          {done}
        </p>
      )}
      {error && (
        <p role="alert" className="break-words text-sm text-[color:var(--warn-ink)]">
          {error}
        </p>
      )}
      {confirm !== null && (
        <AlertDialog open onOpenChange={(open) => !open && setConfirm(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Reconcile {confirm.accountName}?</AlertDialogTitle>
              {confirm.bill !== null ? (
                <AlertDialogDescription>
                  Reconcile {countOf(confirm.bill.expectedRows, 'row')} up to the{' '}
                  {billDay(confirm.bill.expectedBillingDate)} bill? They lock in YNAB.
                </AlertDialogDescription>
              ) : (
                <AlertDialogDescription>
                  Marks every cleared row of this account in YNAB as reconciled, at a cleared
                  balance of <Amount milli={confirm.balanceMilli} />. {RECONCILE_LOCK_SENTENCE}
                </AlertDialogDescription>
              )}
              {confirm.differ > 0 && (
                <p className="text-sm font-semibold text-[color:var(--warn-ink)]">
                  The balance matches, but {countOf(confirm.differ, 'row')} above{' '}
                  {confirm.differ === 1 ? 'differs' : 'differ'} from the bank.
                </p>
              )}
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
              <AlertDialogAction disabled={busy} onClick={() => void reconcile(confirm)}>
                Reconcile
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}

      {/* A reconciled account keeps its figures below; there the check's time is said once. */}
      {waiting && reconciled && <WaitingNotice check={null} ending="." />}
      {waiting && !reconciled ? (
        <WaitingNotice
          check={check}
          // Only a fresh balance a sync read is compared by itself once the review is done.
          ending={
            bySync && account.state === 'waitingReview'
              ? ', and its balance is compared without another sign-in.'
              : ' first.'
          }
        />
      ) : check === null && waiting ? null : check === null ? (
        <p className="rounded-2xl border border-border bg-surface p-5 text-sm text-text-secondary shadow-[var(--sh-1)]">
          {account.notCompared === true
            ? 'YNAB could not be read, so this balance was not compared yet. Reload the page.'
            : 'This account has not been checked yet. Check it to read its balance; that signs in to the bank once.'}
        </p>
      ) : bySync && account.state === 'stale' ? (
        <InPlaceOfComparison check={check}>{STALE_LINE}</InPlaceOfComparison>
      ) : figuresOutdated ? (
        <InPlaceOfComparison check={check}>
          {waiting
            ? 'The figures of this check are from before you reconciled.'
            : account.readFailed === true
              ? 'The figures of this check are from before you reconciled, and YNAB could not be read to compare it again. Reload the page.'
              : 'The figures of this check are from before you reconciled. Check the balance again to see them as they are now.'}
        </InPlaceOfComparison>
      ) : (
        <>
          <div className="rounded-2xl border border-border bg-surface p-5 shadow-[var(--sh-1)]">
            {bill && check.bill !== null ? (
              <div
                className={`grid grid-cols-1 gap-3 ${
                  check.paymentsToClear.length > 0 ? 'sm:grid-cols-4' : 'sm:grid-cols-3'
                }`}
              >
                <Balance label={`Bill of ${billDay(check.bill.billingDate)}`}>
                  <Amount milli={-check.bill.amountMilli} />
                </Balance>
                <Balance label="YNAB up to that bill">
                  <Amount milli={check.bill.upToMilli} />
                </Balance>
                {check.paymentsToClear.length > 0 && (
                  <Balance label="Payments to clear">
                    <Amount
                      milli={check.paymentsToClear.reduce((sum, p) => sum + p.amountMilli, 0)}
                    />
                  </Balance>
                )}
                <Balance label="Difference">
                  {account.differenceMilli === null ? (
                    <span className="text-text-muted">—</span>
                  ) : (
                    <Amount milli={account.differenceMilli} />
                  )}
                </Balance>
              </div>
            ) : (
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
            )}
            <p className="mt-3 text-sm text-text-secondary">{BASIS_LINE[check.basis]}</p>
            <p className="mt-1 text-xs text-text-muted">{checkedLine(check)}</p>
            {movedSinceCheck && (
              <p className="mt-1 text-xs text-text-muted">YNAB has changed since this check.</p>
            )}
            {/* A bank balance is the one read at the check: rows imported later are not in it. */}
            {!bill && account.state === 'mismatch' && movedSinceCheck && (
              <p className="mt-1 text-xs text-text-muted">
                Rows you imported after it are not in the provider balance above. Check again to
                read the balance now.
              </p>
            )}
            {laterSync && (
              <p className="mt-1 text-xs text-text-muted">
                Rows from a later sync are not in this balance. Check again to compare them.
              </p>
            )}
            {account.state === 'mismatch' && account.shortWindow === true && (
              <p className="mt-1 text-xs text-text-muted">
                This compares the rows of your last sync, which may not reach the bill before this
                one. Check again to compare them all.
              </p>
            )}
            {account.state === 'stale' && (
              <p className="mt-1 text-xs text-text-muted">{STALE_LINE}</p>
            )}
            {account.listsNotCompared === true && (
              <p className="mt-1 text-xs text-text-muted">
                The rows of this sync were not compared with YNAB, so none are listed.
              </p>
            )}
          </div>

          {bill && account.billCandidates.length > 0 && <BillsCompared account={account} />}
          {bill && account.laterBillCleared > 0 && (
            <p className="text-sm text-text-secondary">
              {account.laterBillCleared === 1
                ? '1 row on a later bill stays cleared'
                : `${account.laterBillCleared} rows on later bills stay cleared`}
            </p>
          )}
          {bill && account.laterBillReconciled > 0 && (
            <p className="text-sm text-text-secondary">
              {account.laterBillReconciled === 1
                ? '1 row reconciled on a later bill'
                : `${account.laterBillReconciled} rows reconciled on a later bill`}
            </p>
          )}
          {bill && laterBillPayments > 0 && (
            <p className="text-sm text-text-secondary">
              {laterBillPayments === 1
                ? '1 card payment toward a later bill is not cleared in YNAB'
                : `${laterBillPayments} card payments toward later bills are not cleared in YNAB`}
            </p>
          )}
          {changedStillListed && (
            <p className="text-sm text-text-secondary">
              A row changed here is still listed: the lists could not be matched with YNAB again.
              Check the balance again to refresh them.
            </p>
          )}
          {account.listsNotCompared !== true && (
            <>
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
              <RowList
                title="Cleared in YNAB, not at the bank"
                rows={check.clearedInYnabNotAtSource}
                action={rowActionsOn ? MARK_UNCLEARED : undefined}
                changed={changed}
                busy={busy}
                onAct={(id, target) => void changeRow(id, target)}
              />
              <RowList
                title="Pending at the bank, cleared in YNAB"
                rows={check.pendingAtSource}
                action={rowActionsOn ? MARK_UNCLEARED : undefined}
                changed={changed}
                busy={busy}
                onAct={(id, target) => void changeRow(id, target)}
              />
              {bill && rowActionsOn && check.paymentsToClear.length > 0 && (
                <RowList
                  title="Card payments to clear"
                  rows={check.paymentsToClear.map((p) => ({
                    ynabId: p.id,
                    date: p.date,
                    amountMilli: p.amountMilli,
                    payee: p.payee,
                  }))}
                  action={MARK_CLEARED}
                  changed={changed}
                  busy={busy}
                  onAct={(id, target) => void changeRow(id, target)}
                />
              )}
              <RowList
                title="Done at the bank, uncleared in YNAB"
                rows={check.completedAtSourceUnclearedInYnab}
                action={rowActionsOn ? MARK_CLEARED : undefined}
                changed={changed}
                busy={busy}
                onAct={(id, target) => void changeRow(id, target)}
              />

              {/* A bill check counts the card's payments by its bill rules, so its row
                  comparison's transfer count is not shown: those transfers were checked. */}
              {!bill && (
                <p className="text-sm text-text-muted">
                  {check.transfersNotChecked}{' '}
                  {check.transfersNotChecked === 1 ? 'transfer' : 'transfers'} not checked
                </p>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
