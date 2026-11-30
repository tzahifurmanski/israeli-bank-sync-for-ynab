/**
 * scripts/probe-payee-map.ts — STRICTLY READ-ONLY LIVE-API PROBE.
 *
 * This script NEVER writes to YNAB. It makes GET requests only — no POST, PUT, or
 * DELETE call appears anywhere in this file — and it never touches a bank. Run it
 * freely; there is nothing to clean up afterward.
 *
 * WHY THIS EXISTS
 * `buildPayeeCategoryMap` (`src/sync/matcher.ts`) builds a payee→category map from
 * YNAB transaction history, skipping a row only when
 *   `if (!tx.payee_name || !tx.category_id || !tx.category_name) continue;`
 * That guard has NO transfer filter. A YNAB *transfer* row that also carries a
 * category (transfers to a tracking account, e.g. "Transfer : Investment - Broker",
 * are categorizable in YNAB even though ordinary inter-budget transfers are not)
 * leaks into the map as an ordinary payee. Any bank row a matcher/rule ever renders
 * with that exact payee name would then inherit a category meant for a transfer —
 * a permanent-if-it-ever-fires data-hygiene bug.
 *
 * The FIX (a later, separate change — NOT this file) adds `|| tx.transfer_account_id`
 * to that guard. This script is the BEFORE/AFTER evidence:
 *   - run it now (pre-fix) to capture the leak — how many entries, which payees;
 *   - run it again after the fix lands to prove exactly those entries disappeared
 *     and the map is otherwise unchanged (diff the two written JSON files).
 *
 * WHAT IT READS
 *   Phase 1 (always, once --run is passed):
 *     GET /budgets, GET /budgets/{b}/transactions?since_date=...
 *   Phase 2 (only with --session):
 *     GET /budgets/{b}/accounts, plus everything the real per-account sync path
 *     reads (categories/payees/rules/aliases/decisions) via the exact same
 *     `runSyncJob` orchestrator the standalone app's worker uses — see
 *     `src/sync/sync-cli-core.ts`. The "bank" side is a hand-rolled STUB that
 *     returns 2 fixed synthetic rows; `israeli-bank-scrapers` is never imported
 *     and no bank is ever contacted.
 * `new YnabClient()` does its own `op read` for the YNAB token — expect exactly ONE 1Password biometric prompt.
 *
 * USAGE
 *   npx tsx scripts/probe-payee-map.ts
 *     → prints the full call plan and exits 0. NO network calls at all.
 *
 *   npx tsx scripts/probe-payee-map.ts --run [--since YYYY-MM-DD] [--budget <id>] [--out <dir>]
 *     → Phase 1 only: measures the leak against real YNAB history. Read-only.
 *
 *   npx tsx scripts/probe-payee-map.ts --run --session [--account <ynabAccountId>] \
 *     [--since YYYY-MM-DD] [--budget <id>] [--out <dir>]
 *     → Also runs Phase 2: drives the real `runSyncJob` production path (real YNAB
 *       reads, real provider/category-rule/alias/decision loaders) with a STUBBED
 *       scraper returning 2 synthetic rows, and reads back the written session's
 *       `payeeCategoryMap`. The session is written into a fresh `mkdtemp()`
 *       directory — never `data/sessions` — and left on disk for inspection.
 *
 * SAFETY DESIGN NOTES
 *   - No arm flag beyond `--run` exists because there is nothing dangerous to arm:
 *     every call in both phases is a GET. `--session` additionally exercises
 *     `runSyncJob`, but its `ScraperPort` is a local stub (no bank credentials, no
 *     `israeli-bank-scrapers` import) and its `writeSession` target is a brand-new
 *     temp directory, never the real `data/sessions`.
 *   - Every error message is passed through `redact()` before being printed —
 *     never a token, never an `op://` reference.
 */
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { YnabClient } from '../mcp-servers/ynab/src/ynab-client.js';
import type { Account } from '../mcp-servers/ynab/src/types.js';
import { redact } from '../src/sync/redact.js';
import {
  buildPayeeCategoryMap,
  isTransferPayeeName,
  normalizePayeeName,
} from '../src/sync/matcher.js';
import { mapYnabTransactions } from '../src/sync/ynab-map.js';
import type { YnabTransaction, PayeeCategoryMapping, SyncSession } from '../src/sync/types.js';
import {
  runSyncJob,
  makeEmitter,
  type SyncJobDeps,
  type ScraperPort,
  type ScraperFetchResult,
} from '../src/sync/sync-cli-core.js';
import type { JobSpec, SyncEvent } from '../src/sync/sync-events.js';
import { loadProviderRules } from '../src/sync/provider-rules.js';
import { loadCategoryRules } from '../src/sync/category-rules-io.js';
import { loadAliasStore } from '../src/sync/payee-aliases.js';
import { loadDecisionLookup } from '../src/sync/sync-decisions-io.js';
import { writeSyncSession } from '../src/sync/session-writer.js';
import { writeJsonAtomic } from '../src/sync/write-json-atomic.js';

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

const USAGE = `Usage:
  npx tsx scripts/probe-payee-map.ts
      Dry run — prints the full call plan, makes ZERO network calls, exits 0.

  npx tsx scripts/probe-payee-map.ts --run [--since YYYY-MM-DD] [--budget <id>] [--out <dir>]
      Phase 1 only: measures the payee->category map leak against real YNAB
      history. STRICTLY READ-ONLY (GET-only, never touches a bank).

  npx tsx scripts/probe-payee-map.ts --run --session [--account <ynabAccountId>] \\
      [--since YYYY-MM-DD] [--budget <id>] [--out <dir>]
      Also runs Phase 2: drives the real runSyncJob production path against a
      STUBBED scraper (2 synthetic rows, no bank call) and reads back the written
      session's payeeCategoryMap. Still zero YNAB writes, zero bank calls.

Flags:
  --run              Required to do anything beyond print the plan.
  --since <date>     History window start (YYYY-MM-DD). Default: 12 months before today.
  --budget <id>      YNAB budget id. Default: "last-used".
  --out <dir>        Output dir for the written payee-map JSON.
                     Default: $CLAUDE_SCRATCHPAD if set, else ./probe-out.
  --session          Also run Phase 2 (the production runSyncJob path).
  --account <id>     Account to sync in Phase 2. Default: first open, non-deleted,
                     on-budget account.
  --help, -h         Show this text.
`;

interface CliArgs {
  help: boolean;
  run: boolean;
  since: string;
  budgetId: string;
  outDir: string;
  session: boolean;
  accountId: string | null;
  unrecognized: string[];
}

/** ~12 months back, UTC-sliced YYYY-MM-DD — a broad history window, not a
 *  precision-critical cutoff. */
function defaultSinceYmd(): string {
  const d = new Date();
  d.setMonth(d.getMonth() - 12);
  return d.toISOString().slice(0, 10);
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    help: false,
    run: false,
    since: defaultSinceYmd(),
    budgetId: 'last-used',
    outDir: process.env.CLAUDE_SCRATCHPAD ?? './probe-out',
    session: false,
    accountId: null,
    unrecognized: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      args.help = true;
    } else if (a === '--run') {
      args.run = true;
    } else if (a === '--session') {
      args.session = true;
    } else if (a === '--since') {
      args.since = argv[++i] ?? args.since;
    } else if (a === '--budget') {
      args.budgetId = argv[++i] ?? args.budgetId;
    } else if (a === '--out') {
      args.outDir = argv[++i] ?? args.outDir;
    } else if (a === '--account') {
      args.accountId = argv[++i] ?? null;
    } else if (a !== undefined) {
      args.unrecognized.push(a);
    }
  }

  return args;
}

// -------------------------------------------------------------------------------------------
// Small pure helpers
// -------------------------------------------------------------------------------------------

/** One line per leaked map entry. Shared by both phases so their output can't drift apart. */
function printEntries(entries: PayeeCategoryMapping[]): void {
  for (const e of entries) {
    console.log(`    - "${e.originalPayeeName}" -> "${e.categoryName}" (count=${e.count})`);
  }
}

/** The single line a run is judged by. `label` distinguishes the two phases. */
function printVerdict(label: string, leakedCount: number): void {
  const outcome = leakedCount > 0 ? `LEAKED ${leakedCount} entries` : 'CLEAN (0 leaked entries)';
  console.log(`\nVERDICT (${label}): ${outcome}`);
}

/** `days` days before today as local (not UTC) YYYY-MM-DD; `daysAgoYmd(0)` is today. */
function daysAgoYmd(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Noon UTC on the given YMD — comfortably clear of `parseProviderDate`'s Israel wall-clock
 *  conversion (+2h in winter, +3h in summer), so the calendar date never rolls over. */
function isoAtNoonUtc(ymd: string): string {
  return `${ymd}T12:00:00.000Z`;
}

/** Never let a caught error's raw text (which could echo an op:// ref) reach the console. */
function safeErrorMessage(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err));
}

/**
 * Mirrors `buildPayeeCategoryMap`'s own admission guard EXACTLY (matcher.ts):
 *   `if (!tx.payee_name || !tx.category_id || !tx.category_name) continue;`
 * Used to count how many transfer-carrying history rows actually reach the map,
 * as opposed to merely having a `transfer_account_id`.
 */
function reachesPayeeCategoryMap(t: YnabTransaction): boolean {
  return Boolean(t.payee_name) && Boolean(t.category_id) && Boolean(t.category_name);
}

// -------------------------------------------------------------------------------------------
// Phase 0 — the dry-run plan
// -------------------------------------------------------------------------------------------

function printPlan(args: CliArgs): void {
  const outDir = path.resolve(args.outDir);
  console.log(`
This is a DRY RUN. No network calls were made. Re-run with --run to execute
Phase 1 below for real (add --session to also run Phase 2).

This probe is STRICTLY READ-ONLY: every call is a GET. It never calls a YNAB
write endpoint (no POST/PUT/DELETE) and never contacts a bank.

Target (as given so far): budget="${args.budgetId}"  since="${args.since}" (default:
  12 months before today, computed)  out="${outDir}"
  session=${args.session ? 'ENABLED (--session)' : 'disabled — pass --session to also exercise Phase 2'}
  account="${args.accountId ?? '(auto — first open, non-deleted, on-budget account)'}"

Full call plan:

  PHASE 1 — the payee-map measurement (read-only, zero writes)
    1. GET  /budgets                                          resolve+print budget name
    2. GET  /budgets/{budget}/transactions?since_date=${args.since}
                                                                the history window
    3. mapYnabTransactions(...) -> buildPayeeCategoryMap(...)  (no network — pure)
    4. Report: raw/history/map counts; LEAK POPULATION (rows with a truthy
       transfer_account_id, and how many of those reach the map); LEAKED ENTRIES
       (structural: keyed by normalizePayeeName over those rows) vs. entries that
       merely LOOK like a transfer by name (a mismatch is printed loudly); the
       SPLIT-SHAPE QUESTION (transfer rows that are also splits, for
       buildSplitShapeMap's sibling guard)
    5. Write the full map to <out>/payee-map-<timestamp>.json (sorted by key, so
       two runs can be diffed with diff/jq)
    6. Print a VERDICT line: "LEAKED n entries" or "CLEAN (0 leaked entries)"
${
  args.session
    ? `
  PHASE 2 — the production path (--session), real YNAB, NO bank call
    7.  GET  /budgets/{budget}/accounts                        pick target account
                                                                (--account or first
                                                                open on-budget one)
    8.  runSyncJob(...) with a STUB ScraperPort (2 synthetic rows, no bank call)
        and the REAL YnabClient + the real provider/category-rule/alias/decision
        loaders (exactly what scripts/sync-cli.ts wires up) — writes a session
        JSON into a fresh mkdtemp() dir, NEVER data/sessions
    9.  Read the session back; report payeeCategoryMap.length and the count of
        entries whose originalPayeeName matches /^\\s*transfer\\s*:/i; print a
        VERDICT line for the session
`
    : `
  PHASE 2 — skipped (pass --session to also drive the production runSyncJob path
    against a stub scraper; still zero bank calls, zero YNAB writes)
`
}
Nothing above has been called. Exiting 0.
`);
}

// -------------------------------------------------------------------------------------------
// Phase 1 — the payee-map measurement
// -------------------------------------------------------------------------------------------

async function runPhase1(ynab: YnabClient, args: CliArgs, outDir: string): Promise<void> {
  console.log('\n=== PHASE 1: payee-map measurement (read-only) ===');

  let budgetName = '(unresolved)';
  try {
    const budgetsResp = await ynab.getBudgets();
    budgetName =
      args.budgetId === 'last-used'
        ? (budgetsResp.default_budget?.name ?? '(unknown — "last-used" but no default_budget)')
        : (budgetsResp.budgets.find((b) => b.id === args.budgetId)?.name ?? '(not found)');
  } catch (err) {
    console.log(`  (could not resolve budget name: ${safeErrorMessage(err)})`);
  }
  console.log(`  Budget: "${budgetName}" (${args.budgetId})`);
  console.log(`  History window: since ${args.since}`);

  const resp = await ynab.getTransactions(args.budgetId, { sinceDate: args.since });
  const totalRaw = resp.transactions.length;
  const history = mapYnabTransactions(resp.transactions);
  const map = buildPayeeCategoryMap(history);

  console.log(`  Raw transactions fetched:     ${totalRaw}`);
  console.log(`  Mapped history rows:          ${history.length}`);
  console.log(`  Payee->category map entries:  ${map.size}`);

  // --- LEAK POPULATION ---
  const transferRows: YnabTransaction[] = [];
  const transferPayeeKeys = new Set<string>();
  for (const t of history) {
    if (!t.transfer_account_id) continue;
    transferRows.push(t);
    if (t.payee_name) transferPayeeKeys.add(normalizePayeeName(t.payee_name));
  }
  const transferRowsReachingMap = transferRows.filter(reachesPayeeCategoryMap);

  console.log(`\n  LEAK POPULATION`);
  console.log(`    History rows with a truthy transfer_account_id: ${transferRows.length}`);
  console.log(
    `    ...of those, with payee_name + category_id + category_name (reach the map): ` +
      `${transferRowsReachingMap.length}`
  );

  // --- LEAKED ENTRIES (structural — never by string matching) ---
  const leakedEntries: PayeeCategoryMapping[] = [];
  for (const [key, value] of map) {
    if (transferPayeeKeys.has(key)) leakedEntries.push(value);
  }

  console.log(
    `\n  LEAKED ENTRIES (map entries whose key came from a transfer_account_id row): ` +
      `${leakedEntries.length}`
  );
  printEntries(leakedEntries);

  // --- Cross-check: entries that merely LOOK like a transfer by name ---
  const looksLikeTransfer: PayeeCategoryMapping[] = [];
  for (const value of map.values()) {
    if (isTransferPayeeName(value.originalPayeeName)) looksLikeTransfer.push(value);
  }
  console.log(
    `\n  Entries that merely LOOK like a transfer by name (/^\\s*transfer\\s*:/i): ` +
      `${looksLikeTransfer.length}`
  );
  if (looksLikeTransfer.length !== leakedEntries.length) {
    console.log(
      `  ⚠️  MISMATCH: structural leak count (${leakedEntries.length}) != ` +
        `name-pattern count (${looksLikeTransfer.length}) — this disagreement is itself a ` +
        `finding worth investigating:`
    );
    const leakedKeys = new Set(leakedEntries.map((e) => e.payeeName));
    const lookKeys = new Set(looksLikeTransfer.map((e) => e.payeeName));
    for (const e of leakedEntries) {
      if (!lookKeys.has(e.payeeName)) {
        console.log(
          `    structural-only (transfer row, non-"Transfer :" name): "${e.originalPayeeName}"`
        );
      }
    }
    for (const e of looksLikeTransfer) {
      if (!leakedKeys.has(e.payeeName)) {
        console.log(
          `    name-pattern-only ("Transfer :"-named, no transfer row reached the map): "${e.originalPayeeName}"`
        );
      }
    }
  } else {
    console.log('  (counts agree)');
  }

  // --- SPLIT-SHAPE QUESTION ---
  const transferSplitRows = transferRows.filter((t) => (t.subtransactions?.length ?? 0) > 0);
  console.log(`\n  SPLIT-SHAPE QUESTION (does buildSplitShapeMap need the same guard?)`);
  console.log(
    `    History rows with BOTH transfer_account_id AND non-empty subtransactions: ` +
      `${transferSplitRows.length}`
  );
  for (const t of transferSplitRows.slice(0, 5)) {
    console.log(`      - id=${t.id} payee="${t.payee_name ?? '(none)'}" date=${t.date}`);
  }

  // --- Write the full map ---
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(outDir, `payee-map-${timestamp}.json`);
  const sorted = [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, v]) => v);
  await writeJsonAtomic(outFile, sorted);
  console.log(`\n  Full map written to: ${path.resolve(outFile)}`);

  printVerdict('payee-map', leakedEntries.length);
}

// -------------------------------------------------------------------------------------------
// Phase 2 — the production path (--session only)
// -------------------------------------------------------------------------------------------

async function runPhase2(ynab: YnabClient, args: CliArgs): Promise<void> {
  console.log('\n=== PHASE 2: production path (--session), real YNAB, NO bank call ===');

  const accountsResp = await ynab.getAccounts(args.budgetId);
  let account: Account | undefined;
  if (args.accountId) {
    account = accountsResp.accounts.find((a) => a.id === args.accountId);
    if (!account) {
      throw new Error(`--account "${args.accountId}" was not found in budget "${args.budgetId}".`);
    }
    if (account.deleted || account.closed) {
      throw new Error(`Account "${account.name}" is deleted/closed — refusing to probe it.`);
    }
  } else {
    account = accountsResp.accounts.find((a) => !a.deleted && !a.closed && a.on_budget);
    if (!account) {
      throw new Error('No open, non-deleted, on-budget account found — pass --account explicitly.');
    }
  }
  console.log(`  Target account: "${account.name}" (${account.id})`);

  const todayYmd = daysAgoYmd(0);
  const startYmd = daysAgoYmd(7);
  const yesterdayYmd = daysAgoYmd(1);

  // A hand-rolled, in-memory ScraperPort — no israeli-bank-scrapers import, no
  // bank ever contacted. Always returns the SAME 2 obviously-synthetic rows,
  // regardless of the provider/dates runSyncJob asks for.
  const scraperStub: ScraperPort = {
    fetchTransactions: () =>
      Promise.resolve<ScraperFetchResult>({
        success: true,
        accounts: [
          {
            accountNumber: 'PROBE-0000',
            txns: [
              {
                type: 'normal',
                date: isoAtNoonUtc(todayYmd),
                processedDate: isoAtNoonUtc(todayYmd),
                originalAmount: -12.34,
                originalCurrency: 'ILS',
                chargedAmount: -12.34,
                description:
                  'PROBE-PAYEE-MAP SYNTHETIC TXN 1 (no bank call — scripts/probe-payee-map.ts)',
                status: 'completed',
                identifier: 'probe-payee-map-txn-1',
              },
              {
                type: 'normal',
                date: isoAtNoonUtc(yesterdayYmd),
                processedDate: isoAtNoonUtc(yesterdayYmd),
                originalAmount: -23.45,
                originalCurrency: 'ILS',
                chargedAmount: -23.45,
                description:
                  'PROBE-PAYEE-MAP SYNTHETIC TXN 2 (no bank call — scripts/probe-payee-map.ts)',
                status: 'completed',
                identifier: 'probe-payee-map-txn-2',
              },
            ],
          },
        ],
      }),
  };

  const tmpSessionsDir = await mkdtemp(path.join(os.tmpdir(), 'probe-payee-map-session-'));
  console.log(
    `  Sessions will be written to a FRESH temp dir (never data/sessions): ${tmpSessionsDir}`
  );

  const jobSpec: JobSpec = {
    budgetId: args.budgetId,
    sessionsDir: tmpSessionsDir,
    historySinceDate: args.since,
    staggerMs: 0,
    showBrowser: false,
    accounts: [
      {
        ynabAccountId: account.id,
        ynabAccountName: account.name,
        // Any provider the app syncs works here (SYNC_PROVIDERS): fetchWindowVia only checks
        // membership to route the call; the stub above ignores the value entirely.
        provider: 'max',
        startDate: startYmd,
        endDate: todayYmd,
      },
    ],
    // Unused: `deps.ynab` below is already an authenticated real YnabClient, and
    // `deps.scraperFor` is the local stub — runSyncJob never reads spec.credentials
    // itself (only scripts/sync-cli.ts's real construction of YnabClient/ScraperClient
    // does that). Left empty/blank on purpose; never a real secret.
    credentials: { ynabAccessToken: '', banks: {} },
  };

  const deps: SyncJobDeps = {
    ynab,
    scraperFor: () => scraperStub,
    loadProviderRules,
    loadCategoryRules,
    loadAliasStore,
    loadDecisionLookup,
    writeSession: writeSyncSession,
    // The stub bank never signs in, so there is no sign-in to repeat: no history.
    loadLoginOutcomes: () => Promise.resolve(new Map()),
    logDiag: (line) => process.stderr.write(`[probe-diag] ${line}\n`),
    sleep: () => Promise.resolve(),
    now: Date.now,
    isCancelled: () => false,
  };

  let capturedSessionId: string | undefined;
  const emit = makeEmitter((line) => {
    console.log(`  [event] ${line}`);
    try {
      const evt = JSON.parse(line) as SyncEvent;
      if (evt.type === 'session' && evt.sessionId) capturedSessionId = evt.sessionId;
    } catch {
      // makeEmitter's own output is always valid JSON; ignore defensively.
    }
  });

  await runSyncJob(jobSpec, deps, emit);

  if (!capturedSessionId) {
    console.log(
      '\n  No session was written (no "session" event observed) — nothing to read back. ' +
        'Check the [event] log above for why (e.g. the synthetic rows were matched/skipped).'
    );
    return;
  }

  const sessionPath = path.join(tmpSessionsDir, `${capturedSessionId}.json`);
  const raw = await readFile(sessionPath, 'utf-8');
  const session = JSON.parse(raw) as SyncSession;
  const transferPrefixed = session.payeeCategoryMap.filter((e) =>
    isTransferPayeeName(e.originalPayeeName)
  );

  console.log(`\n  Session written to: ${path.resolve(sessionPath)}`);
  console.log(`  payeeCategoryMap.length: ${session.payeeCategoryMap.length}`);
  console.log(
    `  Entries whose originalPayeeName matches /^\\s*transfer\\s*:/i: ${transferPrefixed.length}`
  );
  printEntries(transferPrefixed);

  printVerdict('session', transferPrefixed.length);
}

// -------------------------------------------------------------------------------------------
// main
// -------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log(USAGE);
    return;
  }

  if (!args.run) {
    printPlan(args);
    return;
  }

  if (args.unrecognized.length > 0) {
    console.error(`Unrecognized argument(s): ${args.unrecognized.join(' ')}\n`);
    console.error(USAGE);
    process.exit(1);
  }

  if (!YMD_RE.test(args.since)) {
    console.error(`✗ --since "${args.since}" is not a valid YYYY-MM-DD date.\n`);
    console.error(USAGE);
    process.exit(1);
  }

  const outDir = path.resolve(args.outDir);
  await mkdir(outDir, { recursive: true });

  console.log(
    `Probe starting (READ-ONLY). budget=${args.budgetId} since=${args.since} out=${outDir}`
  );
  console.log(
    '  Constructing YnabClient() — this does its OWN `op read` for the token: expect ONE ' +
      '1Password biometric prompt.'
  );

  const ynab = new YnabClient();

  await runPhase1(ynab, args, outDir);

  if (args.session) {
    await runPhase2(ynab, args);
  } else {
    console.log(
      '\n(--session not passed — skipping Phase 2. Pass --session to also exercise the ' +
        'production runSyncJob path.)'
    );
  }
}

main().catch((err: unknown) => {
  console.error(`\n✗ Fatal: ${safeErrorMessage(err)}`);
  process.exit(1);
});
