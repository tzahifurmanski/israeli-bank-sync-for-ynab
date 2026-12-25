/**
 * The body of a `kind: 'check'` job: for each account, read the provider's balance and a short
 * window of rows, compare them with the same account in YNAB, and store one `ReconcileCheck`.
 * It writes nothing to YNAB and no session, and loads no budget history, categories, payees or
 * aliases.
 *
 * It runs through the same lanes, pauses and shared sign-ins as a sync: `sync-cli-core.ts` routes
 * the job here and hands over the lane loop (`CheckHost`), so the two job kinds share one set of
 * lane rules (the sign-in pause, one sign-in per login and window). Every port is injected, so
 * this module is tested with fakes.
 */
import { addDaysYmd, israelYmd } from './calendar.js';
import { splitDateRange, formatWindowLog } from './sync-windows.js';
import { HISTORY_LOOKBACK_DAYS } from './match-criteria.js';
import { buildReconcileCheck } from './reconcile-check.js';
import { YNAB_FULL_HISTORY_SINCE } from './reconcile-commit.js';
import { billCheckStart, checkWindowStart, clampToOneWindow } from './reconcile-check-io.js';
import { BALANCE_BASIS, providerBalance } from './provider-balance.js';
import { isSyncProvider } from './sync-providers.js';
import { classifyError, type AccountSyncInput } from './run-account-sync.js';
import { isConfigFileError } from './config-files.js';
import { buildSetupFailureEvents, jobErrorEvent } from './sync-events.js';
import type { JobSpec, SyncEvent, SyncErrorType } from './sync-events.js';
import { indexAccounts } from './account-names.js';
import { mapYnabTransactions } from './ynab-map.js';
import { redact } from './redact.js';
import { timed, type SpanHandle, type SpanOutcome } from './sync-timings.js';
import type { DecisionLookup } from './sync-decisions.js';
import type { ProviderRules } from './provider-rules.js';
import type { ProviderTransaction, ResolvedRowDirective, YnabTransaction } from './types.js';
import type { LaneContext, ScrapedWindow, SyncJobDeps, YnabAccountRaw } from './sync-cli-core.js';
import type { TargetIndex } from './account-names.js';
import type { WorkerLog } from './log-file.js';

/** What the orchestrator lends a check job: the lane loop and the rules it shares with a sync. */
export interface CheckHost {
  runInLanes(
    spec: JobSpec,
    deps: SyncJobDeps,
    emit: (e: SyncEvent) => void,
    job: SpanHandle,
    perAccount: (acct: AccountSyncInput, ctx: LaneContext) => Promise<void>,
    opts: { loginOutcomes: Map<string, SpanOutcome> }
  ): Promise<void>;
  loginKeyOf(provider: string, itemName: string | undefined): string | undefined;
  loadLoginHistory(
    setup: SpanHandle,
    deps: Pick<SyncJobDeps, 'loadLoginOutcomes' | 'log'>
  ): Promise<Map<string, SpanOutcome>>;
  logSetupFailure(log: WorkerLog | undefined, stage: 'rules' | 'ynab', error: unknown): void;
  logAccountFailure(
    log: WorkerLog | undefined,
    acct: AccountSyncInput,
    error: unknown,
    errorType: SyncErrorType
  ): void;
  rowClassifier(
    deps: Pick<SyncJobDeps, 'logDiag'>,
    rules: ProviderRules,
    targets: TargetIndex
  ): (provider: string, rows: ProviderTransaction[]) => ResolvedRowDirective[];
}

/** Whether the card is reconciled by its bill, so its check keeps every row (decision 0163). */
const isBillBasis = (provider: string): boolean =>
  isSyncProvider(provider) && BALANCE_BASIS[provider] === 'bill';

/** A failure the worker classifies by its attached type, as `classifyError` reads it. */
const classified = (type: SyncErrorType, message: string): Error =>
  Object.assign(new Error(message), { syncErrorType: type });

/** One account's YNAB side as read in setup: its rows, or why they could not be read. */
type YnabSide = { rows: YnabTransaction[] } | { failure: unknown };

export async function runCheckBody(
  spec: JobSpec,
  deps: SyncJobDeps,
  emit: (e: SyncEvent) => void,
  job: SpanHandle,
  host: CheckHost
): Promise<void> {
  const { checksDir } = spec;
  if (deps.writeCheck === undefined || checksDir === undefined) {
    // The app's own wiring is broken: say so once, before any sign-in.
    emit(jobErrorEvent('config', 'This check job has nowhere to store its results.'));
    return;
  }
  const writeCheck = (
    check: Parameters<NonNullable<SyncJobDeps['writeCheck']>>[0]
  ): Promise<void> => deps.writeCheck?.(check, checksDir) ?? Promise.resolve();

  const setup = job.child('setup');
  let providerRules: ProviderRules;
  try {
    providerRules = await timed(setup, 'setup.rules', () => deps.loadProviderRules());
  } catch (err) {
    setup.end({ outcome: 'error' });
    if (!isConfigFileError(err)) throw err;
    host.logSetupFailure(deps.log, 'rules', err);
    emit(jobErrorEvent('config', redact(err.message)));
    return;
  }
  const loginOutcomes = await host.loadLoginHistory(setup, deps);

  // The YNAB side is read BEFORE any sign-in, rows first and the accounts right after, so the
  // rows and the cleared balance they are compared with come from one moment. Each account's
  // window start depends on both, and accounts on one login must share a window (below).
  let decisions: DecisionLookup;
  let budgetAccounts: YnabAccountRaw[];
  const ynabSide = new Map<string, YnabSide>();
  try {
    decisions = await timed(setup, 'setup.decisions', () => deps.loadDecisionLookup());
    await Promise.all(
      spec.accounts.map(async (acct) => {
        try {
          const resp = await timed(setup, 'setup.ynab.history', () =>
            deps.ynab.getTransactions(spec.budgetId, {
              accountId: acct.ynabAccountId,
              // A bill-basis card needs the whole history (rows older than a year may be up to
              // the bill); a bank or Max check reads from its own start, as it always did.
              sinceDate: isBillBasis(acct.provider)
                ? YNAB_FULL_HISTORY_SINCE
                : addDaysYmd(acct.startDate, -HISTORY_LOOKBACK_DAYS),
            })
          );
          ynabSide.set(acct.ynabAccountId, { rows: mapYnabTransactions(resp.transactions) });
        } catch (failure) {
          // One account's read failing fails that account only, at its turn.
          ynabSide.set(acct.ynabAccountId, { failure });
        }
      })
    );
    budgetAccounts = (
      await timed(setup, 'setup.ynab.accounts', () => deps.ynab.getAccounts(spec.budgetId))
    ).accounts;
  } catch (err) {
    setup.end({ outcome: 'error' });
    host.logSetupFailure(deps.log, 'ynab', err);
    const message = redact(err instanceof Error ? err.message : String(err));
    for (const event of buildSetupFailureEvents(
      spec.accounts.map((acct) => acct.ynabAccountId),
      message
    )) {
      emit(event);
    }
    return;
  }
  setup.end({ outcome: 'ok' });

  const now = deps.now(); // one clock for the whole run
  const classifyRows = host.rowClassifier(deps, providerRules, indexAccounts(budgetAccounts));
  const ynabAccountOf = (id: string): YnabAccountRaw | undefined =>
    budgetAccounts.find((a) => a.id === id);

  // One window start per LOGIN: a login's sign-ins are shared by key (login, start, end), so two
  // cards reconciled on different days would otherwise sign in twice, which a bank that blocks
  // automation by IP punishes. Every account on a login takes the earliest start among them; a
  // longer window only checks more rows. Each start is clamped to one fetch window first, and a
  // login's accounts share one provider, so one cap: the shared start is still one window.
  const ownStart = new Map<string, string>();
  for (const acct of spec.accounts) {
    const side = ynabSide.get(acct.ynabAccountId);
    if (side === undefined || !('rows' in side)) continue;
    ownStart.set(
      acct.ynabAccountId,
      // Clamped to one fetch window, so a login signs in once whatever its reconcile dates.
      clampToOneWindow(
        // A bill-basis card always starts on the first of the previous month (decision 0163).
        isBillBasis(acct.provider)
          ? billCheckStart(israelYmd(now))
          : checkWindowStart({
              jobStart: acct.startDate,
              today: israelYmd(now),
              lastReconciledAt: ynabAccountOf(acct.ynabAccountId)?.last_reconciled_at ?? null,
              newestReconciledDate: side.rows
                .filter((t) => t.cleared === 'reconciled')
                .reduce<string | null>(
                  (max, t) => (max === null || t.date > max ? t.date : max),
                  null
                ),
            }),
        acct.maxMonths ?? 4,
        now
      )
    );
  }
  const loginStart = new Map<string, string>();
  for (const acct of spec.accounts) {
    const own = ownStart.get(acct.ynabAccountId);
    const login = host.loginKeyOf(acct.provider, acct.itemName);
    if (own === undefined || login === undefined) continue;
    const seen = loginStart.get(login);
    if (seen === undefined || own < seen) loginStart.set(login, own);
  }
  const startOf = (acct: AccountSyncInput): string | undefined => {
    const login = host.loginKeyOf(acct.provider, acct.itemName);
    return (
      (login !== undefined ? loginStart.get(login) : undefined) ?? ownStart.get(acct.ynabAccountId)
    );
  };

  /** One account's check; returns how many rows the provider gave, once the result is stored. */
  const checkAccount = async (
    acct: AccountSyncInput,
    ctx: LaneContext,
    say: (e: Omit<SyncEvent, 'v' | 'accountId'>) => void
  ): Promise<number> => {
    const side = ynabSide.get(acct.ynabAccountId);
    if (side !== undefined && 'failure' in side) throw side.failure;
    const ynabAccount = ynabAccountOf(acct.ynabAccountId);
    if (side === undefined || ynabAccount === undefined) {
      throw classified(
        'config',
        "This account was not found among the budget's YNAB accounts. Edit config/accounts.json: " +
          'set ynabAccountId to an account that exists in the budget.'
      );
    }
    if (typeof ynabAccount.cleared_balance !== 'number') {
      throw classified('unknown', "YNAB did not report this account's cleared balance.");
    }
    const start = startOf(acct);
    if (start === undefined) throw classified('unknown', 'No check window for this account.');
    const maxMonths = acct.maxMonths ?? 4;
    // `start` is already clamped to one fetch window (`clampToOneWindow`), so this is one window
    // ending today, or none when the start is in the future.
    const windows = splitDateRange(start, undefined, maxMonths, now);
    deps.logDiag(formatWindowLog(acct.provider, windows, maxMonths));
    const win = windows[0];
    // Nothing in range (a start in the future): nothing to compare, so nothing is stored.
    if (!win) return 0;

    say({ type: 'phase', phase: 'fetch' });
    // A bill-basis card keeps every row the bank returns: its upcoming bill can hold rows dated
    // after today. Other providers fetch as a check always did.
    const fetched: ScrapedWindow = isBillBasis(acct.provider)
      ? await ctx.fetchWindow(acct, win.start, win.end, { keepAllRows: true })
      : await ctx.fetchWindow(acct, win.start, win.end);
    say({ type: 'counts', fetched: fetched.rows.length });
    // One window ends today, so its balance is the balance as of now.
    const providerRows = fetched.rows;
    const resolved = classifyRows(acct.provider, providerRows);
    const directives = new Map<ProviderTransaction, ResolvedRowDirective>(
      providerRows.map((tx, i) => [tx, resolved[i] ?? { kind: 'regular' }])
    );

    say({ type: 'phase', phase: 'match' });
    if (!isSyncProvider(acct.provider)) {
      // Unreachable: `fetchWindow` has already refused a provider the app cannot sign in to.
      throw classified('config', `The app cannot check provider "${acct.provider}" yet.`);
    }
    await writeCheck(
      buildReconcileCheck({
        ynabAccountId: acct.ynabAccountId,
        provider: acct.provider,
        now,
        window: { start: win.start, end: win.end },
        balance: providerBalance(acct.provider, fetched),
        ynabClearedMilli: ynabAccount.cleared_balance,
        providerRows,
        ynabRows: side.rows,
        decisions,
        directives,
        // `fetched` is the one card the account maps to, so `providerRows` is this card's only.
        ...(fetched.bills !== undefined ? { bills: fetched.bills } : {}),
        ...(fetched.offCycleDebits !== undefined ? { offCycleDebits: fetched.offCycleDebits } : {}),
        today: israelYmd(now),
      })
    );
    return providerRows.length;
  };

  await host.runInLanes(
    spec,
    deps,
    emit,
    job,
    async (acct, ctx) => {
      const say = (e: Omit<SyncEvent, 'v' | 'accountId'>): void =>
        ctx.accountEmit({ v: 1, accountId: acct.ynabAccountId, ...e });
      say({ type: 'phase', phase: 'connect' });
      try {
        say({ type: 'account-done', fetched: await checkAccount(acct, ctx, say) });
      } catch (err) {
        const error = classifyError(err);
        host.logAccountFailure(deps.log, acct, err, error.type);
        say({ type: 'account-error', errorType: error.type, message: error.message });
      }
    },
    { loginOutcomes }
  );
  emit({ v: 1, accountId: '', type: 'all-done' });
}
