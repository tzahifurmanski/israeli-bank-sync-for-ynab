# Design: Web-triggered real bank-sync pipeline (Phase 6)

**Status:** Implemented on 2026-06-01. This is the design as proposed, kept as a historical record and not
updated since. For the system as built, read [ARCHITECTURE.md](../ARCHITECTURE.md); for the outcome of this
design, decision 17 in [DECISIONS.md](../DECISIONS.md). (Originally: Proposed — awaiting product-owner sign-off.)
**Author:** Phase 6 implementation
**Supersedes:** the Phase-4 simulated `SyncRunner`

## 1. Problem & goal

Today `/sync` runs a **simulated** runner (`createSimulatedRunner`, a `setInterval` timer that
replays expected counts). The existing `scripts/create-*-session.ts` (since retired)
only read _pre-fetched_
`data/*.json` — **there is no end-to-end "fetch from bank → session" path in one process.**

**Goal:** when the user clicks Sync, perform a REAL per-account pipeline — fetch → match →
categorize → write a review session — streaming live per-account progress to `/sync` behind the
**same** `SyncRunner` seam, and surface per-account errors without failing the whole run.

**Verification gate:** a non-2FA account performs a real ≤6-month fetch, writes a session openable
in `/review`, streams live per-account progress, surfaces per-account errors without failing the
run, and leaks no secrets in logs.

## 2. Decisions (the spike forks) — owner-confirmed

| #   | Fork               | Decision                                                                                 | Rationale (evidence)                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --- | ------------------ | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a   | Invocation         | **Spawn a CLI subprocess**                                                               | `israeli-bank-scrapers` is _patched in `node_modules`_ via `patch-package` and pulls a ~300 MB Chromium — bundling/HMR-hostile. The repo already runs the scraper as a **stdio subprocess** (the MCP server `index.ts`) and the whole pipeline as **`tsx` scripts**. `web/next.config.ts:9` carries an unexplained `serverExternalPackages:['child_process']`. Spawn = process isolation + clean kill-to-cancel + the low-novelty path. |
| b   | Progress transport | **Job + poll status**                                                                    | Real runs take _minutes_ (Isracard staggering). Zero streaming precedent (every route is `NextResponse.json`); the simulated runner is _already_ an interval poller. Server-side job state **survives a page refresh**; an SSE socket held open for minutes through `next dev` is unproven. Hidden behind `SyncRunner` → cheap to revisit.                                                                                              |
| c   | YNAB match data    | **Fetch budget history once per run**; per-account match set via `accountId`+`sinceDate` | The scraper returns only bank data; matching needs YNAB txns. Mirrors `scripts/create-isracard-session.ts` (since retired). One broad pull builds `buildPayeeCategoryMap`; a scoped pull feeds `matchTransactions`.                                                                                                                                                                                                                                     |
| d   | Date windows       | `splitDateRange` ≤ `maxMonths` (default 4; **Isracard ≤3**), `endDate` clamped to today  | Requests > 6 months FAIL. Isracard 429-blocks for _days_ on abuse.                                                                                                                                                                                                                                                                                                                                                                      |
| e   | 2FA / providers    | **Headless-first**; Hapoalim → guarded actionable error                                  | Max/VisaCal/Isracard/OneZero(token) run headless. Hapoalim new-device browser-2FA can't run headless → surface a clear, safe "register once via CLI" error.                                                                                                                                                                                                                                                                             |
| f   | Verification       | **Fetch → review, NO import**                                                            | Import writes live YNAB rows; `import_id` is sticky after deletion. Verify the pipeline up to `/review` (zero YNAB writes); the on-disk session JSON is the artifact.                                                                                                                                                                                                                                                                   |

## 3. Architecture & data flow

```
Dashboard "Sync" ─► /sync (runner chosen by NEXT_PUBLIC_REAL_SYNC; prod builds=real, next dev=simulated)
   │  real runner: POST /api/sync { accountIds, maxMonths? }
   ▼
 API route (runtime='nodejs')
   │  • resolve accountIds → full mappings from config/accounts.json (provider, itemName, acctNo, name)
   │  • spawn sync-cli in its OWN PROCESS GROUP                          ┌────────────────────────────┐
   │  • read child stdout (NDJSON), fold into in-memory JobState[jobId] │ sync-cli.ts (israeli-banks │
   │  • return { jobId }                                                │  workspace — puppeteer     │
   ▼                                                                    │  quarantine)               │
 GET /api/sync/status?job=  ◄── poll ~1s ── real SyncRunner             │  per account, SEQUENTIAL,  │
   │  maps JobState.accounts[] → SyncSnapshot.statuses[]                │  same-provider stagger:    │
 POST /api/sync/cancel?job= ─► kill process group (reaps Chromium)      │   runAccountSync(...)       │
   ▼                                                                    │    splitDateRange ≤Nmo     │
 all done ─► onComplete(accountsWithWork) ─► /review?accounts=…         │    → fetch windows         │
            (Phase-5 screen, unchanged)                                 │    → normalize → match     │
                                                                        │    → categorize            │
 src/sync/run-account-sync.ts  ◄── imported by the CLI (real deps)      │    → createSyncSession     │
   pure modulo INJECTED I/O → unit-tested with fakes (no net/puppeteer) │    → writeSyncSession       │
                                                                        │  emits pre-redacted NDJSON │
                                                                        └────────────────────────────┘
```

## 4. Component design

### 4.1 `src/sync/sync-windows.ts` (6.2 · pure, TDD)

`splitDateRange(start: string, end?: string, maxMonths = 4, now = Date.now()): { start: string; end: string }[]`
— ordered YYYY-MM-DD windows ≤ `maxMonths`; `end` defaults to and is **clamped to** today (from
injected `now`); `start > end` → `[]`; DST-safe (noon-UTC parsing); leap/month-end correct. Mirrors
the injected-clock pattern of `dashboard-view.ts` (`now` as ms epoch).

### 4.2 `src/sync/run-account-sync.ts` (6.3 · injectable routine — the heart)

```ts
runAccountSync(input: AccountSyncInput, deps: AccountSyncDeps, onEvent: (e: SyncEvent) => void): Promise<AccountSyncResult>
```

- `deps` injects all I/O: `fetchWindow(params, start, end)`, `getYnabTransactions({accountId, sinceDate})`,
  a pre-built `payeeCategoryMap` (history fetched once per run by the caller), `getCategories`,
  `getExistingPayees`, `listExistingSessions`, `writeSession`. → **zero network/puppeteer in tests.**
- Flow: emit `connect` → `splitDateRange` → fetch each window (\*\*fetch error → emit `account-error`
  - `return` = the isolation primitive\*\*) → `normalizeProviderTransaction` → `matchTransactions(provider, ynab)`
    → categorize (`buildPayeeCategoryMap` / `findPayeeCategory`) → `createSyncSession` → `writeSyncSession`
    → emit `counts` + `session` + `account-done`.
- Use the **raw config `provider`** for the scraper (`oneZero`,`visaCal`), NOT `toProviderKey`.
- Dedup vs existing sessions for the same account/range; guard the minute-granular session id.

### 4.3 `scripts/sync-cli.ts` (6.4 · the only real-client import)

- Args: a JSON job spec (account params + per-provider window/stagger) via argv/stdin.
- Wires real `ScraperClient` + `YnabClient` adapters into `runAccountSync`, **sequentially**, with a
  configurable same-provider stagger delay (Isracard). Fetches YNAB history **once**, reuses it.
- Emits the frozen NDJSON events on **stdout**; logs/diagnostics to **stderr (never forwarded)**.
- `SIGTERM` → cancel at the next account/window boundary, close the browser, exit.
- Applies `redact()` to every emitted message/error.

### 4.4 API routes (6.4)

- `POST /api/sync` (`runtime='nodejs'`): resolve mappings → spawn CLI in its own process group →
  line-buffer NDJSON → update `JobState[jobId]` → `{ jobId }`. A per-account error is a field on
  `JobState`, **not** a job failure.
- `GET /api/sync/status?job=` → `JobState`.
- `POST /api/sync/cancel?job=` → `process.kill(-pid, 'SIGTERM')` (group kill reaps Chromium).
- Job registry: in-memory `Map<jobId, JobState>` for v1 (single-user local tool). _Upgrade path:_ a
  status file under `data/` for refresh-survival if needed.

### 4.5 `web/src/lib/sync-runner.ts` (6.5)

- Extend additively (`exactOptionalPropertyTypes` → assign optionals conditionally):
  ```ts
  type SyncPhase = 'queued' | <step keys> | 'done' | 'error';
  interface AccountStatus { phase; stepIdx; fetched; matched?; neu?; pending?; error?: string }
  ```
- Add `createRealSyncRunner({ fetcher? }): SyncRunner` — `start()` POSTs `/api/sync`, then polls
  `/api/sync/status` (~1s), maps `JobState.accounts[]` → `SyncSnapshot`, fires `onDone` once all
  accounts are `done`/`error`; returned `cancel` POSTs `/api/sync/cancel` and stops polling.
- **Simulated runner and its tests are untouched.**

### 4.6 `web/src/components/dashboard/sync-progress.tsx` (6.5 · minimal additive)

- `agg` + `reviewTotal` + done pills: prefer snapshot counts — `s.matched ?? plan[i].matched`, etc.
  (simulated snapshot lacks them → falls back to plan → unchanged behavior).
- Add an `error` branch: when `s.phase === 'error'`, render a red pill with `s.error` (and mark the
  step breadcrumb failed) instead of the done pills.
- `onComplete` signature becomes `onComplete(accountsWithWork: string[])`; the screen computes
  `withWork` from snapshot counts (falls back to plan); `sync/page.tsx` navigates with the passed list.

### 4.7 `web/src/app/sync/page.tsx` (6.5)

- Choose the runner: `NEXT_PUBLIC_REAL_SYNC === '1'` → `createRealSyncRunner()`, else simulated
  (**default OFF** so CI + the Playwright journey never hit banks). Use the `accountsWithWork` arg in
  `handleComplete`.

## 5. The frozen event contract (one shape: CLI stdout = JobState folding = runner input)

```ts
// CLI stdout NDJSON line — versioned, PRE-REDACTED
interface SyncEvent {
  v: 1;
  accountId: string;
  type:
    | 'phase'
    | 'counts'
    | 'session'
    | 'account-error'
    | 'account-done'
    | 'all-done'
    | 'cancelled';
  phase?: 'connect' | 'fetch' | 'match' | 'categorize';
  fetched?: number;
  matched?: number;
  neu?: number;
  pending?: number;
  sessionId?: string;
  errorType?: 'requires2FA' | 'auth' | 'blocked' | 'network' | 'unknown';
  message?: string; // safe, redacted
}

// Server job state (in-memory, keyed by jobId)
interface JobState {
  jobId: string;
  status: 'running' | 'done' | 'cancelled' | 'error';
  accounts: AccountProgress[];
}
interface AccountProgress {
  accountId: string;
  name: string;
  provider: string; // RAW config provider
  phase: 'queued' | 'connect' | 'fetch' | 'match' | 'categorize' | 'done' | 'error';
  fetched: number;
  matched?: number;
  neu?: number;
  pending?: number;
  sessionId?: string;
  error?: { type: string; message: string };
}
```

`AccountProgress` → `AccountStatus`: `phase`→phase (+`stepIdx` from step order), `fetched`→fetched,
`matched/neu/pending`→optionals, `error`→`error?: string`.

## 6. Provider matrix

| Provider        | Headless?                  | This epic         | Notes                                                                                                                                       |
| --------------- | -------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| max             | ✅                         | ship              | low-risk verification target                                                                                                                |
| visaCal         | ✅                         | ship              | returns all accounts → filter by `providerAccountNumber`                                                                                    |
| isracard / amex | ✅                         | ship              | **≤3-month window + same-provider stagger** (429 IP-block for days)                                                                         |
| oneZero         | ✅ (API OTP, stored token) | ship              | `otpLongTermToken` in 1Password                                                                                                             |
| hapoalim        | ❌ new-device 2FA          | **guarded error** | emit `requires2FA` → point to `scripts/fetch-hapoalim.ts` (one-time `ISRAELI_BANKS_SHOW_BROWSER=true` registration; **file to be created**) |

## 7. Security (6.6)

- Central `redact()` scrubs `op://…` refs, tokens, passwords, and credential field names from every
  emitted message/error. (`ScraperClient.getCredentials` and `YnabClient` throw errors embedding
  `op://vault/item/field` — never surface raw.)
- Only typed progress events cross stdout→JobState→browser; **raw child stderr is never forwarded**.
- Credentials are read by the child via the `op` CLI at fetch time and never persisted (the UI's
  "no credentials stored" promise holds).
- `/security-review` runs before merge.

## 8. Risks & mitigations (ranked)

1. **Isracard 429 IP-block (days)** → ≤3-month windows, sequential same-provider stagger, **verify on Max not Isracard**.
2. **Job state lost on HMR recompile** → acceptable for a single-user local tool (orphan child keeps running); file-backed status is the upgrade.
3. **Cancel must reap Chromium** → spawn in own process group, kill the group.
4. **Secret leakage on stdout channel** → central `redact()`, never forward raw stderr.
5. **provider-key vs scraper ProviderType** → use raw config `provider` for the scraper.
6. **Child Node ≥22.12** → verified locally (v25.6.1); pin/verify the spawned runtime.

## 9. Testing

- `sync-windows.test.ts` (TDD-first): boundaries, exact-Nmo split, clamp-to-today, leap/Feb, `start>end`→[], default end via injected `now`.
- `run-account-sync.test.ts`: fakes only — happy path + event order + counts; fetch-failure isolation; dedup; window count; id-shape regex.
- `api/sync` route test: mocked `child_process.spawn` scripted emitter — JobState folding, per-account error ≠ job failure, cancel kills child.
- `sync-runner` real-runner test: injected fake `fetcher` returning scripted status polls — snapshot mapping, `onDone`, cancel.
- `sync-progress.test.tsx`: snapshot with `error` + counts → error pill + snapshot-count pills; existing simulated tests stay green.
- Playwright: journey/dashboard specs stay on **simulated** (flag off). Real-bank e2e is the manual gate.

## 10. Verification (real local env — the gate)

`op signin`; `export ISRAELI_BANKS_VAULT=YNAB-Automation`; `npm install`;
`NEXT_PUBLIC_REAL_SYNC=1 npm run dev:web` → :3141. Sync scoped to **Max-7101** (~1-month window):
watch live progress → session written → opens in `/review` with bank-matching counts → a deliberately
failing 2nd account shows an error pill **without failing the run** → `grep` logs/status JSON for
`op://`/tokens (none) → **do NOT Import** (zero YNAB writes).

## 11. Sequencing & file plan

`0 rebase/install → 6.1 (this doc + sign-off) → 6.2 sync-windows → 6.3 run-account-sync → 6.4 CLI →
6.4 routes (∥ 6.5 runner, both vs fakes) → 6.6 redaction/2FA → /security-review → real-env gate`.

**New:** `src/sync/sync-windows.ts`(+test), `src/sync/run-account-sync.ts`(+test),
`scripts/sync-cli.ts`, `web/src/app/api/sync/{route,status/route,cancel/route}.ts`,
`scripts/fetch-hapoalim.ts`, this doc.
**Modified:** `web/src/lib/sync-runner.ts`, `web/src/components/dashboard/sync-progress.tsx`,
`web/src/app/sync/page.tsx`; aliases in `web/next.config.ts` **only if** a bundled module imports a new `@sync` module.

## 12. Sign-off & verification results

- [x] Product owner approved decisions (a)–(f) and the provider matrix (§6) via interview (2026-06-01).

**Real-environment verification (2026-06-01):**
- Direct CLI run against **Max-7101** (1-month window): real scrape → 8 transactions → match (vs real YNAB) → categorize (5/8 auto) → valid `pending_review` session; session `stats` matched the streamed events; secret scan of the session = 0 hits.
- Server e2e (`POST /api/sync` → poll `GET /api/sync/status`): job tracked to terminal; a per-account `auth` error was isolated (job `done`, not failed); `op://[redacted]` confirmed in the live HTTP error — secrets don't leak. Surfaced + fixed a real bug: the job registry must be `globalThis`-backed (Next dev splits route bundles).
- Session served through the live server: the dashboard showed the account `review`/pending 8 and `/api/sessions` listed it — i.e. it opens in `/review`.
- Operational note: `op` must be UNLOCKED before `npm run dev:web` (the detached spawned CLI can't surface a biometric prompt); otherwise each account fails with a clear, redacted `auth` error.
- Not exercised: cross-account import to real YNAB (writes live rows; out of scope per decision (f)).
