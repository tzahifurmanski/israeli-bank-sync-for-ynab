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
  mergePriorSession,
  requireDirective,
  type SessionOrigin,
} from './session-writer.js';
import type { WorkerLog } from './log-file.js';
import { isIgnoredBankRow } from './match-criteria.js';
import { type CategoryRules } from './category-rules.js';
import { type DecisionLookup } from './sync-decisions.js';
import { redact } from './redact.js';
import type {
  MatchedBy,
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
  /** Load the latest waiting (not done) session for this account, so a windows retry keeps its rows. */
  loadWaitingSession?: (ynabAccountId: string) => Promise<SyncSession | null>;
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
  try {
    return await syncAccountBody(input, deps, emit, accountId);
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
    emit({ type: 'account-error', errorType: error.type, message: error.message });
    return { accountId, error };
  }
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
  accountId: string
): Promise<AccountSyncResult> {
  const now = deps.now ?? Date.now();
  const maxMonths = input.maxMonths ?? 4;
  const todayYmd = israelYmd(now);
  const windows = input.windows?.length
    ? input.windows.flatMap((w) => {
        if (w.start > todayYmd) return [];
        const end = w.end > todayYmd ? todayYmd : w.end;
        return windowExceedsMaxMonths({ start: w.start, end }, maxMonths)
          ? splitDateRange(w.start, end, maxMonths, now)
          : [{ start: w.start, end }];
      })
    : splitDateRange(input.startDate, input.endDate, maxMonths, now);
  deps.logWindow?.(formatWindowLog(input.provider, windows, maxMonths));

  if (windows.length === 0) {
    // Nothing in range (e.g. a future start) — done with zero work, no session.
    emit({ type: 'account-done', fetched: 0, matched: 0, neu: 0, pending: 0 });
    return { accountId, stats: { ...ZERO_STATS } };
  }

  // Fetch — windowed.
  emit({ type: 'phase', phase: 'fetch' });
  const providerTxs: ProviderTransaction[] = [];
  const succeededWindows: DateWindow[] = [];
  const missingWindows: DateWindow[] = [];
  const windowErrors: Array<{
    error: { type: SyncErrorType; message: string };
    rawError: unknown;
  }> = [];

  for (const [i, w] of windows.entries()) {
    if (i > 0) await deps.betweenWindows?.();
    try {
      const txs = await deps.fetchWindow(input, w.start, w.end);
      providerTxs.push(...txs);
      succeededWindows.push(w);
      // Fetch progress tick — deliberately the RAW running total, not the deduped one
      // below: this is "how much have we pulled so far", not a final count, so it stays
      // monotonically increasing across the fetch phase even though the settled
      // `fetched` count (in the `counts` event after matching, and in `stats`) can come
      // out lower once cross-window duplicates are dropped.
      emit({ type: 'counts', fetched: providerTxs.length });
    } catch (err) {
      const classified = classifyError(err);
      windowErrors.push({ error: classified, rawError: err });
      missingWindows.push(w);
      // Stop fetching further windows if the failure is non-retryable or auth-related
      // (blocked feeds bot score; tokenExpired/auth/config will fail every window).
      if (!offersManualRetry(classified.type) || classified.type === 'auth') {
        missingWindows.push(...windows.slice(i + 1));
        break;
      }
    }
  }

  const reportedError =
    windowErrors.find((e) => !offersManualRetry(e.error.type) || e.error.type === 'auth') ??
    windowErrors[0];

  if (succeededWindows.length === 0) {
    if (input.windows?.length && reportedError) {
      deps.log?.('worker.account_failed', {
        msg: `[sync] ${input.provider}/${accountId}: failed (${reportedError.error.type})`,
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
        missingWindows: windows,
      });
      return { accountId, error: reportedError.error, missingWindows: windows };
    }
    throw reportedError?.rawError;
  }

  const fetchDateRange = {
    start: succeededWindows[0]!.start,
    end: succeededWindows[succeededWindows.length - 1]!.end,
  };

  // Cross-window dedup: the loop above concatenates every window's rows with no
  // dedup, so a row a provider hands back in TWO adjacent windows — a boundary-day
  // transaction, or any provider whose windowed response trails into the next
  // window's range — would otherwise be counted, matched and offered twice. Dedup by
  // identifier + date + amount, first occurrence wins. A row with NO identifier is
  // NEVER deduped: two genuine same-day same-amount purchases look identical without
  // one, and merging them would silently drop a real transaction. Everything
  // downstream (classification, matching, the final fetched count) uses this deduped
  // array.
  const { rows: dedupedTxs, dropped: droppedDuplicates } = dedupeAcrossWindows(providerTxs);
  if (droppedDuplicates > 0) {
    // Same diagnostic channel `logWindow` already uses for the fetch-window summary
    // (stderr in the real worker, via `logDiag` — see sync-cli-core.ts) — no new dep.
    // Redacted like every other diagnostic on this channel (see the `classifyRows`
    // unresolved-transfer-target notice in sync-cli-core.ts) — provider text can
    // theoretically end up embedded in this line via a future change, and nothing
    // downstream re-checks it before it reaches stderr/the UI.
    deps.logWindow?.(
      redact(
        `[sync] ${input.provider}/${accountId}: dropped ${droppedDuplicates} duplicate row(s) repeated across fetch windows`
      )
    );
  }

  // --- provider-rules classification (PR2 wiring), run BEFORE matching so a
  // `transfer` directive can drive the matcher's transfer-placeholder tier (a
  // rule-classified CC payment may claim a pending YNAB transfer to the same
  // card even though the placeholder's estimated amount matches nothing).
  // Classified in ONE call over the FULL fetched set — batch rules (the cc-split
  // date-pairing) must see every row, exactly as the legacy scripts did (the old
  // post-match classify over new+pending let a pair straddling the matched
  // boundary silently degrade to regular). Directives are keyed by row object
  // identity — matchTransactions forwards the same references into its result.
  // No classifier injected → all-regular directives, provably unchanged behavior.
  const allDirectives = deps.classifyRows ? deps.classifyRows(input.provider, dedupedTxs) : [];
  const directiveByTx = new Map<ProviderTransaction, ResolvedRowDirective>(
    dedupedTxs.map((tx, i) => [tx, allDirectives[i] ?? { kind: 'regular' }])
  );
  /** Total lookup: every fetched row was seeded above, so a miss can only mean row object
   *  identity broke between classify and match (a future clone/re-materialization step) —
   *  and a silently-regular directive is exactly the invisible degrade this pipeline
   *  refuses everywhere else. Fail loud instead of defaulting — `requireDirective`
   *  (session-writer.ts) is the same throw-on-miss helper `createSyncSession` uses. */
  const directiveOf = (tx: ProviderTransaction): ResolvedRowDirective =>
    requireDirective(directiveByTx, tx, 'classify→match');

  // Match against existing YNAB transactions for this account. `decisions` carries the rows
  // already reconciled in an earlier review, so they count as matched rather than being
  // offered as pending updates again (YNAB itself cannot record that we handled them).
  emit({ type: 'phase', phase: 'match' });
  // The widest matching tier (a schedule-merged row, SCHEDULE_MATCH_DRIFT_DAYS) looks that far
  // before a bank date, so history must start that far before the window — or a YNAB row just
  // before the range is never seen and the bank row on the start date is re-created as a
  // duplicate. The after side needs no widening — `sinceDate` has no upper bound, so the
  // fetch already reaches every later transaction.
  const historySince = addDaysYmd(fetchDateRange.start, -HISTORY_LOOKBACK_DAYS);
  const span = deps.span ?? NO_SPAN;
  const ynabTxs = await timed(span, 'ynab.history', () =>
    deps.getYnabTransactions(input, historySince)
  );
  const matchSpan = span.child('match');
  const isPartialFetch = missingWindows.length > 0 || Boolean(input.windows?.length);
  const matchResult = matchTransactions(dedupedTxs, ynabTxs, {
    provider: input.provider,
    decisions: deps.decisions,
    directives: directiveByTx,
    ...(isPartialFetch ? { fetchedWindows: succeededWindows } : {}),
  });
  matchSpan.end({ outcome: 'ok' });

  // Partition NEW rows out of the session: rule-driven `skip` directives, plus an
  // UNCONDITIONAL future-dated guard for ALL providers (YNAB rejects dates after
  // today, so a future row could never import; string compare is safe for ISO
  // dates). "Today" is the Israel calendar date of the run's clock — the same wall-clock
  // conversion `parseProviderDate` applied to every tx.date. Israel's day starts at
  // 22:00Z in winter and 21:00Z in summer, so a run in that late-evening-UTC band must not
  // skip rows dated "today" in Israel — the old hardcoded +2h got this wrong only between
  // 21:00 and 22:00 UTC during daylight time, which is exactly the window the SUMMER test
  // below pins.
  // Today is the Israel calendar date of the run's clock (computed above).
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

  // The forwarded MatchResult reflects the partition, so session stats stay
  // consistent (matched + pending + new + skipped === totalFetched).
  const forwardedMatchResult = {
    ...matchResult,
    newTransactions: keptNew,
    stats: { ...matchResult.stats, new: keptNew.length },
  };

  // Rows the user Skipped (= ignored) in an earlier finished review land in the session's
  // "Ignored" group, not in review, so they are not counted as review work here either.
  const ignoredNew = keptNew.filter((tx) => isIgnoredBankRow(deps.decisions, accountId, tx));
  const ignoredPending = matchResult.pendingMatches.filter((m) =>
    isIgnoredBankRow(deps.decisions, accountId, m.provider, m.ynab.id)
  );
  const counts = {
    fetched: dedupedTxs.length, // the SETTLED count — cross-window duplicates already dropped
    matched: matchResult.stats.matched,
    // AFTER skip partitioning and ignores — what will actually land in review
    neu: keptNew.length - ignoredNew.length,
    pending: matchResult.stats.pending - ignoredPending.length,
  };
  emit({ type: 'counts', ...counts });
  // How each row was decided, in counts: the rows themselves are in the session file, never here.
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

  // Categorize + persist (createSyncSession auto-resolves payee/category).
  emit({ type: 'phase', phase: 'categorize' });
  const writeSpan = span.child('write');
  // "Skipped" here is the rule/future-dated partition above — the same list
  // `createSyncSession` counts, so this matches the session's own stats.skipped.
  const stats = { ...counts, skipped: skippedTransactions.length };

  // Always a new session, never an open one reused by account + range (DECISIONS #101).
  // On a windows-limited retry, carry forward any waiting partial session's rows so
  // retrying missing dates never hides the rows that the partial sync kept.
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
    // ONE identity-keyed map, the same one already threaded into `matchTransactions` above —
    // no positionally-aligned array to drift out of sync with it. It carries an entry for
    // every fetched row (including matched/skipped ones `createSyncSession` never looks up),
    // so every lookup `createSyncSession` performs (over `keptNew` and `pendingMatches[].provider`,
    // both subsets of `dedupedTxs`) is guaranteed to hit.
    directives: directiveByTx,
    ...(deps.categoryRules !== undefined ? { categoryRules: deps.categoryRules } : {}),
    skippedTransactions,
    ignores: deps.decisions,
    ...(deps.origin ? { origin: deps.origin } : {}),
    // Same injected clock the windowing/future-date logic above already uses — so the
    // session id is deterministic under a pinned/fake clock instead of a second,
    // uncontrolled `new Date()` read inside session creation.
    now: new Date(now),
  });
  const prior =
    input.windows?.length && deps.loadWaitingSession
      ? await deps.loadWaitingSession(accountId)
      : null;
  const session = prior ? mergePriorSession(prior, freshSession) : freshSession;
  const finalCounts = prior
    ? {
        fetched: session.stats.totalFetched,
        matched: session.stats.matched,
        neu: session.newTransactions.length,
        pending: session.pendingUpdates.length,
      }
    : counts;
  const finalStats = prior
    ? { ...finalCounts, skipped: session.skippedTransactions.length }
    : stats;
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
      ...finalCounts,
      sessionId: session.id,
      missingWindows,
    });
    return {
      accountId,
      sessionId: session.id,
      stats: finalStats,
      error: reportedError.error,
      missingWindows,
    };
  }
  emit({ type: 'account-done', ...finalCounts, sessionId: session.id });
  return { accountId, sessionId: session.id, stats: finalStats };
}
