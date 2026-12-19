# 156. A person reconciles a matching account, and the app never un-reconciles

- **Status:** Active
- **Date:** 2026-12-19
- **Area:** Worker and jobs
- **Amends:** [#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md)

**Context.** The balance check ([#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md)) says whether an account is ready to reconcile and writes nothing. This is the second part: a person's click that marks the account's `cleared` YNAB rows `reconciled`, and two small tools for a mismatch, so the balance can be made to match: mark a listed row uncleared, or a done row cleared. Nothing here is decided by the app alone. A reconcile is the one write that is hard to take back, because YNAB shows a `reconciled` row as locked.

**Decision.**
- **The gate is four-way and exact.** A commit succeeds only when these four are equal, read now, in milliunits, with no tolerance: the stored check's `providerBalanceMilli`, the request's `expectedClearedBalance`, YNAB's account `cleared_balance`, and the sum of the account's non-deleted `cleared` and `reconciled` transaction amounts. A split parent counts its own `amount` once and its subtransactions are not added. The check must also be fresh (`CHECK_FRESH_MS`, 60 minutes). The commit recomputes this from the live read as explicit comparisons; it never asks `reconcileState`, which answers `reconciled` on a second click. A change between the check and the click (a sync clears a new row) makes the live balance differ, so the answer is a 409 `balanceMismatch` and nothing is sent.
- **The write is a chunked bulk PATCH of `{ id, cleared: 'reconciled' }` only.** `PATCH /transactions` takes the account's `cleared` rows in chunks of `RECONCILE_PATCH_CHUNK = 200`; no other field is ever sent, so a payee, category, memo, date or amount cannot change. Rows already `reconciled` or `uncleared`, and deleted rows, are never sent.
- **One lock, one YNAB read.** The service runs under `sharedWriteLock('reconcile:<ynabAccountId>')`: the refusals, one read of the account and its transactions, the PATCHes and any read-back. A double click or two tabs are serialised; the second finds no `cleared` rows and answers 200 with `reconciled: 0`.
- **An answer is verified, never trusted.** After each chunk every sent id must appear in the response's `transactions` with the target `cleared` value. A row YNAB ignored (a split parent or a transfer side it leaves alone) is missing or unchanged in the response, and counts as not done.
- **Outcomes follow [#128](0128-hold-back-unanswered-creates-without-an-import-id-ignore-duplicate-ids.md).** A 4xx (`isYnabRefusal`) proves nothing in that chunk was written. Any other failure, a thrown error, or an id not verified goes to a read-back of the account's transactions: when every target id is `reconciled` the result is a success; otherwise it is a 502 carrying `{ reconciled, remaining }`. A partial result is safe, because a `reconciled` row still counts in the cleared balance, so the account still matches and a second click finishes the rest.
- **A reconcile leaves a record.** When every target id is verified, `data/reconcile/reconciled/<ynabAccountId>.json` is written through `writeJsonAtomic` (the schema version, the account, when it was done and the cleared balance in milliunits). `reconcileState` gains a `reconciled` state, shown while that record is newer than the check; a new check makes the account read `matches` again, and committing it reconciles 0 rows. No record is written on a refusal or a partial result.
- **The cleared route has hard limits.** `POST /api/reconcile/[accountId]/cleared` sends only `{ id, cleared: 'uncleared' | 'cleared' }`, at most `MAX_CLEARED_IDS = 200` ids in one request. An id may change only when it is in the stored check's lists: a listed YNAB-only row may be set `uncleared`, a done row set `cleared`. An id that is now `reconciled`, deleted or not in the check's lists is a 409 and no PATCH is sent.
- **The app never un-reconciles.** A `reconciled` row is never changed by any route, and there is no un-reconcile. A person who needs one does it in YNAB.
- **Logging carries counts only:** `[reconcile] commit: <n> row(s) reconciled`, `[reconcile] cleared: <n> row(s) changed` and `[reconcile] <commit|cleared> outcome unknown` with the error. Never an amount, a balance, an account id, a payee or a row ([#125](0125-log-to-a-redacted-rotating-file-prune-finished-sessions-version.md)).

**Alternatives considered.**
- Write an adjustment row to close a gap, as YNAB's own reconcile does. Rejected, as in [#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md): it hides the error and is a transaction nobody approved.
- Reconcile with no click, after a matching check or at the end of a sync. Rejected: it is the one write that locks rows, so a person must choose it, with the confirm dialog in front of them.
- A `PUT` per row. Rejected: N calls for an account with hundreds of cleared rows, each with its own timeout and its own unknown outcome. The bulk `PATCH` in chunks gives fewer calls and a read-back per chunk.
- Require the check's row lists to be empty before a commit. Rejected: the owner made the balance the gate. A balance that equals YNAB's with unexplained rows still left in the lists is a match; the confirm dialog names those rows rather than blocking.

**Consequences.**
- Known limit: the two YNAB reads (the account, then its transactions) are not one moment. Requiring both the account's `cleared_balance` and the transaction sum to equal the expected balance covers a change between them.
- Known limit: the cleared route can un-clear a row that someone reconciles in YNAB between its read and its PATCH. The window is milliseconds, and the row stays in YNAB, where it can be cleared again.
- A new check on a reconciled account shows "Matches" again, and committing it reconciles 0 rows. This is harmless.
- The end-to-end specs stub every `POST /api/reconcile/**` ([#155](0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md)), and the review MCP server never names these routes: it still has four tools and cannot commit.
- The YNAB MCP writer `ynab_reconcile_account` is not part of this change.
