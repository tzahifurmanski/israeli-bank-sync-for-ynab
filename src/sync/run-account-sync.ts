/**
 * Per-account real sync routine — the heart of the pipeline.
 *
 * Produces a real review session JSON (openable in `/review`) for ONE account+range
 * by reusing the existing building blocks: `splitDateRange` → fetch (windowed) →
 * `matchTransactions` → `createSyncSession`. Emits `SyncEvent`s for live progress.
 *
 * **All I/O is INJECTED** via `deps` (the scraper fetch, YNAB reads, session writes),
 * so this module is unit-tested with fakes — no network, no Puppeteer, no fs. The
 * real adapters live in the spawned CLI (`mcp-servers/israeli-banks/src/sync-cli.ts`),
 * the only place that imports the heavyweight `ScraperClient`/`YnabClient`.
 *
 * Per-account failure isolation: ANY error in this routine — fetch, classification,
 * YNAB history, matching, session write — emits `account-error` and returns (never
 * throws), so one account failing cannot fail the whole run. A single `try/catch`
 * wraps the entire body (from the first fetch through the `account-done` emit) so a
 * failure can never land between two emitted events undetected — see `runAccountSync`.
 */

import {
  splitDateRange,
  formatWindowLog,
  windowExceedsMaxMonths,
  type DateWindow,
} from './sync-windows.js';
import { addDaysYmd, israelYmd } from './calendar.js';
import { matchTransactions, HISTORY_LOOKBACK_DAYS } from './matcher.js';
import {
  createSyncSession,
  mergeFetchedRows,
  preserveReviewEdits,
  requireDirective,
  type PriorSessionResult,
  type SessionOrigin,
} from './session-writer.js';
import { countWaitingRows } from './waiting-session.js';
import type { WorkerLog } from './log-file.js';
import { isIgnoredBankRow } from './match-criteria.js';
import { type CategoryRules } from './category-rules.js';
import { type DecisionLookup } from './sync-decisions.js';
import { redact } from './redact.js';
import type {
  FetchedWindowRows,
  MatchedBy,
  PartialSyncState,
  ProviderTransaction,
  YnabTransaction,
  SplitShape,
  SyncSession,
  SyncSessionCategory,
  PayeeCategoryMapping,
  ResolvedRowDirective,
} from './types.js';
import { NETWORK_FAILURE, offersManualRetry } from './sync-events.js';
import { NO_SPAN, timed, type SpanHandle } from './sync-timings.js';
import type { SyncEvent, SyncErrorType } from './sync-events.js';

/** What the routine needs to know about one account to sync it. */
export interface AccountSyncInput {
  ynabAccountId: string;
  ynabAccountName: string;
  /** Raw config provider string (e.g. "oneZero", "visaCal") — the scraper's ProviderType. */
  provider: string;
  itemName?: string;
  providerAccountNumber?: string;
  /** Inclusive fetch start, YYYY-MM-DD. */
  startDate: string;
  /** Inclusive fetch end, YYYY-MM-DD; defaults to (and is clamped to) today. */
  endDate?: string;
  /** Max months per fetch window (≤6 hard limit; ≤3 for Isracard). Default 4. */
  maxMonths?: number;
  /** Explicit windows to fetch (used when retrying only the missing dates of a partial sync). */
  windows?: DateWindow[];
  /** Partial session id this retry is completing, to verify it was not superseded before merging. */
  priorSessionId?: string;
}

/** Injected I/O — fakes in tests, real clients in the CLI. */
export interface AccountSyncDeps {
  /** Fetch + normalize one window of provider transactions for this account. */
  fetchWindow(input: AccountSyncInput, start: string, end: string): Promise<ProviderTransaction[]>;
  /** Existing YNAB transactions for this account, for matching. */
  getYnabTransactions(input: AccountSyncInput, sinceDate: string): Promise<YnabTransaction[]>;
  /** Budget-wide payee→category map (built once per run). */
  payeeCategoryMap: Map<string, PayeeCategoryMapping>;
  /** Non-hidden YNAB categories snapshot (fetched once per run). */
  categories: SyncSessionCategory[];
  /** Known YNAB payee names (fetched once per run). */
  existingPayees: string[];
  /** Learned payee aliases (normalized bank description → preferred payee name). */
  payeeAliases: Map<string, string>;
  /** Learned "how this payee is usually split" shapes (`buildSplitShapeMap` in matcher.ts,
   *  built once per run from the SAME history array as `payeeCategoryMap` — zero extra API
   *  calls). Threaded into `createSyncSession` as the pre-fill source for a row whose resolved
   *  category turns out to be unassignable. */
  splitShapes: Map<string, SplitShape>;
  /**
   * Optional category-convention rules (standalone PR3): a provider-independent
   * fallback that pre-fills a `source: 'rule'` category suggestion for rows
   * alias/history left uncategorized. The CLI loads + validates them ONCE per
   * run (fail-fast, like provider rules); absent → behavior unchanged.
   */
  categoryRules?: CategoryRules;
  /**
   * Rows already reconciled in an earlier review (YNAB row ↔ bank tx). Without it, a YNAB
   * pending row we already updated is re-offered on every sync — YNAB cannot record that we
   * handled it, since `import_id` is not settable on an existing transaction. Also carries the
   * IGNORES — rows the user Skipped in a finished review — which the session holds out of review
   * (`ignoredRows`). Pass `EMPTY_DECISION_LOOKUP` to opt out.
   */
  decisions: DecisionLookup;
  /** Persist the session; returns its path. */
  writeSession(session: SyncSession): Promise<string>;
  /** Load and verify the partial session a retry completes (required for any retry). */
  loadPriorSession?: (
    ynabAccountId: string,
    priorSessionId: string | undefined,
    expectedMissingWindows: readonly DateWindow[] | undefined
  ) => Promise<PriorSessionResult>;
  /** YNAB budget ID this sync targets. */
  budgetId?: string;
  /**
   * Optional server-side diagnostic sink for the fetch-window summary (stderr in
   * the CLI). Secrets-free; lets a real run prove ≤6-month windowing in its logs.
   */
  logWindow?: (line: string) => void;
  /**
   * Optional provider-rules classifier (PR2 wiring): one RESOLVED directive per
   * row, index-aligned with the input rows. The CLI binds this to
   * `classifyProviderRows` + `resolveDirectives`; absent → every row is treated
   * as `regular` and behavior is unchanged.
   */
  classifyRows?: (provider: string, rows: ProviderTransaction[]) => ResolvedRowDirective[];
  /**
   * Optional pause between two fetch windows of this account — never before the first.
   * Each window is its own bank login, and a long lookback (up to 12 months) is 4
   * back-to-back Isracard logins; the worker binds this to its cancel-aware stagger
   * sleep. A rejection (cancel mid-pause) ends the account via the usual
   * `account-error` path, so no further window is fetched.
   */
  betweenWindows?: () => Promise<void>;
  /**
   * Asked after a failed window: false stops the account there, because its sign-in is not known
   * to work and each further window is another one (a timeout can be a password the bank rejected,
   * DECISIONS #106). Absent → the next window is tried.
   */
  mayTryNextWindow?: () => boolean;
  /** Asked after a failed window: a cancelled account ends there and saves nothing. */
  isCancelled?: () => boolean;
  /** Put original currency/amount and instalment position into new row memos (off by default). */
  includeDetailsInMemo?: boolean;
  /** Injected clock (ms epoch) — defaults to the wall clock in production. */
  now?: number;
  /**
   * This account's timing span (`sync-timings.ts`): the routine records its YNAB history read
   * (`ynab.history`), matching (`match`) and categorize + session write (`write`) under it.
   * The fetch windows are recorded by the injected `fetchWindow` itself. Absent → not timed.
   */
  span?: SpanHandle;
  /** The worker's records in the app's log (DECISIONS #173). Absent → none. */
  log?: WorkerLog;
  /** The run the session file is stamped with. */
  origin?: SessionOrigin;
}

export interface AccountSyncResult {
  accountId: string;
  sessionId?: string;
  stats?: { fetched: number; matched: number; neu: number; pending: number; skipped: number };
  error?: { type: SyncErrorType; message: string };
  missingWindows?: DateWindow[];
}

/**
 * Message-based fallback patterns for `classifyError` below. Used ONLY
 * when a thrown value carries no `syncErrorType` — chiefly a plain `Error` from the
 * YNAB client (`src/ynab/ynab-client.ts`), which this pipeline never
 * itself classifies: `YNAB API request timed out after ${timeoutMs}ms` (its
 * `AbortSignal.timeout`) and `YNAB API error (429): …` (its rate-limit response) both
 * used to fall all the way through to 'unknown'.
 *
 * `NETWORK_FAILURE` is imported from `sync-events.ts` — a Node/fetch transport
 * failure looks the same regardless of which layer threw it, so there is exactly
 * one definition instead of two kept in sync by hand (see its doc comment there).
 *
 * `BLOCKED_FAILURE` stays a SEPARATE, narrower rule set here rather than reusing
 * `classifyScraperError`'s (sync-events.ts) — that one also matches Isracard's
 * "Block Automation" wording, which would misclassify an unrelated YNAB-side 429
 * as an Isracard-style block; this one only needs to recognize the YNAB API's own
 * rate-limit shape (`YNAB API error (429): …`) and a generic "too many requests"
 * phrase for any other injected dep (`fetchWindow`, `getYnabTransactions`,
 * `writeSession`, …) that throws a bare transport error.
 */
const BLOCKED_FAILURE = /\b429\b|too many requests/i;

/** The message-based fallback itself — see `NETWORK_FAILURE`/`BLOCKED_FAILURE` above. */
function classifyErrorMessage(message: string): SyncErrorType {
  if (NETWORK_FAILURE.test(message)) return 'network';
  if (BLOCKED_FAILURE.test(message)) return 'blocked';
  return 'unknown';
}

/**
 * Map a thrown value to a client-safe classification. Honors an attached
 * `syncErrorType` first (set by the pipeline's own scraper-error classification);
 * when none is attached (or it isn't a string), falls back to matching the raw
 * `Error` message via `classifyErrorMessage` above rather than defaulting straight
 * to 'unknown'.
 */
export function classifyError(err: unknown): { type: SyncErrorType; message: string } {
  const message = err instanceof Error ? err.message : String(err);
  let attachedType: SyncErrorType | undefined;
  if (err && typeof err === 'object' && 'syncErrorType' in err) {
    const t = (err as { syncErrorType?: unknown }).syncErrorType;
    if (typeof t === 'string') attachedType = t as SyncErrorType;
  }
  return { type: attachedType ?? classifyErrorMessage(message), message };
}

/**
 * Cross-window dedup, the one rule for a sync and a check: by identifier + date + amount, first
 * occurrence wins, and a row with NO identifier is never deduped (two genuine same-day
 * same-amount purchases look identical without one).
 */
export function dedupeAcrossWindows(rows: ProviderTransaction[]): {
  rows: ProviderTransaction[];
  dropped: number;
} {
  const seenKeys = new Set<string>();
  const kept: ProviderTransaction[] = [];
  let dropped = 0;
  for (const tx of rows) {
    if (tx.identifier !== undefined) {
      const key = `${tx.identifier}|${tx.date}|${tx.amount}`;
      if (seenKeys.has(key)) {
        dropped++;
        continue;
      }
      seenKeys.add(key);
    }
    kept.push(tx);
  }
  return { rows: kept, dropped };
}

/** `importId=12 ledger=1`: how many rows each matching rule decided, in the order first used. */
function ruleCounts(matchedBy: readonly MatchedBy[]): string {
  const counts = new Map<string, number>();
  for (const { rule } of matchedBy) counts.set(rule, (counts.get(rule) ?? 0) + 1);
  return [...counts].map(([rule, n]) => `${rule}=${n}`).join(' ');
}

const ZERO_STATS = { fetched: 0, matched: 0, neu: 0, pending: 0, skipped: 0 } as const;

export async function runAccountSync(
  input: AccountSyncInput,
  deps: AccountSyncDeps,
  onEvent: (e: SyncEvent) => void
): Promise<AccountSyncResult> {
  const accountId = input.ynabAccountId;
  const emit = (e: Omit<SyncEvent, 'v' | 'accountId'>): void => onEvent({ v: 1, accountId, ...e });

  emit({ type: 'phase', phase: 'connect' });

  // ONE try/catch wraps the entire routine below (`syncAccountBody`) — fetch,
  // classification, YNAB history, matching, session listing/writing. Any throw here
  // (including a rejected promise from an injected dep) is caught, classified,
  // emitted as a single `account-error`, and returned — never re-thrown — so a
  // failure can never land between two emitted events undetected, and this account
  // can never both emit `account-error` and `account-done`.
  const retry: RetryState = {};
  try {
    return await syncAccountBody(input, deps, emit, accountId, retry);
  } catch (err) {
    const error = classifyError(err);
    deps.log?.('worker.account_failed', {
      msg: `[sync] ${input.provider}/${accountId}: failed (${error.type})`,
      provider: input.provider,
      accountId,
      error: err,
      code: 'ACCOUNT_FAILED',
      attrs: { errorType: error.type },
    });
    // A retry that got nowhere leaves its partly synced session as it was. Say which, with its
    // dates and counts: a page opened while the retry ran knows none of them.
    const left = retry.prior && input.windows?.length ? retry.prior : undefined;
    const waiting = left && countWaitingRows(left);
    emit({
      type: 'account-error',
      errorType: error.type,
      message: error.message,
      ...(left && waiting
        ? {
            sessionId: left.id,
            missingWindows: input.windows,
            fetched: left.stats.totalFetched,
            matched: left.stats.matched,
            neu: waiting.new,
            pending: waiting.pendingUpdates,
          }
        : {}),
    });
    return { accountId, error, ...(left ? { missingWindows: input.windows } : {}) };
  }
}

/** The session a retry completes, while it is still the one to retry. */
interface RetryState {
  prior?: SyncSession | undefined;
}

/** A retry that can never succeed: the same request is refused every time. */
function staleRetry(reason: string): Error {
  return Object.assign(
    new Error(`${reason} Open the review, or sync this account again from the dashboard.`),
    { syncErrorType: 'stale' satisfies SyncErrorType }
  );
}

function bankSourceOf(input: AccountSyncInput): NonNullable<PartialSyncState['source']> {
  return {
    ...(input.itemName !== undefined ? { itemName: input.itemName } : {}),
    ...(input.providerAccountNumber !== undefined
      ? { providerAccountNumber: input.providerAccountNumber }
      : {}),
  };
}

/** Whether `prior`'s rows came from the bank account `input` fetches from. */
function sameBankSource(prior: SyncSession, input: AccountSyncInput): boolean {
  const was = prior.partialSync?.source;
  return (
    prior.provider === input.provider &&
    was?.itemName === input.itemName &&
    was?.providerAccountNumber === input.providerAccountNumber
  );
}

/**
 * The full per-account sync body — everything `runAccountSync`'s try/catch wraps
 * (fetch, cross-window dedup, provider-rules classification, matching, categorize +
 * persist). Split out so the exported entry point stays a thin wrapper: connect
 * emit -> delegate -> classify-and-emit on failure. Moved verbatim from the former
 * try body — no logic changed.
 */
async function syncAccountBody(
  input: AccountSyncInput,
  deps: AccountSyncDeps,
  emit: (e: Omit<SyncEvent, 'v' | 'accountId'>) => void,
  accountId: string,
  retry: RetryState
): Promise<AccountSyncResult> {
  const now = deps.now ?? Date.now();
  const maxMonths = input.maxMonths ?? 4;
  const todayYmd = israelYmd(now);
  const windows = (
    input.windows?.length
      ? input.windows.flatMap((w) => {
          if (w.start > todayYmd) return [];
          const end = w.end > todayYmd ? todayYmd : w.end;
          return windowExceedsMaxMonths({ start: w.start, end }, maxMonths)
            ? splitDateRange(w.start, end, maxMonths, now)
            : [{ start: w.start, end }];
        })
      : splitDateRange(input.startDate, input.endDate, maxMonths, now)
  ).sort((a, b) => a.start.localeCompare(b.start));
  deps.logWindow?.(formatWindowLog(input.provider, windows, maxMonths));

  if (windows.length === 0) {
    // Nothing in range (e.g. a future start) — done with zero work, no session.
    emit({ type: 'account-done', fetched: 0, matched: 0, neu: 0, pending: 0 });
    return { accountId, stats: { ...ZERO_STATS } };
  }

  // A retry names the partly synced session it completes and exactly the dates that are missing
  // from it; anything else stops here, before any sign-in (never merge an unrelated session).
  const isRetry = Boolean(input.priorSessionId) || Boolean(input.windows?.length);
  const resolvePriorSession = async (): Promise<SyncSession | null> => {
    if (!isRetry) return null;
    if (!deps.loadPriorSession) throw new Error('A retry needs the partial sync session to load');
    const priorRes = await deps.loadPriorSession(accountId, input.priorSessionId, input.windows);
    if (priorRes.status !== 'ok') {
      retry.prior = undefined; // nothing left to retry
      const reason =
        priorRes.status === 'superseded' ? priorRes.reason : 'The partial sync session is missing.';
      throw staleRetry(reason);
    }
    // Its rows came from another card or login: they must never be merged with this one's.
    if (!sameBankSource(priorRes.session, input)) {
      retry.prior = undefined;
      throw staleRetry('This account is now mapped to another bank account.');
    }
    retry.prior = priorRes.session;
    return priorRes.session;
  };

  const firstPrior = await resolvePriorSession();

  // Fetch — windowed.
  emit({ type: 'phase', phase: 'fetch' });
  const succeededWindows: DateWindow[] = [];
  const fetchedGroups: FetchedWindowRows[] = [];
  const missingWindows: DateWindow[] = [];
  const windowErrors: Array<{
    error: { type: SyncErrorType; message: string };
    rawError: unknown;
  }> = [];

  for (const [i, w] of windows.entries()) {
    if (i > 0) await deps.betweenWindows?.();
    try {
      const txs = await deps.fetchWindow(input, w.start, w.end);
      fetchedGroups.push({ window: w, rows: txs });
      succeededWindows.push(w);
      // Fetch progress tick — deliberately the RAW running total, not the deduped one
      // below: this is "how much have we pulled so far", not a final count, so it stays
      // monotonically increasing across the fetch phase even though the settled
      // `fetched` count (in the `counts` event after matching, and in `stats`) can come
      // out lower once cross-window duplicates are dropped.
      emit({ type: 'counts', fetched: fetchedGroups.reduce((n, g) => n + g.rows.length, 0) });
    } catch (err) {
      if (deps.isCancelled?.()) throw err;
      const classified = classifyError(err);
      windowErrors.push({ error: classified, rawError: err });
      missingWindows.push(w);
      // Stop fetching further windows if the failure is non-retryable or auth-related
      // (blocked feeds bot score; tokenExpired/auth/config will fail every window), or if the
      // login itself keeps failing.
      if (
        !offersManualRetry(classified.type) ||
        classified.type === 'auth' ||
        deps.mayTryNextWindow?.() === false
      ) {
        missingWindows.push(...windows.slice(i + 1));
        break;
      }
    }
  }

  const reportedError =
    windowErrors.find((e) => !offersManualRetry(e.error.type) || e.error.type === 'auth') ??
    windowErrors[0];

  if (succeededWindows.length === 0) {
    throw reportedError?.rawError;
  }

  const finishSync = async (): Promise<AccountSyncResult> => {
    // Its fetched rows and windows never change; its review edits do, and are read again below.
    const combinedWindows = (
      firstPrior
        ? [...(firstPrior.partialSync?.succeededWindows ?? []), ...succeededWindows]
        : succeededWindows
    ).sort((a, b) => a.start.localeCompare(b.start));
    const firstWindow = combinedWindows[0];
    const lastWindow = combinedWindows[combinedWindows.length - 1];
    if (!firstWindow || !lastWindow) {
      throw new Error('No succeeded fetch windows to build a session');
    }
    const fetchDateRange = { start: firstWindow.start, end: lastWindow.end };

    // Cross-window dedup: the loop above concatenates every window's rows with no
    // dedup, so a row a provider hands back in TWO adjacent windows — a boundary-day
    // transaction, or any provider whose windowed response trails into the next
    // window's range — would otherwise be counted, matched and offered twice. Dedup by
    // identifier + date + amount, first occurrence wins. A row with NO identifier is
    // NEVER deduped: two genuine same-day same-amount purchases look identical without
    // one, and merging them would silently drop a real transaction. Everything
    // downstream (classification, matching, the final fetched count) uses this deduped
    // array.
    const combinedGroups = mergeFetchedRows(firstPrior, fetchedGroups);
    const rawCombinedTxs = combinedGroups.flatMap((g) => g.rows);
    const { rows: dedupedTxs, dropped: droppedDuplicates } = dedupeAcrossWindows(rawCombinedTxs);
    if (droppedDuplicates > 0) {
      deps.logWindow?.(
        redact(
          `[sync] ${input.provider}/${accountId}: dropped ${droppedDuplicates} duplicate row(s) repeated across fetch windows`
        )
      );
    }

    const allDirectives = deps.classifyRows ? deps.classifyRows(input.provider, dedupedTxs) : [];
    const directiveByTx = new Map<ProviderTransaction, ResolvedRowDirective>(
      dedupedTxs.map((tx, i) => [tx, allDirectives[i] ?? { kind: 'regular' }])
    );
    const directiveOf = (tx: ProviderTransaction): ResolvedRowDirective =>
      requireDirective(directiveByTx, tx, 'classify→match');

    emit({ type: 'phase', phase: 'match' });
    const historySince = addDaysYmd(fetchDateRange.start, -HISTORY_LOOKBACK_DAYS);
    const span = deps.span ?? NO_SPAN;
    const ynabTxs = await timed(span, 'ynab.history', () =>
      deps.getYnabTransactions(input, historySince)
    );
    // After the last wait before the write: an edit saved during the reads above is kept.
    const prior = await resolvePriorSession();
    const matchSpan = span.child('match');
    const isPartialFetch = missingWindows.length > 0 || Boolean(input.windows?.length);
    const matchResult = matchTransactions(dedupedTxs, ynabTxs, {
      provider: input.provider,
      decisions: deps.decisions,
      directives: directiveByTx,
      ...(isPartialFetch ? { fetchedWindows: combinedWindows } : {}),
    });
    matchSpan.end({ outcome: 'ok' });

    const keptNew: ProviderTransaction[] = [];
    const skippedTransactions: Array<{ transaction: ProviderTransaction; reason: string }> = [];
    matchResult.newTransactions.forEach((tx) => {
      const directive = directiveOf(tx);
      if (tx.date > todayYmd) {
        skippedTransactions.push({
          transaction: tx,
          reason: `Future-dated (${tx.date} is after today ${todayYmd}) — YNAB rejects future dates`,
        });
        return;
      }
      if (directive.kind === 'skip') {
        skippedTransactions.push({ transaction: tx, reason: directive.reason });
        return;
      }
      keptNew.push(tx);
    });

    const forwardedMatchResult = {
      ...matchResult,
      newTransactions: keptNew,
      stats: { ...matchResult.stats, new: keptNew.length },
    };

    const ignoredNew = keptNew.filter((tx) => isIgnoredBankRow(deps.decisions, accountId, tx));
    const ignoredPending = matchResult.pendingMatches.filter((m) =>
      isIgnoredBankRow(deps.decisions, accountId, m.provider, m.ynab.id)
    );
    const counts = {
      fetched: dedupedTxs.length,
      matched: matchResult.stats.matched,
      neu: keptNew.length - ignoredNew.length,
      pending: matchResult.stats.pending - ignoredPending.length,
    };
    emit({ type: 'counts', ...counts });
    deps.log?.('match.completed', {
      msg: `[sync] ${input.provider}/${accountId}: compared ${counts.fetched} bank row(s) with YNAB, ${counts.neu} new`,
      provider: input.provider,
      accountId,
      attrs: {
        rules: ruleCounts(matchResult.matchedBy ?? []) || undefined,
        fetched: counts.fetched,
        new: counts.neu,
        matched: counts.matched,
        pending: counts.pending,
        ignored: ignoredNew.length + ignoredPending.length,
        skipped: skippedTransactions.length,
      },
    });

    emit({ type: 'phase', phase: 'categorize' });
    const writeSpan = span.child('write');
    const stats = { ...counts, skipped: skippedTransactions.length };

    const freshSession = createSyncSession({
      matchResult: forwardedMatchResult,
      provider: input.provider,
      ynabAccountId: accountId,
      ynabAccountName: input.ynabAccountName,
      fetchDateRange,
      categories: deps.categories,
      payeeCategoryMap: deps.payeeCategoryMap,
      existingPayees: deps.existingPayees,
      payeeAliases: deps.payeeAliases,
      splitShapes: deps.splitShapes,
      directives: directiveByTx,
      ...(deps.categoryRules !== undefined ? { categoryRules: deps.categoryRules } : {}),
      skippedTransactions,
      ignores: deps.decisions,
      ...(deps.origin ? { origin: deps.origin } : {}),
      ...(deps.budgetId !== undefined ? { budgetId: deps.budgetId } : {}),
      ...(deps.includeDetailsInMemo !== undefined
        ? { includeDetailsInMemo: deps.includeDetailsInMemo }
        : {}),
      now: new Date(now),
    });
    let session: SyncSession = prior
      ? { ...preserveReviewEdits(prior, freshSession), retryOf: prior.id }
      : freshSession;
    if (missingWindows.length > 0) {
      session = {
        ...session,
        partialSync: {
          succeededWindows: combinedWindows,
          missingWindows,
          source: bankSourceOf(input),
          fetchedRows: combinedGroups,
        },
      };
    }

    await deps.writeSession(session);
    writeSpan.end({ outcome: 'ok' });
    emit({ type: 'session', sessionId: session.id });
    if (missingWindows.length > 0 && reportedError) {
      deps.log?.('worker.account_failed', {
        msg: `[sync] ${input.provider}/${accountId}: partly synced (${reportedError.error.type})`,
        provider: input.provider,
        accountId,
        error: reportedError.rawError,
        code: 'ACCOUNT_FAILED',
        attrs: { errorType: reportedError.error.type },
      });
      emit({
        type: 'account-error',
        errorType: reportedError.error.type,
        message: reportedError.error.message,
        ...counts,
        sessionId: session.id,
        missingWindows,
      });
      return {
        accountId,
        sessionId: session.id,
        stats,
        error: reportedError.error,
        missingWindows,
      };
    }
    emit({ type: 'account-done', ...counts, sessionId: session.id });
    return { accountId, sessionId: session.id, stats };
  };

  if (reportedError && !offersManualRetry(reportedError.error.type)) {
    try {
      return await finishSync();
    } catch (postErr) {
      const postError = classifyError(postErr);
      const combinedMessage = `${reportedError.error.message} (post-fetch processing failed: ${postError.message})`;
      deps.log?.('worker.account_failed', {
        msg: `[sync] ${input.provider}/${accountId}: failed (${reportedError.error.type})`,
        provider: input.provider,
        accountId,
        error: postErr,
        code: 'ACCOUNT_FAILED',
        attrs: { errorType: reportedError.error.type },
      });
      emit({
        type: 'account-error',
        errorType: reportedError.error.type,
        message: combinedMessage,
      });
      return {
        accountId,
        error: { type: reportedError.error.type, message: combinedMessage },
      };
    }
  }

  return await finishSync();
}
