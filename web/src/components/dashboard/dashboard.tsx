'use client';

/* ============================================================
   The command-center home. Presentational — feed it `accounts`
   (from GET /api/dashboard, derived by @sync/dashboard-view) and
   the action callbacks. Adapted from the design handoff drop-in;
   PROVIDERS/MonoTile/ProviderKey now come from the shared tile and
   DashAccount from the pure view-model (single source of truth).
   ============================================================ */

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import {
  RefreshCw,
  ArrowRight,
  Wallet,
  Landmark,
  CreditCard,
  Clock,
  ShieldCheck,
  Check,
  User,
  Scale,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useGreeting } from '@/hooks/use-greeting';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { MonoTile, PROVIDERS } from '@/components/shared/provider-tile';
import { ReconcileChip, type ReconcileChipData } from '@/components/reconcile/reconcile-chip';
import { checkedAtLabel, planBalanceCheck } from '@/lib/balance-check-plan';
import { ReconcileAll, type ReconcileAllView } from '@/components/dashboard/reconcile-all';
import { MONTHS_OPTIONS, monthsLabel } from '@/lib/sync-months';
import type { DashAccount } from '@sync/dashboard-view';

/**
 * Pill hues for the owners, in order of first appearance, so two owners get different colours
 * whatever their names (owner names come from `config/accounts.json`; nothing in the code
 * knows them). Same lightness and chroma for every hue, so the pill's contrast does not
 * depend on which hue an owner gets.
 */
const OWNER_HUES = [280, 330, 200, 150, 60, 20] as const;

export function ownerHues(owners: readonly string[]): Map<string, number> {
  const hues = new Map<string, number>();
  for (const owner of owners) {
    if (owner === 'Shared' || hues.has(owner)) continue;
    // The modulo keeps the index in range; the fallback is for the type, never taken.
    hues.set(owner, OWNER_HUES[hues.size % OWNER_HUES.length] ?? OWNER_HUES[0]);
  }
  return hues;
}

const OwnerHueContext = createContext<ReadonlyMap<string, number>>(new Map());

function Owner({ name }: { name: string }) {
  const hues = useContext(OwnerHueContext);
  if (name === 'Shared') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface-raised px-2 py-0.5 text-xs font-semibold text-text-secondary">
        <User className="size-3" /> Shared
      </span>
    );
  }
  const hue = hues.get(name) ?? OWNER_HUES[0];
  return (
    <span
      className="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-semibold"
      style={{ background: `oklch(0.95 0.03 ${hue})`, color: `oklch(0.45 0.12 ${hue})` }}
    >
      {name}
    </span>
  );
}

function StatePill({ a }: { a: DashAccount }) {
  if (a.state === 'review')
    return (
      <Pill tone="warn" dot>
        {a.pending} to review
      </Pill>
    );
  if (a.state === 'stale') return <Pill tone="neutral">Needs sync</Pill>;
  return (
    <Pill tone="pos" dot>
      Up to date
    </Pill>
  );
}

function Pill({
  tone,
  dot,
  children,
}: {
  tone: 'warn' | 'pos' | 'neutral';
  dot?: boolean;
  children: React.ReactNode;
}) {
  const map = {
    warn: 'bg-warning/12 text-[color:var(--warn-ink)]',
    pos: 'bg-success/12 text-[color:var(--pos-ink)]',
    neutral: 'bg-surface-raised text-text-secondary',
  } as const;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold',
        map[tone]
      )}
    >
      {dot && <i className="size-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

function SummaryCard({
  tone,
  icon: Icon,
  big,
  label,
  sub,
}: {
  tone: 'warn' | 'pos' | 'neutral';
  icon: React.ElementType;
  big: number;
  label: string;
  sub: string;
}) {
  const bg = {
    warn: 'bg-warning/12 text-[color:var(--warn-ink)]',
    pos: 'bg-success/12 text-[color:var(--pos-ink)]',
    neutral: 'bg-surface-raised text-text-secondary',
  }[tone];
  return (
    <div className="rounded-2xl border border-border bg-surface p-5 shadow-[var(--sh-1)]">
      <div className="flex items-center gap-3">
        <div className={cn('grid size-10 shrink-0 place-items-center rounded-xl', bg)}>
          <Icon className="size-5" />
        </div>
        <div>
          <div className="flex items-baseline gap-1.5">
            <span className="text-[28px] font-extrabold tracking-tight tabular-nums">{big}</span>
            <span className="text-sm text-text-secondary">{label}</span>
          </div>
          <span className="text-xs text-text-muted">{sub}</span>
        </div>
      </div>
    </div>
  );
}

function AcctRow({
  a,
  reconcile,
  onReview,
  onSync,
}: {
  a: DashAccount;
  reconcile: ReconcileChipData | undefined;
  onReview: (id: string) => void;
  onSync: (id: string) => void;
}) {
  const p = PROVIDERS[a.provider];
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl px-4 py-3.5 transition-colors hover:bg-surface-raised">
      <div className="flex min-w-0 flex-1 basis-56 items-center gap-3">
        <MonoTile provider={a.provider} />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 sm:flex-nowrap">
            <span className="min-w-0 sm:truncate text-[15px] font-bold" title={a.name}>
              {a.name}
            </span>
            <Owner name={a.owner} />
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 overflow-hidden sm:flex-nowrap sm:whitespace-nowrap text-[12.5px] text-text-secondary">
            <span>{p.label}</span>
            <span className="text-text-muted">·</span>
            <span className="flex items-center gap-1">
              <Clock className="size-3" />
              {a.lastSync}
            </span>
          </div>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-3">
        {reconcile && (
          <ReconcileChip
            state={reconcile.state}
            differenceMilli={reconcile.differenceMilli}
            reconciledAt={reconcile.reconciledAt ?? null}
            billingDate={reconcile.billingDate ?? null}
            paymentsToClear={reconcile.paymentsToClear ?? 0}
            notCompared={reconcile.notCompared === true}
            accountName={a.name}
            href={`/reconcile/${encodeURIComponent(a.id)}`}
          />
        )}
        <StatePill a={a} />
        {a.state === 'review' ? (
          <button
            onClick={() => onReview(a.id)}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary-soft-2 px-3 text-sm font-semibold text-[color:var(--brand-ink)] transition-colors hover:brightness-95"
          >
            Review <ArrowRight className="size-4" />
          </button>
        ) : (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Sync this account"
            title="Sync this account"
            onClick={() => onSync(a.id)}
          >
            <RefreshCw className="size-4" />
          </Button>
        )}
      </div>
    </div>
  );
}

function AcctGroup({
  title,
  icon: Icon,
  items,
  reconcile,
  onReview,
  onSync,
}: {
  title: string;
  icon: React.ElementType;
  items: DashAccount[];
  reconcile: ReadonlyMap<string, ReconcileChipData>;
  onReview: (id: string) => void;
  onSync: (id: string) => void;
}) {
  return (
    <div className="rounded-2xl border border-border bg-surface p-2 shadow-[var(--sh-1)]">
      <div className="flex items-center gap-2 px-3.5 pb-2 pt-3">
        <Icon className="size-4 text-text-muted" />
        <span className="text-base font-bold tracking-tight">{title}</span>
        <span className="text-sm font-semibold text-text-muted">{items.length}</span>
      </div>
      <div className="flex flex-col gap-0.5">
        {items.map((a) => (
          <AcctRow
            key={a.id}
            a={a}
            reconcile={reconcile.get(a.id)}
            onReview={onReview}
            onSync={onSync}
          />
        ))}
      </div>
    </div>
  );
}

export interface DashboardProps {
  accounts: DashAccount[];
  budgetName: string;
  /**
   * Lookback window for the next sync (1–12). Applies to "Sync all" AND per-row syncs.
   * "Sync all" asks for confirmation when it is more than 1 month.
   */
  months: number;
  onMonthsChange: (months: number) => void;
  onSyncAll: () => void;
  onReviewAll: (ids: string[]) => void;
  onReview: (id: string) => void;
  onSyncOne: (id: string) => void;
  /** Start a balance check over these accounts. Absent → no "Check balances" button. */
  onCheck?: (ids: string[]) => void;
  /** Each account's balance state (`GET /api/reconcile`); absent → no chips. */
  reconcile?: readonly ReconcileAllView[];
  /** When `reconcile` was read; absent → no result is reused and a check covers every account. */
  reconcileReadAt?: number;
  /** The states are still being read: the check button waits, so it never repeats a current check. */
  reconcileLoading?: boolean;
  /** Called once "Reconcile all matching" has finished, so the screen reads the states again. */
  onReconciled?: () => void;
  /** Why the balance state could not be read (a configuration problem); shown instead of chips. */
  reconcileError?: string;
  /** Quiet content under the accounts (the configuration-files disclosure). */
  footer?: ReactNode;
}

export function Dashboard({
  accounts,
  budgetName,
  months,
  onMonthsChange,
  onSyncAll,
  onReviewAll,
  onReview,
  onSyncOne,
  onCheck,
  reconcile,
  reconcileReadAt,
  reconcileLoading = false,
  onReconciled,
  reconcileError,
  footer,
}: DashboardProps) {
  const needReview = accounts.filter((a) => a.state === 'review');
  const needSync = accounts.filter((a) => a.state === 'stale');
  const fresh = accounts.filter((a) => a.state === 'fresh');
  const pendingTotal = needReview.reduce((s, a) => s + a.pending, 0);
  const banks = accounts.filter((a) => a.kind === 'bank');
  const cards = accounts.filter((a) => a.kind === 'card');

  // The months choice is sticky for the session, so a long window picked earlier is easy to
  // launch for every account by accident. Anything over 1 month asks first, naming the window.
  const [confirmSyncAll, setConfirmSyncAll] = useState(false);
  const windowLabel = monthsLabel(months);
  const requestSyncAll = () => (months > 1 ? setConfirmSyncAll(true) : onSyncAll());

  const accountIds = useMemo(() => accounts.map((a) => a.id), [accounts]);
  // A current check is reused (DECISIONS #168): only the accounts without one are signed in to,
  // unless the person asks for a new check.
  const checkPlan = useMemo(
    () =>
      reconcileReadAt === undefined
        ? null
        : planBalanceCheck(accountIds, reconcile ?? [], reconcileReadAt),
    [accountIds, reconcile, reconcileReadAt]
  );
  const reused = checkPlan?.reused ?? 0;
  const nothingDue = checkPlan !== null && checkPlan.due.length === 0;
  // An account whose rows wait for review is in neither list: the button never promises to check it.
  const againIds = checkPlan?.checkable ?? accountIds;
  const buttonIds = checkPlan === null || nothingDue ? againIds : checkPlan.due;
  const allReused = reused > 0 && reused === accountIds.length;
  /** ` (2)` when a button covers only some of the accounts. */
  const countNote = (ids: readonly string[]): string =>
    ids.length > 0 && ids.length < accountIds.length ? ` (${ids.length})` : '';
  // With no account to check, the button is disabled and this says what each one waits for.
  const noCheckReason =
    accountIds.length > 0 && buttonIds.length === 0
      ? [
          ...(reconcile?.some((r) => r.waitingRows === true)
            ? ['Finish the waiting reviews first: their rows are not in YNAB yet.']
            : []),
          ...(reconcile?.some((r) => r.notCompared === true)
            ? ['YNAB could not be read to compare the balances. Reload the page.']
            : []),
        ].join(' ')
      : null;
  const reconcileById = useMemo(
    () => new Map((reconcile ?? []).map((r) => [r.ynabAccountId, r])),
    [reconcile]
  );

  const hues = useMemo(() => ownerHues(accounts.map((a) => a.owner)), [accounts]);
  const greeting = useGreeting();
  return (
    <OwnerHueContext.Provider value={hues}>
      <div className="mx-auto max-w-[1180px] px-7 pb-16 pt-8">
        {/* Hero */}
        <div className="mb-7 flex flex-wrap items-start justify-between gap-5">
          <div className="flex flex-col gap-2.5">
            <div className="text-xs font-bold uppercase tracking-[0.06em] text-text-muted">
              {greeting}
            </div>
            <h1 className="max-w-[560px] text-[30px] font-extrabold leading-[1.1] tracking-[-0.02em] text-balance">
              {/* The same counts as the summary tiles below, so the two never disagree:
                review first, then the accounts the "need syncing" tile counts. */}
              {pendingTotal > 0 ? (
                <>
                  You have{' '}
                  <span className="text-primary">
                    {pendingTotal} transaction{pendingTotal === 1 ? '' : 's'}
                  </span>{' '}
                  waiting to review.
                </>
              ) : needSync.length > 0 ? (
                <>
                  <span className="text-primary">
                    {needSync.length} account{needSync.length === 1 ? '' : 's'}
                  </span>{' '}
                  {needSync.length === 1 ? 'needs' : 'need'} syncing.
                </>
              ) : (
                <>Everything&apos;s in sync. Nicely done.</>
              )}
            </h1>
            <div className="flex flex-wrap items-center gap-2 text-sm text-text-secondary">
              <Wallet className="size-4" />
              <span>
                Budget: <b className="text-text-secondary">{budgetName}</b>
              </span>
              <span className="text-text-muted">·</span>
              <span>{accounts.length} linked accounts</span>
              <span className="text-text-muted">·</span>
              <Link href="/sessions" className="font-semibold text-primary hover:underline">
                Sync sessions
              </Link>
            </div>
          </div>
          <div className="flex flex-col items-end gap-2">
            <div className="flex items-center gap-2.5">
              {/* Quiet outline weight on purpose — must not compete with the primary Sync
              button. h-10 pairs with the size="lg" buttons; fixed width so the row
              doesn't jump between "1 month" and "6 months". */}
              <Select
                value={String(months)}
                onValueChange={(value) => onMonthsChange(Number(value))}
              >
                <SelectTrigger
                  aria-label="Months to sync"
                  className="w-[7.5rem] text-text-secondary data-[size=default]:h-10"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MONTHS_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {pendingTotal > 0 && (
                <Button
                  size="lg"
                  className="bg-primary-soft-2 text-[color:var(--brand-ink)] shadow-none hover:brightness-95"
                  onClick={() => onReviewAll(needReview.map((a) => a.id))}
                >
                  <Check className="size-[18px]" /> Review all
                </Button>
              )}
              {onCheck && (
                <Button
                  size="lg"
                  variant="outline"
                  disabled={buttonIds.length === 0 || reconcileLoading}
                  onClick={() => onCheck(buttonIds)}
                >
                  <Scale className="size-[18px]" />{' '}
                  {nothingDue && reused > 0 ? 'Check again' : 'Check balances'}
                  {countNote(buttonIds)}
                </Button>
              )}
              {onCheck && reused > 0 && !nothingDue && (
                <Button size="lg" variant="outline" onClick={() => onCheck(againIds)}>
                  {againIds.length === accountIds.length
                    ? 'Check all again'
                    : `Check again${countNote(againIds)}`}
                </Button>
              )}
              {reconcile && <ReconcileAll views={reconcile} onReconciled={onReconciled} />}
              <Button size="lg" onClick={requestSyncAll} className="shadow-[var(--sh-brand)]">
                <RefreshCw className="size-[18px]" /> Sync all accounts
              </Button>
              <AlertDialog open={confirmSyncAll} onOpenChange={setConfirmSyncAll}>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>
                      Sync all accounts for the last {windowLabel}?
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                      This fetches <strong>{windowLabel}</strong> of transactions from all{' '}
                      {accounts.length} accounts. Longer windows mean more bank logins (and possibly
                      more verification codes) and can trip Isracard&apos;s rate limit.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction onClick={onSyncAll}>Sync {windowLabel}</AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
            {onCheck && checkPlan?.oldestCheckedAt != null && reconcileReadAt !== undefined && (
              <p className="max-w-[420px] text-right text-xs text-text-secondary">
                {allReused
                  ? 'Balances read by a check or a sync'
                  : `${reused} of ${accountIds.length} balances read by a check or a sync`}{' '}
                {checkedAtLabel(checkPlan.oldestCheckedAt, reconcileReadAt)}. Results are kept for a
                day.
              </p>
            )}
            {onCheck && (
              <p className="max-w-[420px] text-right text-xs text-text-muted">
                {noCheckReason ??
                  'Signs in to each bank once to read its balance. Nothing is written to YNAB.'}
              </p>
            )}
            {reconcileError && (
              <p
                role="alert"
                className="max-w-[420px] break-words text-right text-xs text-text-muted"
              >
                {reconcileError}
              </p>
            )}
          </div>
        </div>

        {/* Summary strip */}
        <div className="mb-7 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <SummaryCard
            tone="warn"
            icon={Check}
            big={pendingTotal}
            label="transactions to review"
            sub={`${needReview.length} account${needReview.length !== 1 ? 's' : ''} pending`}
          />
          <SummaryCard
            tone="neutral"
            icon={RefreshCw}
            big={needSync.length}
            label="accounts need syncing"
            sub={needSync.length ? 'Last synced a while ago' : 'All recently synced'}
          />
          <SummaryCard
            tone="pos"
            icon={ShieldCheck}
            big={fresh.length}
            label="accounts up to date"
            sub="Imported & reconciled"
          />
        </div>

        {/* Accounts: one column, so a row has the width for its name, its reconcile chip and
            its state on one line; two columns left a row too narrow and the chips dropped under
            the name. */}
        <div className="flex flex-col gap-[18px]">
          <AcctGroup
            title="Bank accounts"
            icon={Landmark}
            items={banks}
            reconcile={reconcileById}
            onReview={onReview}
            onSync={onSyncOne}
          />
          <AcctGroup
            title="Credit cards"
            icon={CreditCard}
            items={cards}
            reconcile={reconcileById}
            onReview={onReview}
            onSync={onSyncOne}
          />
        </div>
        {footer}
      </div>
    </OwnerHueContext.Provider>
  );
}
