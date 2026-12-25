# Sync logic and import rules — reference

How a fetched bank row becomes a YNAB transaction: how it is matched against the budget, what the
review-decisions ledger remembers, how categories, payees, transfers and splits are decided, and
what the YNAB API does that the code works around. The one-line rules are in
[AGENTS.md](../../AGENTS.md); this file holds the detail and the reasons behind them. The code is
under `src/sync/`, one line per module in [module-map.md](module-map.md).

## Contents

- [Transaction matching](#transaction-matching)
- [Pending rows and updates](#pending-rows-and-updates)
- [Transfers](#transfers)
- [Employer-budget rows](#employer-budget-rows)
- [Categories](#categories)
- [Payee names and learned aliases](#payee-names-and-learned-aliases)
- [The review-decisions ledger](#the-review-decisions-ledger)
- [Finishing a review](#finishing-a-review)
- [Split transactions](#split-transactions)
- [Category propagation](#category-propagation)
- [How a sync worker ends](#how-a-sync-worker-ends)
- [Dates and fetch windows](#dates-and-fetch-windows)
- [Key functions](#key-functions)
- [YNAB API gotchas](#ynab-api-gotchas)

## Transaction matching

For each fetched bank row the matcher decides whether YNAB already has it (`matched`), has it as
a pending row to update (`pendingMatches`), or does not have it (new). It prevents duplicates even
when the existing YNAB transactions carry no import_id (DECISIONS #4).

### Where the code is

- `matchTransactions` and the order of the tiers: `src/sync/match-transactions.ts` (`PASS_1`,
  `PASS_2`). Each tier is one function in `match-tiers.ts` that returns a claim and never writes
  the claimed set; the windows and pairwise tests are in `match-criteria.ts`; import ids are in
  `import-id.ts` (DECISIONS #133).
- `matcher.ts` only re-exports them, so older imports through it still work. New code imports
  the owning module and never adds code to `matcher.ts`.
- Each entry of `PASS_1` and `PASS_2` is a pair, the rule's name and its tier. The name goes with
  each claim into `MatchResult.matchedBy`, the session file and, counted, the log, to explain a match
  later; nothing decides anything by it (DECISIONS #173).
- `match-transactions.test.ts` pins every adjacent pair of tiers. A new or changed tier needs a
  permutation test (DECISIONS #70).
- `MatchOptions.provider` is required (DECISIONS #31). It is the same string `toYnabTransactions`
  receives, so the import-id tier compares against the ids the import really writes.
- `matchTransactions(providerTransactions, ynabTransactions, { provider, decisions })` consults
  the ledger inside the one entry point
  every caller goes through, so no caller can forget it.

### Tier order

Before any tier runs, every fetched row's exact import id is reserved for the YNAB row that
carries it (`reserveExactImportIds`). Without that pre-pass the outcome depends on fetch order: a
new row of the same amount within a day, listed before the row that owns the id, takes the
owner's cleared YNAB row by date and amount; the owner then ends `new`, is refused as a duplicate,
and the new row is never created (DECISIONS #70).

Pass 1 runs on every row. Pass 2 runs only on the rows pass 1 left, once every exact claim has its
YNAB row.

| Priority | Tier (`match-tiers.ts`) | Pass | Claims | Date window | Amount |
|---|---|---|---|---|---|
| 1 | `importIdTier` | 1 | The YNAB row with this row's exact import id, else one with a legacy id | exact: any date; legacy: ±`LEGACY_IMPORT_ID_MAX_DRIFT_DAYS` (3) days | exact id: any; legacy: must agree |
| 1.5 | `ledgerTier` | 1 | The YNAB row the ledger reconciled with this bank row | — | key, plus the recorded `bankAmount` when siblings share the key |
| 2 | `clearedDateAmountTier` | 1 | A cleared row, ledger-guarded (`isSettledWithOther`) | ±1 day | exact |
| 3 | `pendingDateAmountTier` | 1 | A pending row | ±1 day | exact |
| 3.25 | `restatementRepairTier` | 2 | The row we imported, at an amount the provider has since re-stated | id rebuilt | the YNAB row's |
| 3.3 | `legacyIdDateOnlyTier` | 2 | A legacy import id on date alone | ±3 days | any |
| 3.5 | `transferPlaceholderTier` | 2 | A rule transfer's pending placeholder in the target account | ±3 days | none; same sign, ₪0 either |
| 4 | `pendingPayeeTier` | 2 | A pending row with the same payee | ±3 days | exact |
| 5 | `pendingFuzzyPayeeTier` | 2 | The one pending row with the same payee in reach, when no other bank row reaches it | ±3 days | ±`FUZZY_PAYEE_AMOUNT_TOLERANCE` (400 ILS), same sign; ₪0 either |
| 5.5 | `scheduleMergedTier` | 2 | The row YNAB merged our import into | ±`SCHEDULE_MATCH_DRIFT_DAYS` (10) days | exact |
| — | none | — | New | — | — |

Tier 5 is wide enough for a monthly payment scheduled in YNAB at an amount the bank has since
changed, so it never guesses (DECISIONS #153): with two YNAB rows in its reach, or two bank rows
that reach the same YNAB row, every row involved goes to review as new. A claim rewrites the YNAB
row to the bank's date and amount, and the review shows the old values.

Every pending tier applies the ledger's `isSettledWithOther` guard. YNAB history for matching is
fetched from the window start minus `HISTORY_LOOKBACK_DAYS` (10, the widest tier's reach), so no
tier misses a YNAB row dated just before the range. `payeeNamesMatch` is the payee test of tiers 4
and 5 (see [Key functions](#key-functions)).

### Import ids

The format is `ys:{provider≤8}:{yymmdd}.{identifier tail}.{milliunits}`, at most 36 characters,
for example `ys:hapoalim:260805.40000404.-1187420` (DECISIONS #40).

- **Only `identifier | date | amount` feed it.** That is the triple `run-account-sync`'s
  cross-window dedup already treats as a row's identity. Description and memo are left out because
  a provider may re-word either between fetches, and an id that changes between syncs creates a
  second copy.
- **Why the date and amount are in it.** A Bank Hapoalim `identifier` is the bank's reference
  number, which for a recurring payment is a stable counterparty or agreement code: a recurring
  deposit carries the same reference (say `40000101`) every month, and a monthly card payment's
  reference is the card's number. One fetch can also carry one reference on two rows. An id of
  the identifier alone would be refused by YNAB as a `duplicate_import_id` for every later
  instance, so the payment would never reach the budget.
- **Truncation** only ever shortens the identifier tail, from the left; the date and amount are
  never cut. The provider segment is sliced to 8 characters so the prefix can never crowd them out
  (a no-op for every provider in use; every key in `accounts.schema.json`'s enum stays distinct
  under the slice). There is no `:N` occurrence suffix.
- **The old form is still matched, never written.** `importIdCandidates` returns
  `{ exact, legacy }`. `exact` (the current form) matches unguarded, since the date is inside the
  id and editing a row in YNAB does not rewrite its import_id. `legacy` is `ys:{provider}:{identifier}`
  plus the retired scripts' `ys:onezr:` and `ys:isrcrd:` first-36 forms (`LEGACY_IMPORT_ID_CODES`).
- **A legacy id is honoured only within `LEGACY_IMPORT_ID_MAX_DRIFT_DAYS` (3) of the bank row's
  date**, and in pass 1 only when the amount agrees too (`findLegacyImportIdMatch`). Without the
  window this month's row would claim last month's YNAB row and be `matched`, never offered. The
  amount check matters because a legacy id names only the identifier: for a same-day pair sharing
  one reference, fetch order would decide which bank row claims the single YNAB row, the loser
  would be silently `matched`, and the rightful owner would be created again.
- **The date-only acceptance** (priority 3.3, pass 2) bridges a row whose amount the user edited in
  YNAB, once every exact-amount claimant has taken its row.
- The import-id tier honours the claimed set and never re-offers a split parent. It does re-offer
  an uncategorised row (see the re-offer rule under [Split transactions](#split-transactions)).
- YNAB cannot change the `import_id` of an existing transaction, so a row imported under one id
  keeps it; the date and amount tiers handle later runs.

### Import ids from other tools

Budgets populated by Caspion or moneyman carry import ids that do not start with `ys:` and cannot
be rebuilt from a bank fetch here, so `importIdTier` skips them and `clearedDateAmountTier`
matches them by date (±1 day) and exact amount instead:

- **Caspion:** the first 10 characters of the date, then the charged amount as a plain number,
  then the description, all cut to 36 characters with no prefix and no separator (for example
  `2026-03-14-45.9SUPER MARKET TEL AVIV`). Rows it wrote before December 2024 have no
  `import_id`. It sends `cleared: 'cleared'`, omits `approved`, sets `category_id` only on an
  exact category-name match, and uses the memo as `payee_name` when the memo starts with the
  Hebrew word for "in favour of" (`לטובת`).
- **moneyman:** 32 lowercase hex characters (the start of a SHA-256) with no prefix (for example
  `f6d1f768a6250bb4989ffc56a407d957`). Before the end of September 2026 the id was a decimal
  integer as text. It sends `cleared: 'cleared'` for a completed row and omits `cleared`
  otherwise, sends `approved: false`, and sets no category. Because its non-completed rows still
  carry an `import_id`, `isPendingTransaction` is `false` and `clearedDateAmountTier` matches them.

### Restatement repair (pass 2)

The row we already created, whose `chargedAmount` the provider has since re-stated (a
foreign-currency card charge settling), is `matched`, never created again.

- The tier scans the fetched history and, for every row carrying an id this pipeline wrote,
  rebuilds the id this bank row would have carried at that row's own amount, and compares whole
  strings. Neither a fixed id prefix nor a suffix test works: the identifier tail is truncated to
  whatever the amount leaves room for, so the same row at −₪999 and −₪1,001 shares no prefix, and a
  suffix test would let identifier `1234` claim a row encoding `234`.
- It runs in pass 2 because two rows can share (identifier, date): in pass 1 whichever came first
  would claim the other's YNAB row, and the rightful owner would be created again.
- **It refuses to guess.** The amount is read off the candidate YNAB row, so every unmatched row
  sharing that identifier and date reproduces the candidate's id byte for byte, and the owner is
  unprotected exactly when its own amount moved. When more than one unmatched row could have
  written the candidate's id, the tier declines and both reach review: a row the user can see beats
  one silently swallowed.

### Transfer-placeholder tier (pass 2)

A bank row whose provider-rules directive is `kind: 'transfer'` (passed in through
`MatchOptions.directives`, keyed by row object identity) may claim a pending YNAB row in the
directive's target account (`transfer_account_id`), DECISIONS #64.

- Same direction (sign), and a **₪0 placeholder matches either sign**: `Math.sign(0)` equals
  neither ±1, and monthly card-payment placeholders are commonly entered at ₪0.
- Date within ±3 days, and **deliberately no amount check**: a user-made placeholder (typically a
  monthly scheduled transfer to a card payment) carries an estimated amount and an English
  `Transfer : <account>` payee, so the exact-amount and payee tiers never see it. Importing the
  match is what corrects the YNAB row to bank truth.
- Cleared placeholders are excluded (only the exact-amount tier may take those), and the ledger's
  `isSettledWithOther` guard applies as in every pending tier.

### Schedule-merge tier (pass 2)

YNAB auto-matches an import to a scheduled or manual row (DECISIONS #48). The visible row keeps
the schedule's date, gains `matched_transaction_id` and has no `import_id`; the hidden imported row
carries ours, and the list endpoint never returns it. So the import-id tier cannot see the merged
row and the ±1-day tiers miss it, and the row would come back as `new` on every sync while a
re-import only produced a `duplicate_import_id`.

- The tier matches such a row at the exact amount within ±`SCHEDULE_MATCH_DRIFT_DAYS` (10), only
  when there is exactly one candidate and exactly one pass-2 bank row that could claim it, and it
  is ledger-guarded.
- `mapYnabTransactions` carries `matched_transaction_id` (a conditional spread, like
  `transfer_account_id`).

## Pending rows and updates

`isPendingTransaction()`: an uncleared YNAB row with no import_id is pending. When a bank row
matches one, it goes to `pendingMatches` and is updated instead of created again.

### What an update writes

`toYnabUpdateTransactions()` turns pending matches into YNAB updates (DECISIONS #44).

- **Every non-split update carries the bank's `date` and `amount`** (`bankTruth`). The matcher has
  decided the YNAB row is this bank transaction, so a scheduled occurrence's estimated date or a
  fuzzy-matched amount is corrected on import (a scheduled row's 01/08 becomes the bank's 02/08).
- One rule, `writesBankTruth` (`ynab-payloads.ts`), is shared by both update builders and the review
  preview. Only an `uncleared` row is corrected: the import-id re-offer path also sends cleared and
  reconciled rows, and its legacy date-only tier exists to respect an amount the user edited in
  YNAB.
- Date and amount are omitted on an existing split (YNAB ignores both), on any `categoryLocked`
  row, plain or transfer (a scheduled-occurrence split can arrive without its lines, so
  `isSplitTransaction` alone would miss it and the row would be cleared at its old amount), and on
  a split conversion, whose lines are balanced against the existing YNAB amount
  (`expectedTotalMilliunits`).
- The row's `memo` is sent only when it differs from `ynab.memo` (`memoChange`; trimmed, empty means
  none); an explicit `null` clears a YNAB memo the user emptied.

### Marking an updated row cleared

A pending-row update marks the row `cleared`, but only when the row as it reads after the update
still satisfies the cleared tier's own `transactionsMatch` (exact amount, ±1 day):
`withClearedWhenBankTruth` in `ynab-payloads.ts` (DECISIONS #43).

- Every non-split, non-`categoryLocked` update writes both date and amount (`bankTruth`), so such a
  row always qualifies. A `categoryLocked` row or a split conversion relies on the row already
  carrying them: matched 2–3 days off or at a different amount, it stays uncleared.
- Only an `uncleared` row is ever touched: the import-id re-offer path also sends cleared rows, and
  writing `cleared` onto a reconciled one would un-reconcile the account.
- The bank has posted the row, which is why a create is imported `cleared` too (DECISIONS #62).
- Unmeasured on scheduled-occurrence ids (`{uuid}_{date}`); a rejection surfaces as a per-row import
  error, never silently.
- Such a row is caught by the cleared exact-amount tier even if its ledger entry is lost, so it
  cannot be imported twice. A split or locked row whose amount differs is left uncleared.
- This is in addition to the ledger, never instead of it (see
  [the ledger](#the-review-decisions-ledger)).

### The memo of a pending row

A pending row's memo starts from the YNAB memo (`createSyncSession`, DECISIONS #44): the user's
note on a scheduled or manual row usually beats the bank's text, and the import writes the row's
memo back.

- The bank-side memo (a rule's extracted memo, else `provider.memo`) is stored as `bankMemo` and
  offered in review as a one-click "use" beneath the field (`pendingMemoHint`,
  `src/sync/review-table-view.ts`). The YNAB memo is offered first whenever the field shows anything
  else, and the bank memo while it shows the YNAB one.
- The "use" button prevents mousedown so the field never blurs: a blur would commit the half-typed
  draft as a second PATCH racing the hint's.
- A row without `bankMemo` (from an older session file) is upgraded once on read
  (`healLegacyPendingMemos`, `session-writer.ts`, called from `readSession` beside
  `sanitizeSessionCategories`) to today's default: its old, bank-seeded memo becomes `bankMemo`
  (else `provider.memo`), and `memo` becomes the YNAB memo when there is one. Left alone, the old
  memo would overwrite the YNAB note on import, or wipe it as `memo: null` when empty; this way an
  edit in it is kept one click away rather than lost.
- The update builders never consult `provider.memo`; the route always states `memo: t.memo`.
- Review shows `was <date>` / `was <amount>` under a pending row's bank date and amount when the
  import will correct them (`pendingCorrection`).

## Transfers

- **Use `payee_id`**, set to the target account's `transfer_payee_id`, to create an inter-account
  transfer, never `payee_name: "Transfer : X"`, which makes a fake external payee. Each transfer
  creates two YNAB entries, one on each side, and takes no category ("Category not needed").
- Checking-account transfers include card payments, investment moves and inter-bank transfers.
- **Card-payment routing** lives only in the user's live `config/provider-rules.json` (see
  [Provider rules](setup-and-integrations.md#provider-rules)). A deployment's rules read the
  description and memo to pick the card, for example `ישראכרט בע"מ` with `מזהה …7109` →
  Isracard-7109, `ישראכרט-כ.ויזה` with `מזהה …7106` → Isracard-7106, a bare memo-less `ישראכרט` →
  Isracard-7105, and every id-less `כרטיסי אשראי (ל)` row → Cal-7104. A `ccSplitRule` can tell a same-date pair apart by size. A
  rule that targets a card closed in YNAB fails that provider's sync (DECISIONS #80).

### Transfers in review

- The payee picker (`payee-autocomplete.tsx`) shows a grouped "Transfer to/from account" section
  (from `GET /api/ynab/accounts`). Picking an account sets `transferPayeeId` on the row and clears
  its category, shown as a locked "Transfer · N/A" pill.
- Picking a payee applies its history category, looked up by `normalizePayeeName` (the key
  `payeeCategoryMap` is built with, the same one `findPayeeCategory` uses), so a YNAB payee that
  differs from its history in spacing, a company suffix or a Hebrew quote mark still gets it. The
  search and the "Use …" check stay plain case-insensitive text comparisons.
- A row is approvable with a category or a transfer. The import route imports such rows by
  `payee_id`: new ones through `toYnabTransferTransactions`, pending ones as an
  update through `toYnabTransferUpdates` (`ynab-payloads.ts`).
- Optional row fields: `transferPayeeId`, `transferAccountId`, `transferAccountName` (in the shared
  patch type `RowUpdate`).
- **Pending transfer updates carry the bank's `date` and `amount`** (`toYnabTransferUpdates`): a
  matched placeholder's estimated amount and date are corrected on import. Verified against the live
  API on a scheduled-occurrence id (`{uuid}_{date}`): the update landed and synced the mirror side,
  so both sides of the transfer read bank truth after import.

### The transfer label

- The `Transfer : <account>` display label has one producer, `transferPayeeLabel(accountName)` in
  `payee-names.ts`, beside its parser `isTransferPayeeName`. The rule path (`applyDirective`'s
  transfer branch) and the manual account pick (`payee-autocomplete.tsx`) both use it, so rule-marked
  and hand-marked transfer rows read byte for byte the same, and review shows the payee YNAB will
  show.
- The label is display-only (imports send `payee_id`, never `payee_name`). Never mint it with a raw
  template literal: the parser regex is deliberately looser than the printed format, so drift
  between hand-rolled producers would pass every parser test while breaking the byte identity.
- Why the label is never a payee, and the six points that enforce it: see
  [Payee names and learned aliases](#payee-names-and-learned-aliases) (DECISIONS #29).

## Employer-budget rows

Some card rows (on a card such as Cal-7104) are paid in part or in full from an employer's
benefit budget.

- Fully covered rows have `chargedAmount: 0` and a memo like "94 ₪ חויבו מתקציב Employer". A live
  skip rule skips them.
- Partly covered rows have a non-zero `chargedAmount` and a memo like
  "17.45 ₪ חויבו מתקציב Employer". They import at the charged amount, the personal part.

## Categories

**Every transaction has a category before import, and the user reviews and approves every
transaction and category.** Categorisation is deterministic:

- `buildPayeeCategoryMap` builds a payee→category map from YNAB transaction history, and an unknown
  payee's historical category can be looked up through YNAB's payee API.
- Payees with no history fall through to learned aliases and the config-driven category rules
  (see [Provider rules](setup-and-integrations.md#provider-rules)). Anything still uncategorised is
  categorised by the user in review.

### Category rules

- **Never use hidden or archived categories**: always check the `hidden` and `deleted` flags.
- **Always show full category names** in tables (for example
  "🧥🧣🎒 Apparel / Footwear / Luggage / Extras").
- When suggesting a category, prefer existing YNAB categories the user has used before.
- **Category conventions.** A deployment's merchant → category conventions live only in its
  gitignored `config/category-rules.json` (DECISIONS #92); `config/category-rules.example.json`
  shows the format. Read the live file when suggesting a category; never guess from memory.

### The income-only rule

**`Inflow: Ready to Assign` is income-only: never on a negative amount** (DECISIONS #60).

- YNAB's `Internal Master Category` group is not a normal budget group. Ready to Assign is
  assignable but only for income (on an outflow it silently corrupts Ready to Assign), while
  `Uncategorized` and `Deferred Income SubCategory` are placeholders YNAB never accepts.
- The single source of truth is the pure `src/sync/category-policy.ts`: `isInflowOnlyCategory`,
  `isUnassignableInternalCategory`, `categoryAllowedForAmount`, `selectableCategories`,
  `findCategoryFullNameById`, `disallowedCategoryName`, `pickDirectionalCategory`,
  `sanitizeSessionCategories`.
- It matches on the name (the id differs per budget), accepts both the bare name and the
  `Group / Name` fullName, and is group-qualified: only `Inflow: …` leaves under
  `Internal Master Category` count, so a user's own "To Be Budgeted" or "Uncategorized" under a real
  group is left alone.
- **Ordinary categories are not sign-restricted**: a refund belongs on the expense category it
  reverses.

It is enforced at every point a category can be assigned:

- the sync-time suggestion (`session-writer`) and provider-rule `categoryRules`;
- the category picker, which shows a disallowed category disabled with an "Income only" hint, so
  the reason is visible, and the payee picker's auto-category;
- the row PATCH route: a 400 with `problems: [{ kind: 'disallowed_category' }]`, so a disallowed
  category or split line never reaches the session file;
- the import route, which rejects the row with a per-row error rather than writing it (the session
  goes `partially_imported`, so fixing the category and importing again works). The check covers
  split lines too, but skips `categoryLocked` and transfer rows, whose lines never reach YNAB;
- split lines (`validateSplitLines` and `rowIsApprovable` with a snapshot).

Further rules:

- **`disallowedCategoryName` resolves the `categoryId` against the snapshot first**, and falls back
  to the row's `categoryName` only for an id the snapshot does not know. The id is what reaches
  YNAB; the name is a display label nothing cross-validates against it (the row PATCH route writes
  the two independently), so a row such as `{id: RTA, name: "🍎 Groceries"}` is judged by its id.
- **Self-heal.** `mapCategories` drops the unassignable internals from new snapshots, and
  `readSession` (the one read path in `web/src/lib/session-store.ts`; `updateTransaction` goes
  through it, so a single-row PATCH cannot write un-healed rows back) runs
  `sanitizeSessionCategories`. It clears a disallowed category or split line, which is now a
  safety net for older session files, because the routes refuse such writes.
- Clearing an **approved** row's category also **demotes it to `pending`**: otherwise the row still
  claims to be ready while `rowIsApprovable` disagrees, and the import route would drop it before
  its own guard ("created 0", no error, session closed as done).

### Payee→category history is sign-aware

- `buildPayeeCategoryMap` tallies each payee's winning category three ways: overall
  (`categoryId`, `categoryName`, `count`) plus optional `outflow` and `inflow` buckets, because a
  payee that moves money both ways (`bit`, `העברה`, `ישראכרט`) is categorised differently in each.
  Reading only the overall winner is what put Ready to Assign on expenses.
- A direction bucket never tallies a pairing the policy forbids. YNAB history can contain such
  rows, and counting them would let an impossible pairing win its bucket and cost the payee a
  suggestion it has a good answer for.
- `findPayeeCategory(payee, map, amount?)` returns the direction-appropriate pick plus a
  `direction` field, and `null` when the only candidate is income-only on an outflow. Without
  `amount` it gives the overall winner, and a mapping with no buckets falls back to it.

## Payee names and learned aliases

- Clean up provider names: drop location suffixes, and normalise Hebrew and English.
- Use the existing YNAB payee name when one matches (for example "פוקס באר שבע" → "פוקס").
- YNAB itself matches a payee name to an existing payee only exactly, and matches an import to a
  scheduled transaction by amount and date.

### A transfer label is never a payee

**A `Transfer : <Account>` string is a transfer label, never a payee** (DECISIONS #29).

- Transfers to tracking accounts (investment, provident and pension funds) carry a real category in
  YNAB, so without a guard a transfer row would be learned as an ordinary payee literally named,
  say, `Transfer : Investment - Stocks`. Sent as `payee_name`, that fabricates an external payee
  with no mirror transaction; stored as a learned alias target, it would be applied as the
  highest-priority rename on every account and every sync.
- The single predicate is `isTransferPayeeName` (`src/sync/payee-names.ts`, anchored and
  case-insensitive on `/^\s*transfer\s*:/i`). It is a string test on purpose: at the row and
  alias-store level no structural flag survives, only the display name (history rows carry
  `transfer_account_id`).
- It is enforced at six points:
  - `mapPayees` (ynab-map), which catches a fabricated external payee the `transfer_account_id`
    filter misses;
  - `buildPayeeCategoryMap` and `buildSplitShapeMap` (payee-history), which skip a
    transfer-shaped row;
  - all three `resolveFromAliasAndHistory` tiers (session-writer), each of which falls through
    rather than returning the label;
  - `isMeaningfulAlias` (payee-aliases), so an already-poisoned `payee-aliases.json` cannot serve
    such an alias;
  - the import route, which rejects a non-transfer row carrying the label (`!isTransferRow(t)`
    matters, since a real transfer carries exactly this label).
- A patch that leaves transfer mode without replacing the payee (for example picking a category
  right after marking a transfer) is healed by `healStaleTransferPayee` at both row-patch
  chokepoints: the server's `applyRowPatch` (`web/src/lib/row-patch.ts`, reached through
  `updateTransaction`; authoritative), and the client store, which heals once up front so the
  optimistic UI and the request body cannot diverge.

### Learned payee aliases

Renames a user makes in review, arbitrary or translated (`בי דראגסטורס → BE`,
`חנות ילדים לדוגמה → Sample Kids`), are stored and applied automatically on the next sync.

- The alias store is consulted first in `resolvePayeeAndCategory`, before exact history and
  substring matching. The stored value is a payee name only; the category still comes from that
  payee's YNAB history. A substring rename (the target contained in the description) carries
  forward through the existing fallback.
- **Source of truth:** `config/payee-aliases.json` (gitignored; written on import), validated by
  `config/payee-aliases.schema.json`. It is the only alias file read: the committed
  `config/payee-aliases.example.json` is a template no loader reads (DECISIONS #92). The engine
  suites use `src/sync/test-support/fixtures/payee-aliases.json`.
- **Code:** the store is `src/sync/payee-aliases.ts`: `buildAliasLookup`, `lookupAlias` and
  `upsertAlias`, the look-only `loadAliasStore` (the live file only) and `updateLiveAliasStore`,
  the only way to change the file. The capture wrapper is `web/src/lib/payee-aliases-store.ts`
  (`captureAliases`, the project root from `getProjectRoot` and the write lock). Aliases are applied
  in the sync pipeline (`resolvePayeeAndCategory` through `scripts/sync-cli.ts`, the only session
  creator) and captured by the import route (best-effort, non-fatal). The module has a `.js→.ts`
  alias in `web/next.config.ts`, like every shared `src/sync/*` module the web build bundles.
- **Never captured:** a payee set by a provider rule (`payeeSource: 'rule'`), and a payee an AI
  agent proposed through the review MCP server that no person changed (`agentOwnsPayee`,
  `src/sync/agent-proposal.ts`, DECISIONS #131). Approving the row does not make an agent's payee
  learnable; changing it in review does.
- `payeeNamesMatch()` is a normalised substring comparison (so "פוקס באר שבע" matches "פוקס"). Both
  sides must be at least `MIN_PAYEE_MATCH_LENGTH` (3) characters, else only an exact match counts,
  so `BE` never fuzzily claims a row. Gershayim and curly quotes normalise to `"`.

## The review-decisions ledger

`data/sync-decisions.json` (gitignored, like everything under `data/`; one per checkout; schema 3)
records what review decided, so the next sync does not ask again (DECISIONS #57).

### Reconciliations

- **The problem.** A YNAB pending row is still `uncleared` with no `import_id` after we update it
  (the API refuses to set `import_id` on an existing transaction), so `isPendingTransaction()` stays
  true and the same row would be offered as a pending update on every later sync.
- **The record.** A reconciliation is `{ynabAccountId, providerKey, ynabTransactionId, at}`: "we
  imported an update onto that YNAB row". The next sync classifies that pair as `matched`, not
  pending.
- **Do not replace it by marking the YNAB row `cleared`.** YNAB ignores date and amount changes on
  split transactions, so a split whose bank amount differs would drop out of the pending tiers
  without reaching the exact-amount cleared tier, and would be imported again as a duplicate. The
  import clears a row in addition to the ledger, under the condition in
  [Marking an updated row cleared](#marking-an-updated-row-cleared).

### Ignores: Skip means Ignore

The ✕ button (labelled "Ignore") means "I don't want this row, ever"; "not now" is leaving a row
untriaged, which the next sync offers again (DECISIONS #47).

- When a review is finished (Import or Finish review), every row the user skipped is recorded in
  the ledger's optional `ignored` list, one entry per row:
  `{ynabAccountId, providerKey, bankAmount, ynabTransactionId? (pending side only), description, at}`.
  This goes through `ignoresForSession` and `captureIgnores` (`web/src/lib/sync-decisions-store.ts`),
  after the durable write and best-effort, as reconciliations do.
- The list needed no schema bump: `loadDecisionStore` takes an exact version match, and a bump would
  drop every reconciliation.
- The next sync builds such a row as usual, and `createSyncSession({ ignores })` holds it in
  `session.ignoredRows` (`IgnoredRow = {side, row}`) instead of `newTransactions` or
  `pendingUpdates`, so no counter, tab, import path or dashboard count sees it.
  `run-account-sync`'s progress counts use the same `isIgnoredBankRow`.
- Review shows a collapsed **"Ignored (N)"** group (`ignored-rows-section.tsx`) with **Un-ignore**:
  `POST /api/sessions/[id]/ignored/[rowId]/restore` drops the ledger entry first (`releaseIgnore`),
  then applies the pure `withRowUnIgnored` (`review-merge.ts`), which the client store's
  `restoreIgnoredRow` also applies. In an open review it moves the row back as `pending`
  (`withIgnoredRowRestored`); in a finished one it only drops the row from `ignoredRows`, since
  nothing is imported from there, and the next sync offers it. The answer's `inReview` says which.
- The bank amount is part of the ignore key, so a re-stated row is offered again. A pending-side
  ignore never suppresses the same bank row offered as new.
- A row the import marked `skipped` because YNAB refused a duplicate import id carries
  `duplicateImportId: true` and is recorded as an ignore with `reason: 'duplicate_import_id'` (see
  [YNAB API gotchas](#ynab-api-gotchas)).
- Schema 1's dismissals inside `decisions` are dropped on read by `keepReconciliations`.

### Keys and the bank amount

`providerKey(tx)` is a bank row's identity across syncs: `{identifier}|{date}` when the provider
supplies an identifier, else `date|amount|normalizedDescription` (DECISIONS #40, #43).

- **The date is in it** for the same reason it is in the import id: a bare Hapoalim reference
  repeats across months.
- **The amount is not**: correcting a pending row's amount to bank truth is what a reconciliation
  does, so keying on the amount would fork the entry it just wrote.
- **So the key is not unique.** Hapoalim can put one reference on several same-day rows (two
  payments to one payee). On the key alone, the first row in fetch order would claim the reconciled
  YNAB row: the sibling would be silently `matched`, and the real owner would come back as `new` on
  every sync.
- **Entries therefore record `bankAmount`.**
  `decisionsForSession(session, providerKey, toMilliunits)` records the bank amount in milliunits,
  and `isSettled` / `isSettledWithOther` compare it, but only to break a tie: the matcher passes
  the amount only when a sibling shares the key in this fetch (`tieBreakOf`). A sibling is then "other" to every tier, while a lone row whose
  amount the provider re-stated after reconciliation (a foreign-currency charge settling) still
  settles.
- The field is optional, so it needed no schema bump. An entry without it (`isKeyOnlySettlement`) is
  accepted at priority 1.5 only when its key is unique among the fetched rows or the YNAB row reads
  this bank row's amount; otherwise both rows reach review.
- Priority 2 (cleared, exact amount) also checks `isSettledWithOther`, since reconciled rows are
  imported `cleared`.
- `providerKey` lives in `match-criteria.ts` (re-exported by `matcher.ts`), not in
  `sync-decisions.ts`, to avoid an import cycle.

### A pending charge that posts releases its row

A card company gives a still-pending charge no identifier, so its reconciliation is keyed by the
fallback `date|amount|description`. When the charge posts, it returns as a new row with an
identifier, and often another date and description: a new key, and the old owner never returns
(DECISIONS #104).

- `isSettledWithOther` takes the fetch's keys (`fetchedKeys`, the matcher's `keyCounts`).
- An owner with a fallback key (`isFallbackKey`) that is missing from them no longer reserves its
  YNAB row, and the tiers' own checks decide who gets it (usually the cleared tier, ±1 day).
  Otherwise the posted charge would come back as `new` on every sync, and importing it would only
  make YNAB merge it into the same row.
- An owner keyed by its identifier keeps its row even when missing, because it may only have aged
  out of the window. Never widen the release to every missing owner.

### How it is consulted and recorded

- **Consulted** at priority 1.5 inside
  `matchTransactions(providerTransactions, ynabTransactions, { provider, decisions })`: a
  reconciled pair counts as `matched`, and `isSettledWithOther` refuses to let a different bank row
  claim an already-reconciled YNAB row.
- **Recorded** by one derivation, `decisionsForSession(session, providerKey, toMilliunits)`,
  shared by the import
  route and the close route (importing finishes a session just as closing does). Only a row whose
  final `reviewStatus` is `imported` on the `pendingUpdates` side is recorded. Imported new rows
  need no entry (they carry an `import_id`, which YNAB keeps); skipped rows are ignores, recorded
  separately; `pending` and failed-approved rows record nothing, so undecided or retryable work is
  never buried.
- **Captures run after the session file is durably written.** The import route's `mutateSession`
  callback only computes the alias pairs and decision drafts and returns them;
  `captureAliases` / `captureDecisions` run once `mutateSession` resolves, so a failed save cannot
  leave the alias store or the ledger describing an import the file does not show. The close route
  records before its status flip, on purpose.
- A save failure after YNAB accepted the writes is a 500 whose body carries `ynabWritten: true`
  plus `created` / `updated` and a message saying not to import again, never the generic message,
  which would look retryable.

### Schema 3

`providerKey` is `{identifier}|{date}` since schema 3, because a bare Hapoalim reference names a
recurring counterparty, not a transaction (DECISIONS #40).

- Entries written under an older schema are **dropped on read, never migrated**: their key cannot
  be rebuilt (the date is not stored), and a stale key is worse than none. `isSettledWithOther`
  reads a present-but-different key as "another bank row owns this YNAB row", so every pending tier
  would refuse the match and the row would be created a second time. Dropping leaves the pair
  neither settled nor blocked: it is offered once more as a pending update.
- `loadDecisionStore` therefore takes an exact version match (`DECISION_SCHEMA_VERSION`), not
  `<=`.

### Offering a row again

- For an ignored row, use Un-ignore in review.
- Otherwise delete its entry from `data/sync-decisions.json` (pretty-printed for this). Delete it;
  never hand-edit its `bankAmount`: a wrong value disowns the rightful row whenever a same-key
  sibling is in the fetch.
- If the import marked the YNAB row `cleared`, un-clear it in YNAB too. A cleared row that reads
  bank truth otherwise comes back `matched` through the cleared tier: safe, never a duplicate.
- Entries older than a year (`DEFAULT_DECISION_MAX_AGE_MS`) are pruned on write.

### Code

- Pure `src/sync/sync-decisions.ts`: `buildDecisionLookup`, `isSettled`, `isSettledWithOther`,
  `keepReconciliations`, `upsertDecision`, `pruneDecisions`, `decisionsForSession`,
  `ignoresForSession`.
- File-backed `src/sync/sync-decisions-io.ts`: `loadDecisionStore`, `loadDecisionLookup` and
  `updateDecisionStore`, the only way to change the file.
- The split is deliberate: the match modules (`match-transactions.ts`, `match-tiers.ts`,
  `match-criteria.ts`) import the pure half and reach client bundles through `matcher.ts`, so it
  must stay free of `node:` builtins. Both modules have `.js→.ts` aliases in `web/next.config.ts`.
- The capture wrapper is `web/src/lib/sync-decisions-store.ts` (`captureDecisions`,
  `captureIgnores`, `releaseIgnore`; the project root's `data/` and the write lock).

### Durability

The ledger and `config/payee-aliases.json` are each one document, rewritten whole, gitignored, and
not rebuildable from YNAB: the ignores and the learned aliases exist nowhere else. Their file rules
live in `src/sync/store-file.ts`, which offers two doors and no plain "write" (DECISIONS #69).

- **Looking.** `lookAtStoreFile`, wrapped by `loadDecisionStore`, `loadDecisionLookup` and
  `loadAliasStore` (the worker). It never throws and never touches the file, logs anything but a
  missing file on `console.error`, and falls back to empty for that run. A file usable in part (a
  malformed entry, an unknown key) loads without that part, and the part is named in the log.
- **Changing.** `updateStoreFile(file, validate, empty, update, now, onKept?)`, wrapped by
  `updateDecisionStore(update, dataDir?, now?, onKept?)` and
  `updateLiveAliasStore(update, configDir?, now?, onKept?)`. The web stores (`captureDecisions`,
  `captureIgnores`, `releaseIgnore`, `captureAliases`) call these under their lock. `update` is a
  pure function from the loaded store to the new one. Returning the same store means "nothing to
  change": then nothing is written and the file is not touched.
- **What a write does first:**
  - A file that is there but unreadable (EACCES, EIO) makes the update throw before `update` runs;
    nothing is written or moved. It is not moved because a rename works on a file that cannot be
    read, so a transient error would shelve a good ledger.
  - A file that is not JSON, has the wrong shape or another schema is renamed, unchanged, to
    `backups/<name>.set-aside-<UTC time>.json` beside it.
  - A usable file with a part the store drops (a malformed entry, a field on an entry this build
    does not keep, an unknown key) is copied to `backups/<name>.before-drop-<UTC time>.json`.
  - Both are logged with the path, are owner-only, are never pruned, and never overwrite an earlier
    copy (a `-1`, `-2` suffix is added). If the move or copy fails, the update fails.
- **Snapshots.** Before the first write of an Israel calendar day the current file is copied to
  `backups/<name>.<YYYY-MM-DD>.json` (mode 0600, temp file and rename). Today's and the 13 newest
  others are kept (`DAILY_SNAPSHOTS_KEPT`). One a day, not one a write, because a multi-session
  import writes the ledger once per session and would push a count-based history out in seconds. A
  snapshot that fails is logged and does not stop the write.
- `<name>.<D>.json` is the file as it stood **before** day D's first write, except on a day the file
  was set aside: then the snapshot is taken by the write after the set-aside, from the new file, and
  the set-aside copy holds the old state. What was recorded on D and since is only in the live file.
- **Locks.** `sharedWriteLock('sync-decisions')` and `sharedWriteLock('payee-aliases')` in
  `web/src/lib/write-lock.ts`, kept on `globalThis`. The lock factory is not exported: a
  module-level lock is one lock per route under `next dev` (each route is its own module graph), so
  two routes could both read before either wrote.
- **Restore.** Stop the app first (it rewrites the whole file).
  - To go back to before day D, copy `data/backups/sync-decisions.<D>.json` over
    `data/sync-decisions.json`. Everything recorded on D and after is lost, and those rows are
    offered again.
  - To recover a set-aside file, repair the copy, add to it what the new live file has gained
    since, and put it in place of the live file (putting it back alone discards those entries). An
    older-schema ledger cannot be put back: it would be set aside again.
  - To recover a dropped part, take it from the `before-drop` copy, fix it, and add it to the live
    file.
- **What it costs when it triggers.** On import, a capture failure is logged and the import still
  reports success. Finish review answers with `captureFailed`. Un-ignore answers with an error. The
  import and close answers name what happened in `storeNotices` (a failed capture, or a set-aside or
  before-drop copy by its path from the project root; `updateStoreFile`'s `onKept` listener reports
  each copy), through `captureWithNotices`, and the review screens and the dashboard show it until
  dismissed (DECISIONS #134). The terminal and the log carry the full message.

## Finishing a review

- `SyncSession['status']` has a fourth value, **`closed`**: the review was finished with nothing
  imported (DECISIONS #58). Never compare a status with `'imported'`; use **`isSessionDone(status)`**
  (`src/sync/types.ts`), which every call site uses: dashboard pending counts, the sync plan,
  `/review` loading, the sessions list and the import route's 409 guard.
- `POST /api/sessions/[id]/close` flips the status and records every row the user skipped as an
  ignore. A row left untriaged records nothing and is offered again by the next sync.
- When a newer sync writes a session for an account, the server (`closeSupersededSessionsFor` in
  `web/src/lib/session-store.ts`) automatically closes older open sessions of that account
  (`status: 'closed'`, `finishedAt`, `superseded: true`) under `mutateSession`. Because a
  superseded session was never reviewed, `superseded: true` skips `captureIgnores` on close
  while still capturing any uncaptured reconciliation decisions from a `partially_imported`
  session (DECISIONS #1084).
- Its reconciliation capture is only a **retry**. The import route is the authoritative recorder,
  and its capture is best-effort, so a `partially_imported` session (not `isSessionDone`, so still
  closeable) whose import-time capture threw gets a second attempt here. A failure is non-fatal for
  the same reason: blocking "Finish review" over a record the import route almost certainly wrote
  would leave a review that cannot be finished. The route is idempotent.
- The session records whether its capture went through (`ledgerCaptured`, optional; the import route
  sets it too, in a second small write after its captures). A repeat close of a finished session
  runs the capture again only when that is not `true`: re-running a capture that went through would
  put back an ignore the person has released since from a newer session (DECISIONS #134). A file
  without the field is retried.
- **UI.** `ImportFooter` (several accounts) and `ReviewHeader` (one session) show **"Finish
  review"** in place of Import when nothing is approved, behind a confirm dialog that states the two
  outcomes separately: the N ignored (skipped) rows will not be offered again (they can be restored
  from the "Ignored" group), and the M untriaged rows will be.
- After a cross-account import, `/review` also closes the in-scope sessions that had no approved
  rows. A close that fails there still lets the screen go to the dashboard, which shows a notice
  naming the review that was not finished and why (DECISIONS #134).
- **Dashboard counts.** An account's pending count is its waiting session's live `waiting` count
  (every row not yet `imported`, counted by `countWaitingRows` in `listSyncSessions`), falling back to the session's sync-time
  `stats` only for a file without row arrays (DECISIONS #72). So skipping rows does not lower the
  count; closing or importing the session is what makes the account calm.

## Split transactions

A review row is exactly one of three mutually exclusive modes: a single category, an inter-account
transfer, or a **split**: a YNAB transaction whose own `category_id` is the unassignable "Split"
pseudo-category, categorised instead through `subtransactions[]` (DECISIONS #25). The create path,
the split editor, the display of an existing split and the re-offer of mis-categorised rows are
all in place.

### Model

- `SplitLine {lineId, amount (milliunits), categoryId, categoryName, memo}` (`src/sync/types.ts`).
- Rows carry `splitLines?: SplitLine[] | null`, the user's own decision, which drives approvability
  and the import payload, and `splitSuggestion?: SplitSuggestion`, a learned pre-fill template that
  is never importable on its own. Pending rows also carry `categoryLocked?: boolean`.
- `YnabTransaction` carries `subtransactions?` and `transfer_account_id?`. `mapYnabTransactions`
  (`src/sync/ynab-map.ts`) keeps them and emits the key only when non-empty or non-null, so ordinary
  rows carry no `"subtransactions": []`.

### Pure core: `src/sync/splits.ts`

- Detection: `isSplitTransaction`, `isUnassignableCategory`, `isLockedSplit`.
- Exact-integer remainder and validation math: `validateSplitLines`, with no epsilon, since YNAB
  amounts are already integers.
- Editor helpers: `nextLineId`, `newSplitLine`, `applyRemainderTo`.
- Conversion to YNAB's write shape: `toSaveSubtransactions`.
- The three mode-exclusivity constants `CLEAR_SPLIT`, `CLEAR_TRANSFER`, `CLEAR_CATEGORY`, and the
  `PENDING_SPLIT_CONVERSION_SUPPORTED` gate (see [YNAB API gotchas](#ynab-api-gotchas)).
- It has a `.js→.ts` alias in `web/next.config.ts`, which is required here because the matcher's
  modules import it and reach client-bundled components through `matcher.ts`.

### Learning and suggestions

- `buildSplitShapeMap` (`payee-history.ts`) mines a payee's usual split shape from the same YNAB
  history array `buildPayeeCategoryMap` uses, with no extra API calls. The learned shapes are those
  a payee's history repeats, such as a phone bill that is always three lines.
- `SplitShape.count` is the number of occurrences of the chosen shape (an order-insensitive
  multiset of categories), so `'high'` confidence means that exact shape at least 3 times.
- `resolvePayeeAndCategory` (`src/sync/session-writer.ts`) never hands out a `categoryId` absent
  from the session's assignable snapshot. The trigger is "the resolved category is unassignable",
  not "this payee has split history": it clears the category and offers a `splitSuggestion` instead
  (from `findSplitShape`, if one is known).
- **Suggestions are never rescaled.** The template's own amounts are pre-filled as they are, and the
  difference is shown as a remainder the user clears in one click (`applyRemainderTo`). Rescaling
  would invent amounts for the fixed parts of a bill whose total moved, and an auto-balanced
  pre-fill would be approvable without ever being looked at.

### The split's target amount

`expectedTotalMilliunits(row)` (`row-approval.ts`) is the single source of truth for a split's
target, shared by `rowIsApprovable` and the import builders.

- For a **pending** row it is the **existing YNAB amount**, not the bank amount. A split
  conversion's update body carries no `amount` (every other pending update does, see
  `toYnabUpdateTransactions`), and YNAB rejects subtransactions that do not sum to the parent's
  current amount. A pending row can differ, say bank −187.36 against YNAB −191.33.
- For a **new** row it is `toMilliunits(provider.amount)`: there is no YNAB amount to defer to.

### The editor

- An inline expanding sub-row (`web/src/components/review/split-editor-row.tsx`, store-free) opens
  from the pill in the shared `web/src/components/review/category-cell.tsx`, the single mode switch
  both row components (`transaction-row.tsx`, `pending-update-row.tsx`) render.
- `+ Add line` pre-fills the outstanding remainder; the "Remaining" readout is itself a button that
  assigns it.
- An existing YNAB split renders read-only (`web/src/components/review/existing-split-panel.tsx`)
  with an informational amount-mismatch banner and **no category picker at all**, because YNAB
  silently ignores a category change on an existing split.

### Approval

- **`rowIsApprovable` precedence** (`row-approval.ts`): transfer → `categoryLocked` → complete split
  (`isCompleteSplit` against `expectedTotalMilliunits`) → plain `categoryId`.
- **`categoryLocked` keeps an existing split approvable.** Such a row has no assignable category,
  so without the flag it could never be approved, and its review could never be finished;
  `categoryLocked` lets it be approved for its payee or memo update with no category at all.
- `rowIsApprovable(row, { categories })` and `isCompleteSplit(lines, total, { categories })` also
  enforce the income-only policy: per split line (the line's sign or the parent's sign gives a
  `disallowed_category` problem) and for a plain `categoryId` (`disallowedCategoryName` against the
  row's sign). So bulk "Approve All", the Approve button, the readiness counts and the import gate
  agree by construction. Without a snapshot, or with an empty one, the check is skipped.
- **Every web call site passes the owning session's `categories`**: the row PATCH, bulk and import
  routes, the Zustand store's bulk predicates, both review pages, both row components (the pending
  Approve button is disabled on an un-approvable row, as the page handlers already require; both row
  tests pin the income-only half with `policyCategories`), and the footer, dialog and header counts
  through `splitApprovedByReadiness` (`web/src/lib/import-readiness.ts`). A pure rule that no caller
  passes the snapshot to enforces nothing.
- `split-line-row.tsx` hands the picker `−1` when either the line's sign or the parent's sign is
  negative, mirroring `disallowedSplitLineName`.
- **A patch that makes an approved row un-approvable demotes it to `pending`**
  (`withApprovalDemotion`, `src/sync/row-approval.ts`): for example "Remove split" on an approved
  row, clearing its category, or dropping its transfer target. It is composed with
  `healStaleTransferPayee` in the one shared `composeRowUpdate`, applied authoritatively by
  `updateTransaction` (`web/src/lib/session-store.ts`, through `applyRowPatch` in
  `web/src/lib/row-patch.ts`) and mirrored up front in the client store.
- The footer, the import dialog and the single-session header count only
  `approved && rowIsApprovable(row, { categories })` rows and show a "Not ready" count. The import
  route reports an approved-but-not-ready row as a per-row error ("Approved but not ready to
  import…") instead of silently dropping it and calling the session `imported`.

### Detecting a split

- **Never hardcode the Split pseudo-category UUID**: it is budget-specific and absent from
  `GET /categories`. Detect structurally: `isSplitTransaction` (subtransactions present) for an
  existing split, or `isUnassignableCategory` / `isLockedSplit` (absent from the session's
  assignable snapshot) for the pseudo-category id itself.
- Both helpers **do nothing on an empty snapshot**: an empty `categories` array means we cannot
  tell what is assignable, and treating everything as unassignable would blank every category on
  every row.
- `stripUnassignableCategories(updates, assignableCategoryIds(session.categories))`
  (`ynab-payloads.ts`) runs on the import route's pending-update path only
  (`web/src/lib/import/update-rows.ts`). Its job is older session files whose rows can still carry
  the "Split" id as a plain `categoryId`. A split row made today never reaches it with such a
  `categoryId` (`toYnabUpdateTransactions` emits `category_id: null` and `subtransactions`). The
  create path deliberately does not use it: such a row lands uncategorised and can be split in
  YNAB.

### The re-offer rule

A bank row whose import_id matches a YNAB row with `category_id === null` is routed to
`pendingMatches`, not `matched`, so a row YNAB silently left Uncategorized (for example a create
whose category was the unassignable Split id) can be triaged.

- Not when the pair is already settled in the ledger (`isSettled`), and not when the YNAB row is a
  transfer (`transfer_account_id` set): transfers legitimately have no category and must not be
  offered forever.
- The check is **strict `=== null`**. A `== null` check also catches `undefined` and would reroute
  rows whose fixtures simply omit the field. A split's parent carries a real but unassignable
  pseudo-category id (handled by `categoryLocked` / `isLockedSplit`), never a bare `null`, so the
  rule leaves a split alone without knowing that splits exist.

## The balance check

A check (DECISIONS #155) compares a provider's fresh balance and a window of its rows with one
account in YNAB. It runs as a worker job of `kind: 'check'` (`src/sync/run-account-check.ts`) and
writes `data/reconcile/checks/<ynabAccountId>.json`; it never creates a session and never writes
YNAB. A sync leaves the bank's half of a check in the same file (DECISIONS #178, below).

- **Balance.** `providerBalance` (`src/sync/provider-balance.ts`) gives milliunits through
  `toMilliunits`, with a basis per provider: `bankBalance` (Hapoalim, OneZero), `bill`
  (Isracard, Amex, Visa Cal: reconciled by the card's bill, decision 0163) and `creditUsed`
  (Max). A provider with none is `noBalance`. A bill-basis card's check keeps every row the bank
  returns (`keepAllRows`, which also turns off the scraper client's drop of rows dated after
  today), starts on the first of the previous month (`billCheckStart`) and carries each row's
  `billingDate`, the bills and (Isracard, Amex) the off-cycle debits (`provider-bills.ts`). The
  shared sign-in cache keys on the option.
- **Saved by a sync** (DECISIONS #178, `sync-check-capture.ts`). Beside each session it writes, a
  sync saves an uncompared check (`syncedCheck`, `savedBy: 'sync'`): the balance or the bills, the
  rows and their directives in `source`, and empty lists and bill fields. A bank's or Max's rows
  are those of all its windows. For a bill-basis card the sync asks for every row in its last
  window only (the one that ends today), with the dates it would ask for anyway, gives the bills to
  the check alone, and hands its own rows on cut to the window, without `billingDate`; the check
  starts where that window does. The check names the sync's session (`sessionId`, optional, never
  sent to a page): when the account's newest session is another one and newer than the check, the
  view sends `laterSync`. An account that failed, was cancelled or had nothing in range
  keeps its earlier check. So does one whose sign-in listed no account at all, and a bank or Max
  account whose sign-in gave no balance (a card listed with no bill is saved). A check that cannot
  be made or written is logged (`worker.check_not_saved`) and changes nothing in the sync.
- **Bill check** (decision 0163). The stored check is schema 2: for a `bill` basis it holds the
  chosen `bill` (`billingDate`, `amountMilli`, `upToMilli`), every `billCandidates` entry,
  `reconcileIds` (the `cleared` rows up to the bill, with their amounts), `laterBillReconciledIds`,
  `laterBillCleared` and `paymentsNotCleared` from `evaluateBills`, which gets only the checked
  card's fetched rows, its bills and off-cycle debits, today's Israel date and the window start;
  `providerBalanceMilli` is `-bill.amountMilli`. No bill is `bill: null` and `noBalance`. The
  account's YNAB rows are read from `YNAB_FULL_HISTORY_SINCE` for a bill check, from its own
  start for a bank or Max one. `readReconcileCheck` reads a version 1 file of `bankBalance` or
  `creditUsed` with empty bill fields and refuses any other (`cardList`, `nextCharge`, `bill`):
  it is no check, never upgraded. A `ReconcileRecord` may carry `billingDate`.
- **State.** `reconcileState` is given the check as compared again (below), or as stored when it
  was not. It compares that check's balance with YNAB's `cleared_balance` read now
  (a `bill` check instead compares its `bill.upToMilli` plus its `pendingPaymentsMilli`
  with `bill.amountMilli`, never the live balance, and a record counts as `reconciled` only with
  a `billingDate`):
  `matches` only when equal to the milliunit, `mismatch` with the difference, `stale` after
  `CHECK_FRESH_MS` (24 hours, DECISIONS #168), `notChecked` with no file, `waitingReview` while the
  account's last sync has rows a person has not imported or ignored, and `reconciled` while the app's
  reconcile record (`data/reconcile/reconciled/<ynabAccountId>.json`) is not older than the check
  and, for a bank or Max account, still equals the live balance (DECISIONS #157). A card whose
  check was compared again (`comparedAgain`) is `reconciled` only while that check also agrees
  with the recorded bill (`agreesWithBill`: the same `billingDate`, `upToMilli` plus
  `amountMilli` equal to 0, no `paymentsToClear`); otherwise the check's own state is returned, so
  the next bill or a deleted row shows. One not compared again (stale, YNAB not read, stored
  without its bills) stays `reconciled` by its record (DECISIONS #177). A check a sync
  saved is newer than the record after every sync, so it keeps `reconciled` while nothing moved: a
  bank or Max account while the check's balance, the record's and YNAB's are all equal (a stale
  check too), a card while the check, compared again, passes `agreesWithBill` and has no
  `reconcileIds`. The order is `reconciled`, `notChecked`, `stale`, `waitingReview`, then what the
  check says (DECISIONS #178).
- **Rows.** `buildReconcileCheck` uses the exact tiers only (`MatchOptions.exactOnly`). A YNAB
  row within `RECONCILE_EDGE_MARGIN_DAYS` (3) of the window start is never "not at source".
  Transfers are counted, not listed; an ignored row or one a rule skips is labelled.
- **Compared again** (DECISIONS #161, #177). The check keeps the rows it compared and their
  directives (`source`), and a bill check also the card's bills and off-cycle debits
  (`source.bills`, `source.offCycleDebits`; optional, still schema 2). `rematchCheck` matches the
  rows again against YNAB's rows read now, under the ledger as it is now; the window and the
  check time stay the check's own. A bill check with its bills also gets its bill fields and
  balance again, from the account's whole history, picking the bills as of the check's own Israel
  day. A bank or Max check ignores rows older than the lookback before its window. For a fresh
  check, `GET /api/reconcile` does this for a card with its bills always (a card payment created
  by a bank import arrives uncleared, and moves neither the lists nor the cleared balance), for a
  check a sync saved always, and for a check job's of a bank or Max account only when it lists rows
  or the cleared balance has moved, so a row imported after the check drops off. A stale card check,
  or one stored without its bills, is shown as stored. While the account's rows wait for review
  nothing is compared and no row is read. When YNAB cannot be read, a check job's check is shown as
  stored; a sync's has nothing to show, so the account is `notChecked` with `notCompared`, unless
  it is `reconciled` without its rows. Either way the view sends `readFailed` (DECISIONS #178).
- **Window of a check job.** From the last reconcile (the latest of `last_reconciled_at` and the newest
  `reconciled` row, minus 7 days; at most today minus 30 days, at least the job's lookback
  start), clamped to one fetch window per login (`clampToOneWindow`: no earlier than
  `syncLookbackStart(maxMonths)` for the provider's cap, which wins over the today minus 30
  ceiling), so a login signs in once. A login's accounts share the earliest start. A sync's check
  has the sync's own dates; a card's that starts after `billCheckStart` is sent with `shortWindow`,
  because it may miss a row or a payment of the bill before and show a difference that is not there.
- **Refused.** A check job refuses an account with a waiting review session that still has pending
  rows, as `config`, before any credential, token or spawn. Isracard and Amex are checked like any provider.
- **Reconcile commit** (DECISIONS #157, #164, `web/src/lib/reconcile-commit.ts`). One lock per
  account (`reconcile:<ynabAccountId>`); the refusals in a fixed order (`jobRunning`,
  `waitingSession`, `sessionUnreadable`, `noCheck`, `checkChanged`, `stale`, `noBalance`,
  `expectedMismatch`, then
  `balanceMismatch` or `sumMismatch` for a bank or Max account; a bill check's order is below),
  each a 409 before any write, `sumMismatch` with its own
  text. `sessionUnreadable`: a file in `data/sessions` that cannot be read as a session is left
  out of every list, so it may hold this account's waiting review; the commit names it and refuses
  (`accountHasWaitingRows`), while the lists and the balance check, which writes nothing, go on
  without it. The gate for a bank or Max account is the check's balance, the request's balance, YNAB's
  `cleared_balance` and the sum of the non-deleted `cleared` and `reconciled` rows, all equal
  (`planReconcile`). Every account read here passes `YNAB_FULL_HISTORY_SINCE`: with no
  `since_date` YNAB lists only about the last year while `cleared_balance` counts every row, so
  the sum fell short by the older rows and refused. The write is `PATCH /transactions` of
  `{ id, cleared }` only, `RECONCILE_PATCH_CHUNK` (200) rows at a time; every sent id must be in
  the answer with the target value, or the account is read back (an unknown outcome, DECISIONS
  #128): all rows done is a success, else a 502 with `{ reconciled, remaining }` and no record.
  The first unverified chunk (an id missing or different, or a thrown error) stops the run: no
  later chunk is sent, and a 4xx (`isYnabRefusal`) gets the refusal text. Freshness is
  `isCheckFresh` in `src/sync/reconcile-check.ts` (24 hours plus the clock-skew bound), used by
  the status view and both routes; `readReconcileRecord` rejects a file naming another account.
- **Bill commit** (DECISIONS #164, #177). A bill check runs the same refusals up to `stale`,
  reads the whole history once and compares the check again with that read (`rematchCheck`).
  Everything after that uses the result. It refuses `noBalance`, then `expectedMismatch` (the
  bill's date is not `expectedBillingDate`, because two bills in a row can be equal, then the
  balance is not the request's; each has its own text), then `billRowsChanged` when there are more rows to lock (the bill's rows
  and the payments to clear) than `expectedRows`. Fewer are accepted, so a second click, or a
  retry after a partial run, answers 200. A request without a bill date is refused, and so is one
  without a count when there are rows to lock. Then the bill gate (`planBillReconcile`), with no
  balance gate and no `cleared_balance`. A card payment created from the bank stays `uncleared`
  on the card's side, so a bill matches when the rows up to it plus those payments
  (`pendingPaymentsMilli`, listed as `paymentsToClear`) equal it; the payments are listed on the
  page even when the bill does not match. The gate refuses `billRowsChanged` (a stored row
  missing, deleted, of another amount or, for a bill row, live `uncleared`; possible only for a
  check stored without its bills, whose stored ids it judges), then `paymentNotCleared` (a
  payment still `uncleared`), then `sumMismatch` (the `reconciled` rows less those a later bill
  reconciled, plus the bill's rows and the payments, must equal the bill). A row already
  `reconciled` is left out of the PATCH and counts through the reconciled sum. The PATCH is the
  verified chunked one above, the bill's rows then the payments, and the record carries
  `billingDate`.
- **Cleared route** (`planClearedChange`). It refuses a running job but not a waiting session.
  It compares the stored check again with its own read, for every basis (DECISIONS #177), and
  accepts at most `MAX_CLEARED_IDS` (200) ids that the check lists then, or that are one of its
  payments to clear, and that are still in the expected state; a `reconciled`, deleted or
  unlisted row refuses all.
- **Timings.** A check's report goes under `<timingsDir>/checks`; `loadLoginOutcomes` reads both
  folders.

## Category propagation

Reviewing several months at once, a merchant YNAB has no history for appears many times, and every
occurrence lands with `categoryId: null`. Propagation lets the user categorise such a merchant once.

- **Behaviour.** Picking a category on a row (once the pick is saved), or approving a row that
  has one, fills that category into the other still-pending rows for the same expense that are
  uncategorised or still hold an untouched fill, in every session the review has loaded. The filled rows stay `pending` with a `session_learned` suggestion (a neutral "Same
  payee" chip, `confidence: 'medium'`): it suggests, it does not decide. The filled rows pulse, and
  a toast offers Undo.
- **Why `medium`, not `high`.** A row needs review unless its suggestion is trusted
  (`isTrustedSuggestion`: a category, `high` confidence and no agent-owned field), so `medium` keeps
  propagated rows in the triage queue to be looked at. A fuzzy name or description match is a weaker
  claim than YNAB-backed history. "Approve All" (`approve-categorized`) approves every pending
  `rowIsApprovable` row, propagated ones included; only `approve-auto-categorized` excludes them (it
  wants `high` and `payee_history`).
- **Written under a live re-check.** The fill awaits one PATCH per row while the user keeps working,
  so `propagateCategoryToSiblings` re-runs `isFillTarget` (the predicate that built the targets)
  against live store state just before each write, through the store's `writeCategoryWithUndo`
  loop that the bulk "Set category" shares. Otherwise a row the user categorised meanwhile would be
  overwritten, and if they had approved it, the category they did not choose would be imported. A
  write the server refused is left out of the toast's count and of Undo.
- **Matching.** The same normalised payee name **or** the same normalised bank description
  (`normalizePayeeName` on both). The payee arm catches rows the user already renamed and the
  description arm the ones not yet renamed, so renaming the row you approve does not strand the
  rest. Blank never matches blank.
- **Category-policy guard.** Matching is sign-blind (a refund and the purchase it reverses share a
  payee), so `isSiblingRow` requires
  `categoryAllowedForAmount(source.categoryName, row.provider.amount)`: an income-only category
  chosen on a refund must not spread to that merchant's expenses. `buildPropagationSource`
  refuses an unassignable internal category outright. Only income-only categories are sign-restricted; an ordinary category propagates both ways. See
  [category-policy.ts](../../src/sync/category-policy.ts).
- **Rule guard.** The description arm is skipped when either side has `payeeSource: 'rule'`: a
  provider rule rewrites a generic description (every Hapoalim `לטובת:` transfer shares one) into a
  specific payee, so matching those by description would fuse unrelated transactions. The same
  reasoning is behind the `payeeSource !== 'rule'` filter on alias capture.
- **Never overwrites a person's choice.** A row that holds an untouched fill
  (`holdsPropagatedFill`: its category equals its `session_learned` suggestion) follows a later
  spread of another category, so a corrected pick moves the earlier fills with it. Any other row
  that already has a category is left alone: picking a category changes the category but not the
  suggestion, so a row the person picked on no longer counts as a fill. A fill that already holds
  the source's category is not written again (approving after a pick spreads nothing more).
  Transfers, skipped, approved and imported rows and the source row itself are never filled.
  Un-approving does not un-fill; Undo does.
- **Nothing is persisted.** The scope is the current review. Once the rows are imported the category
  is in YNAB, and `buildPayeeCategoryMap` and the learned-alias store pick it up on the next sync. A
  `category-aliases.json` would only duplicate that, and its ids could go stale, unlike a
  payee name.
- **Cross-session safety.** Sessions in one review share a budget, so a category id is normally
  valid everywhere, but `buildPropagationTargets` re-resolves it per session anyway: an id present in
  `assignableCategoryIds` is kept, else an exact `fullName` match is used, else that session gets
  nothing rather than an id it does not know.
- **Code.** Pure `src/sync/category-propagation.ts` (`buildPropagationSource`, `isSiblingRow`,
  `isFillTarget`, `buildPropagationTargets`, `propagationUpdate`; it has the `.js→.ts` alias in `web/next.config.ts`
  because the store imports it) → the store action `propagateCategoryToSiblings` →
  `web/src/hooks/use-category-propagation.ts` (toast, pulse, Undo) → called from
  `handleToggleApprove` and from each row's `onCategoryPicked` on both `/session/[id]` and
  `/review`.
- **Bulk "Set category".** The selection bar sets one category on the selected rows that can take
  it (`bulkCategoryFor` in the same module: pending, not a transfer, split or `categoryLocked`
  update, not `createOutcomeUnknown`, the category allowed for the amount and known to the row's
  session, its name resolved from the id first). Each row is written through its own row PATCH
  (`bulkSetCategorySelected` / `bulkSetCategorySelectedReview`), the rows stay pending and
  selected, and nothing propagates from it (DECISIONS #152).
- **Plumbing.** `RowUpdate` carries `categorySuggestion`, so a category written by the UI can say
  where it came from. It is validated on the way to disk by `sanitizeCategorySuggestion`
  (`web/src/lib/row-patch.ts`) against `CATEGORY_SUGGESTION_SOURCES` and
  `CATEGORY_CONFIDENCE_LEVELS` (`src/sync/types.ts`). `fetchSession` clears `activeSessions`, so
  which sessions are on screen is decidable.

## How a sync worker ends

The server counts a job busy until its worker process has closed (DECISIONS #76), so the worker
ends itself explicitly (DECISIONS #132).

- When the run is done (sessions written, `all-done` emitted, timing report saved),
  `scripts/sync-cli.ts` calls `guards.finished()` and then `exitWhenFlushed(0, …)`
  (`src/sync/worker-lifecycle.ts`). That writes an empty chunk to stdout and to stderr and calls
  `process.exit` once both callbacks have fired; a stream writes in order, so every earlier line
  has reached the OS by then. A startup crash (`main().catch`) ends the same way, with exit 1 and the
  `DIE_FLUSH_MS` bound.
- **Never let the worker end by its event loop draining.** The scraper library's `waitUntil`
  (`lib/helpers/waiting.js`) races each wait against a timeout it never clears, so a wait that
  succeeded still holds the process until its timeout: 120 s after a Hapoalim sign-in (patch
  hunk 3), 20 s for Max, 10 s per Visa Cal wait. A wait that timed out keeps polling until its test
  passes or throws. Measured with the library's own function, a 20 s leftover kept a real worker
  alive 16.3 s after `all-done`; with the explicit exit it closes in milliseconds.
- **Never `process.exit` with output still queued.** A pipe write is asynchronous on macOS
  and Linux: after 2 MB of stdout behind an unread pipe, a bare exit delivered 0 of 20,000 lines.
- The pauses do not hold it open. A card that shares its login's sign-in arms no pause and emits no
  `waiting` (DECISIONS #99, #103), and every pause the worker arms is awaited by its lane before the
  lane ends, so no pause outlives the job.
- `src/ci/worker-exit.test.ts` runs both on real processes and timers: a demo-mode worker whose last
  card shares a login, with the library's leftover timer preloaded, must close within 2 s of
  `all-done`, and a child writing 2 MB to each stream must deliver every line.

## Dates and fetch windows

- **Scrapers stamp the host's local midnight.** Every scraper stamps `date` as
  `moment(<bank date>).toISOString()`, the scraping host's local midnight, so on an Israel-time
  machine a row the bank dates May 10 arrives as 21:00 UTC on May 9 in summer. `parseProviderDate()`
  turns that instant into the Israel calendar date through `israelYmd` (DST-aware). A fixed +2 h
  offset would date every summer row one day early, and the ±1-day tier would hide it.
- **`israelYmd(instantMs)`, `israelDayStartMs(ymd)` and `israelDayEndMs(ymd)`** (`calendar.ts`) are
  the only way to turn an instant into a calendar date or a date into window bounds:
  `Intl.DateTimeFormat` in `Asia/Jerusalem`, a two-pass offset for the DST-switch days, and day end
  = the next day's start − 1 ms. Never hand-code an Israel offset.
- `toDate` (the scrape-window bounds), the MCP server's `parseDate` / `parseEndDate`, the fallback
  CLI's start bound `fallbackFetchStart`, `splitDateRange`'s "today" clamp and `syncLookbackStart`
  all sit on these. The clamp and `syncLookbackStart` both read `israelYmd(now)`, then do pure
  `YYYY-MM-DD` arithmetic.
- **Fetch windows end on Israel's today** (DECISIONS #124). The today-clamp and the lookback start
  (`sync-windows.ts`) read one clock, Israel's date of `now`. With any other pairing, a sync between
  Israel midnight and the UTC date change (00:00–02:00 IST, 00:00–03:00 IDT) either ends on
  yesterday, so the rows posted since midnight wait for the next sync, or gets a one-day sliver
  window, one more bank login. A sync at 01:00 in Israel fetches through the Israel day that began at
  midnight.
- The sweep in `sync-windows.test.ts` checks every day of 2026–2028 at a rotating hour and at 21:30,
  22:30 and 23:30 UTC, against an Israel-date oracle of its own, for exactly ceil(months / cap)
  windows ending on Israel's today. `web/src/lib/sync-jobs.test.ts` runs the derived start under
  `TZ=Asia/Jerusalem` at pinned clocks, three of them in that band. Run both under `TZ=UTC` and
  another zone too: neither function may read the host's time zone.

## Key functions

| Function | What it does |
|---|---|
| `normalizeProviderTransaction()` | Converts a provider's row to the standard shape |
| `matchTransactions(providerTransactions, ynabTransactions, { provider, decisions?, directives? })` | Sorts the fetched rows into new, matched and pending matches against the YNAB rows; `provider` is required, `decisions` consults the ledger, `directives` carries provider-rule transfers |
| `providerKey()` | A bank row's identity across syncs (the ledger key); see [Keys and the bank amount](#keys-and-the-bank-amount) |
| `isPendingTransaction()` | True for an uncleared YNAB row with no import_id |
| `payeeNamesMatch()` | Normalised substring payee comparison (at least 3 characters per side, or exact) |
| `isSessionDone()` | True for `imported` or `closed`; use it instead of comparing with `'imported'` |
| `withApprovalDemotion(row, updates, { categories }?)` | The patch plus `reviewStatus: 'pending'` when the merged row would be approved but un-approvable |
| `composeRowUpdate(row, updates, { categories }?)` | The one row-patch composition, `healStaleTransferPayee` then `withApprovalDemotion`, used by both chokepoints (the server's `updateTransaction`, mirrored up front in the client store) so they never disagree on what a patch means |
| `REVIEW_STATUSES` / `ReviewStatus` (`types.ts`) | The row review-status whitelist, a single source like `SYNC_SESSION_STATUSES` (checked at runtime in `sanitizeRowUpdate`) |
| `toYnabTransactions()` | Converts categorised rows to YNAB's create format (requires `categoryId`) |
| `toYnabUpdateTransactions()` | Converts pending matches to YNAB's update format |
| `parseProviderDate()` | ISO instant → Israel calendar date through `israelYmd` |
| `israelYmd()`, `israelDayStartMs()`, `israelDayEndMs()` | The only instant ↔ Israel date conversions (`calendar.ts`) |
| `buildPayeeCategoryMap()` | Payee → category map from YNAB history (overall and per direction) |
| `findPayeeCategory()` | A payee's category; pass the row's `amount` for the direction-appropriate one |
| `categoryAllowedForAmount()` | May this category be used for a row of this sign? (the income-only rule) |
| `normalizePayeeName()` | Normalises payee names for matching |
| `buildPropagationTargets()` | The rows to fill from a just-approved row's category |
| `toMilliunits()` | Converts currency units to milliunits, rounding half away from zero (symmetric across sign; `+0`, never `-0`) |

## YNAB API gotchas

- **Amounts are in milliunits**: 1000 is one currency unit, and a negative amount is an outflow.
- **Payee auto-matching**: YNAB matches payee names to existing payees, exactly only.
- **Scheduled transaction matching**: YNAB matches an import to an existing scheduled transaction
  by amount and date (the schedule-merge tier handles the result).
- **Pending transactions**: `matchTransactions()` finds pending YNAB rows and routes them to
  `pendingMatches`, to be updated in place instead of created twice.
- **An existing `import_id` cannot be changed**; the date and amount tiers handle later runs.
- **A transaction read with no `since_date` lists only the last year.** YNAB's API documents
  `since_date` as defaulting to one year ago (its changelog, v1.85), while an account's
  `cleared_balance` counts every row. A read that must see every row passes an explicit early
  date: the reconcile routes pass `YNAB_FULL_HISTORY_SINCE`.
- **The API cannot reconcile an account.** It has no reconcile operation, and an account's
  `last_reconciled_at` is read-only. Setting a row's `cleared` to `reconciled` locks that row,
  but YNAB's "Reconciled N days ago" stays where it was; only a reconcile in YNAB itself moves it
  (measured on a real account, and the API spec has nothing that sets it).

### An import_id outlives its transaction

YNAB remembers import_ids even for deleted transactions, and a create that reuses one is silently
dropped.

- The import route maps YNAB's `duplicate_import_ids` back to rows (`importIdToRowIds` in
  `web/src/lib/import/create-rows.ts`: one id → every row sharing it, since installment rows can
  share an identifier) and marks them **`skipped`, never `imported`**.
  `ImportRouteResponse.duplicateRowIds` names them and the dialog counts them as "duplicates
  skipped". A duplicate is not an error, so the
  session can still finish `imported`.
- **Such a row does not come back silently** (DECISIONS #128). `ignoresForSession` records a
  `duplicateImportId` row as an ignore with `reason: 'duplicate_import_id'` (`IgnoreEntry.reason`:
  optional, no schema bump, not part of the slot, kept by `keepIgnores` only for a value in
  `IGNORE_REASONS`). The next sync holds it in `ignoredRows` with `IgnoredRow.reason`
  (`ignoreReason()` over `buildDecisionLookup`'s index).
- One text, `DUPLICATE_IMPORT_ID_NOTE` ("YNAB already has this import id; the original may have
  been deleted in YNAB."), explains it under the skipped row (`importOutcomeNote`), in the import
  dialog with each such row's payee, and in the "Ignored (N)" group. Un-ignore works as for a user's
  Skip.
- **The app never creates such a row without its import id**: that would give up YNAB's own
  duplicate check, and the id may be taken because the transaction is in YNAB. Enter it in YNAB by
  hand; the date and amount tiers match a hand-entered row.
- A row an unanswered batch carried (`createOutcomeUnknown`) is the exception only when the account
  read-back finds a live transaction with its import id: then it is `imported`, not ignored (next
  section).

### A batch create with no answer may have landed

Only a 4xx answer proves a create wrote nothing (DECISIONS #128).

- When `createTransactions` fails and `isYnabRefusal` is false (a timeout, a network failure, a
  5xx), the import route marks every row the batch carried `createOutcomeUnknown: true` and leaves
  it `approved`; the `batch-create` error says YNAB may have saved them.
- **A marked row with an import id** is sent again by a later import. A duplicate-import-id answer
  for it is not proof that the lost attempt created it: YNAB also keeps the import id of a
  transaction deleted in YNAB, and such a row can be un-ignored and sent again. So the route reads
  the account back (`getTransactions` for the account since the earliest date among the rows to
  confirm, inside the same locked section; `createNewRows` in `web/src/lib/import/create-rows.ts`,
  DECISIONS #135). Only a live transaction in this account carrying that exact import id (one per
  row) confirms it: then it is `imported`, counted in `created`, and in neither duplicate list.
  With none, it is the duplicate case (skipped, `duplicateImportId`, ignored with its reason).
- Because the read starts at that date, a transaction whose date was moved earlier in YNAB is not
  found: its row is treated as deleted in YNAB and ignored, and nothing is created twice. A row
  already flagged `duplicateImportId` is never confirmed. If the read-back fails, the row stays
  `approved` and marked, with a per-row error.
- **A marked row without an import id** (a pending card charge has no bank identifier, so
  `generateImportId` returns `undefined`) is held back with a per-row error and a note under the row
  (`importOutcomeNote`), because YNAB cannot recognise a second copy of it. The next sync is the
  check: YNAB creates our rows cleared at the bank's date and amount, so a held row YNAB did save is
  claimed by the cleared date+amount tier, and one it did not save is offered as new.
- **Never reconcile id-less marked rows by re-reading YNAB in the import route**: a YNAB row that
  another same-day, same-amount bank row already owned looks exactly like the lost copy. The next
  sync's matcher is the check.
- **A marked row takes no edit but its review status** (`applyRowPatch` answers 409, and review
  shows its fields as text with `UNCONFIRMED_NOTE` or `HELD_UNCONFIRMED_NOTE`): an edit would show in
  review and be learned as an alias while YNAB kept the values first sent.
- `duplicateImportIds` and `duplicateRowIds` name exactly the rows skipped as duplicates.
- A session save that fails after an unanswered create is a 500 that always carries
  `ynabMayHaveWritten: true` (beside `ynabWritten` when an update landed) and "do NOT re-import".
  The import dialog reads either flag, offers no Retry and keeps Import disabled
  (`DO_NOT_REIMPORT_TEXT`).

### Client resilience

The YNAB client (`src/ynab/ynab-client.ts`, imported by the web app as `@ynab-client`):

- every request carries a 30 s `AbortSignal.timeout` (`timeoutMs`); a timeout surfaces as
  `YNAB API request timed out after Nms`;
- a 429 is retried once after `Retry-After` (clamped to 1–60 s);
- every path segment is `encodeURIComponent`-encoded;
- `isYnabRefusal(error)`, beside the `YNAB API error (<status>): …` message it parses, holds only for
  a 4xx answer: the one failure that proves YNAB wrote nothing.

### Split transactions: measured facts

These were measured once against the live API by a probe that is no longer in the tree
(DECISIONS #111); the facts are recorded in DECISIONS #25.

- Create a split with `category_id: null` and `subtransactions[]`; the sub-amounts must sum
  **exactly** to the parent's amount.
- **Converting a non-split transaction into a split with `PUT` is supported.** The widely repeated
  claim that it is not holds only for already-split transactions. It is **not proven for
  scheduled-occurrence ids** (`{uuid}_{date}`), which real pending rows carry; conversion was
  deliberately not tried on one (it would have changed a real transaction). So the import route
  (`web/src/app/api/sessions/[id]/import/route.ts`, through its stage
  `web/src/lib/import/update-rows.ts`) reads the transaction back after any split-carrying update and
  reports a per-row error if the split did not land, rather than trusting a 200.
- An existing split's `category_id` cannot be changed: the call succeeds and the change is silently
  ignored. Its sub-categories survive an unrelated payee, memo or approved update.
- Creating with the unassignable Split pseudo-category id as a plain `category_id` is accepted and
  silently left uncategorised, never rejected.
- `DELETE` works, but the **single-transaction `GET` returns 404 for a deleted row**. It does not
  hand it back with `deleted: true` (that tombstone appears only in the list and delta endpoints).
  Anything verifying a delete must treat a 404 as confirmation, not failure.
- **Do not "correct" any of this from memory.** To measure again, write a new probe that never
  touches a real budget without an explicit arming flag.
