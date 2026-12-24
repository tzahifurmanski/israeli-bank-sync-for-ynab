# Decisions

Why Israeli Bank Sync for YNAB is built the way it is. Each decision is one file under [decisions/](decisions/).
This page is the index. For how the system works today, read [ARCHITECTURE.md](ARCHITECTURE.md).

The `PR #n`, `YNA-n` and short commit hashes in the records point into the project's private
pre-release history, so they do not resolve in the public repository ([process.md](process.md#what-is-private)).

## How to read a decision

Every file starts with a short header.

- **Status** says whether the decision still holds:
  - **Active**: follow it.
  - **Amended by**: the core holds, and a later decision changed part of it. Read both.
  - **Superseded by**: a later decision replaced it. Following the old one would now be wrong.
- **Supersedes** and **Amends** are the same relation seen from the later decision: what it
  replaced, and what it changed.
- **Since then**, when present, says in a sentence or two what changed after the decision was
  made. The text below the header is the decision as it was written at the time, and is never
  rewritten.
- **Recorded**, when present, marks a decision that was written down after the fact. Those
  records are assembled from the status log, the reference documents and the commit history,
  and say "none recorded" where the record is silent.
- **Original title** is the heading the decision had in the single-file log it came from.

The date is the day the decision was made, which can be earlier than the day its pull request
merged. Decisions 1 to 7 carried no date; theirs is the day the log was first committed.

## References from elsewhere

"DECISIONS #N" in a code comment, a workflow file, a reference document or `CLAUDE.md` means
decision N on this page. Numbers are never reused, so those references stay valid.

Older records cite entries of "the status log" (`docs/STATUS.md`) by title and date, often in a
**Sources** line. That file was a dated log of everything that shipped; it is now a short
current-state page, and the log stays in the project's private history
([#116](decisions/0116-status-becomes-a-current-state-page-the-dated-log-leaves-the-tree.md)).

Inside the older decisions, a bare "#N" is sometimes another decision and sometimes a pull
request. The surrounding sentence says which.

`PR #N`, a bare `#N` that is a pull request, `YNA-N` and short commit hashes point at the
project's private development history: pull requests, an issue tracker and commits that are not
public. They are kept because they tie a decision to the change that made it.

## How to add a decision

1. Copy [decisions/TEMPLATE.md](decisions/TEMPLATE.md) to a file with the number 1000 plus the
   number of its ticket, so ticket 89 gives `1089-short-title.md`. Without a ticket, use the number
   of the pull request. Never take the next free number: another open pull request may have it too.
2. If it replaces or changes an earlier decision, say so in its `Supersedes` or `Amends` line,
   and change the earlier file's `Status` and `Since then` lines to match.
3. Run `npm run test:sync -- src/ci/docs-guards.test.ts`. The index below is rendered from the
   file headers, so the failure shows the exact rows to paste here.

The headers are the source. Never edit a row below by hand without changing the file it
describes.

## Index

### Product and architecture

| # | Decision | Date | Status |
|---|---|---|---|
| [1](decisions/0001-use-mcp-servers-instead-of-standalone-scripts.md) | Use MCP servers instead of standalone scripts | 2026-02-05 | Amended by [#13](decisions/0013-review-sync-sessions-in-a-next-js-web-app.md), [#17](decisions/0017-run-real-bank-sync-in-a-spawned-worker-and-poll-job.md), [#24](decisions/0024-remove-ai-entirely-and-retire-the-legacy-per-account.md) |
| [13](decisions/0013-review-sync-sessions-in-a-next-js-web-app.md) | Review sync sessions in a Next.js web app | 2026-02-08 | Amended by [#24](decisions/0024-remove-ai-entirely-and-retire-the-legacy-per-account.md) |
| [24](decisions/0024-remove-ai-entirely-and-retire-the-legacy-per-account.md) | Remove AI entirely and retire the legacy per-account scripts | 2026-07-26 | Active |
| [83](decisions/0083-run-the-launcher-as-node-with-tsx-s-loader-never-the-tsx-cli.md) | Run the launcher as node with tsx's loader, never the tsx CLI | 2026-11-14 | Active |
| [129](decisions/0129-demo-mode-runs-the-real-app-on-invented-data-behind-one-switch.md) | Demo mode runs the real app on invented data, behind one switch | 2026-11-27 | Amended by [#130](decisions/0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md), [#147](decisions/0147-the-app-syncs-six-providers-amex-first-class-any-other-is-a-config-error.md) |
| [137](decisions/0137-the-product-is-named-israeli-bank-sync-for-ynab.md) | The product is named Israeli Bank Sync for YNAB | 2026-11-28 | Amended by [#141](decisions/0141-packages-mcp-servers-and-schema-ids-carry-the-product-name.md) |
| [140](decisions/0140-the-launcher-says-when-the-running-app-or-install-lags-the-checkout.md) | The launcher says when the running app or install lags the checkout | 2026-11-29 | Active |
| [141](decisions/0141-packages-mcp-servers-and-schema-ids-carry-the-product-name.md) | Packages, MCP servers and schema ids carry the product name | 2026-11-29 | Amended by [#1081](decisions/1081-only-the-review-mcp-server-ships-as-an-npm-package.md) |
| [149](decisions/0149-npm-run-doctor-says-what-a-first-real-sync-still-needs.md) | npm run doctor says what a first real sync still needs | 2026-11-29 | Amended by [#181](decisions/0181-doctor-checks-login-field-names-via-op-item-get.md) |
| [158](decisions/0158-show-ynab-s-third-party-notice-once-before-any-ynab-call.md) | Show YNAB's third-party notice once, before any YNAB call | 2026-12-19 | Active |
| [181](decisions/0181-doctor-checks-login-field-names-via-op-item-get.md) | Doctor checks login field names via op item get | 2026-12-24 | Active |
| [182](decisions/0182-a-launchd-agent-starts-the-app-at-login.md) | A launchd agent starts the app at login | 2026-12-24 | Active |

### Sync and matching

| # | Decision | Date | Status |
|---|---|---|---|
| [4](decisions/0004-match-transactions-by-import-id-then-date-and-exact.md) | Match transactions by import id, then date and exact amount | 2026-02-05 | Amended by [#31](decisions/0031-make-the-provider-a-required-option-of-the-import-id.md), [#40](decisions/0040-make-the-import-id-identify-a-transaction-by-adding-date.md), [#43](decisions/0043-record-the-bank-amount-in-ledger-entries-clear.md), [#48](decisions/0048-match-bank-rows-that-ynab-merged-into-a-scheduled.md), [#57](decisions/0057-remember-reconciled-rows-in-a-ledger-instead-of-marking.md), [#64](decisions/0064-match-a-rule-classified-transfer-to-its-pending.md) |
| [5](decisions/0005-build-import-ids-from-provider-and-identifier.md) | Build import ids from provider and identifier | 2026-02-05 | Superseded by [#40](decisions/0040-make-the-import-id-identify-a-transaction-by-adding-date.md) |
| [6](decisions/0006-convert-provider-dates-to-israel-time-with-a-fixed-two-hour-offset.md) | Convert provider dates to Israel time with a fixed two-hour offset | 2026-02-05 | Superseded by [#34](decisions/0034-compute-israel-dates-with-intl-not-a-hand-coded-offset.md) |
| [18](decisions/0018-persist-learned-payee-renames-and-apply-them-first.md) | Persist learned payee renames and apply them first | 2026-06-08 | Amended by [#20](decisions/0020-classify-rows-with-config-driven-provider-rules-always.md), [#29](decisions/0029-guard-transfer-payee-labels-at-six-points-not-one-filter.md), [#69](decisions/0069-never-write-a-new-store-over-one-that-could-not-be-loaded.md), [#92](decisions/0092-config-examples-are-templates-only-the-live-files-are-read.md) |
| [20](decisions/0020-classify-rows-with-config-driven-provider-rules-always.md) | Classify rows with config-driven provider rules, always behind review | 2026-07-25 | Amended by [#36](decisions/0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md), [#64](decisions/0064-match-a-rule-classified-transfer-to-its-pending.md), [#92](decisions/0092-config-examples-are-templates-only-the-live-files-are-read.md) |
| [23](decisions/0023-suggest-categories-from-an-ordered-config-driven-rule.md) | Suggest categories from an ordered, config-driven rule list | 2026-07-25 | Amended by [#92](decisions/0092-config-examples-are-templates-only-the-live-files-are-read.md) |
| [29](decisions/0029-guard-transfer-payee-labels-at-six-points-not-one-filter.md) | Guard transfer payee labels at six points, not one filter | 2026-09-02 | Active |
| [31](decisions/0031-make-the-provider-a-required-option-of-the-import-id.md) | Make the provider a required option of the import-id match tier | 2026-09-02 | Amended by [#40](decisions/0040-make-the-import-id-identify-a-transaction-by-adding-date.md) |
| [34](decisions/0034-compute-israel-dates-with-intl-not-a-hand-coded-offset.md) | Compute Israel dates with Intl, not a hand-coded offset | 2026-09-03 | Amended by [#124](decisions/0124-read-israel-s-today-for-both-the-fetch-end-and-the-lookback-start.md) |
| [40](decisions/0040-make-the-import-id-identify-a-transaction-by-adding-date.md) | Make the import id identify a transaction by adding date and amount | 2026-09-10 | Amended by [#43](decisions/0043-record-the-bank-amount-in-ledger-entries-clear.md) |
| [43](decisions/0043-record-the-bank-amount-in-ledger-entries-clear.md) | Record the bank amount in ledger entries; clear reconciled rows | 2026-09-27 | Amended by [#44](decisions/0044-pending-updates-write-the-banks-date-and-amount-memo.md) |
| [48](decisions/0048-match-bank-rows-that-ynab-merged-into-a-scheduled.md) | Match bank rows that YNAB merged into a scheduled transaction | 2026-09-30 | Active |
| [57](decisions/0057-remember-reconciled-rows-in-a-ledger-instead-of-marking.md) | Remember reconciled rows in a ledger instead of marking them cleared | 2026-07-25 | Amended by [#40](decisions/0040-make-the-import-id-identify-a-transaction-by-adding-date.md), [#43](decisions/0043-record-the-bank-amount-in-ledger-entries-clear.md), [#47](decisions/0047-skip-means-ignore-skipped-rows-are-recorded-hidden-and-restorable.md), [#69](decisions/0069-never-write-a-new-store-over-one-that-could-not-be-loaded.md), [#104](decisions/0104-a-pending-charge-s-reconciliation-releases-its-row-once-the-charge-posts.md) |
| [64](decisions/0064-match-a-rule-classified-transfer-to-its-pending.md) | Match a rule-classified transfer to its pending placeholder, ignoring the amount | 2026-09-01 | Active |
| [69](decisions/0069-never-write-a-new-store-over-one-that-could-not-be-loaded.md) | Never write a new store over one that could not be loaded | 2026-10-05 | Amended by [#134](decisions/0134-review-shows-failed-captures-and-closes-finished-sessions-open-read-only.md) |
| [70](decisions/0070-reserve-every-exact-import-id-match-before-any-weaker.md) | Reserve every exact import-id match before any weaker tier runs | 2026-10-06 | Active |
| [80](decisions/0080-closed-cards-leave-the-rules-seed-id-less-card-charges-go.md) | Closed cards leave the rules seed; id-less card charges go to Cal-7104 | 2026-11-14 | Amended by [#92](decisions/0092-config-examples-are-templates-only-the-live-files-are-read.md) |
| [92](decisions/0092-config-examples-are-templates-only-the-live-files-are-read.md) | Config examples are templates; only the live files are read | 2026-11-14 | Amended by [#107](decisions/0107-no-personal-data-anywhere-invented-values-replace-real-rows.md), [#122](decisions/0122-config-errors-name-the-file-the-place-and-the-fix.md), [#126](decisions/0126-a-rule-s-target-account-name-matches-the-budget-after-whitespace-normalisation.md) |
| [104](decisions/0104-a-pending-charge-s-reconciliation-releases-its-row-once-the-charge-posts.md) | A pending charge's reconciliation releases its row once the charge posts | 2026-11-15 | Active |
| [126](decisions/0126-a-rule-s-target-account-name-matches-the-budget-after-whitespace-normalisation.md) | A rule's target account name matches the budget after whitespace normalisation | 2026-11-27 | Active |
| [133](decisions/0133-split-matcher-ts-by-concern-one-function-per-tier-it-only-re-exports.md) | Split matcher.ts by concern, one function per tier; it only re-exports | 2026-11-28 | Active |
| [153](decisions/0153-the-same-payee-fuzzy-tier-reaches-400-ils-and-never-guesses.md) | The same-payee fuzzy tier reaches 400 ILS and never guesses | 2026-12-15 | Active |

### Import and YNAB

| # | Decision | Date | Status |
|---|---|---|---|
| [7](decisions/0007-create-new-transactions-uncleared-and-unapproved.md) | Create new transactions uncleared and unapproved | 2026-02-05 | Amended by [#62](decisions/0062-create-new-rows-cleared-and-unapproved.md) |
| [8](decisions/0008-require-a-category-on-every-transaction-before-import.md) | Require a category on every transaction before import | 2026-02-06 | Amended by [#24](decisions/0024-remove-ai-entirely-and-retire-the-legacy-per-account.md), [#25](decisions/0025-model-ynab-split-transactions-as-a-first-class-row-type.md) |
| [9](decisions/0009-clean-up-provider-payee-names-before-import.md) | Clean up provider payee names before import | 2026-02-06 | Active |
| [10](decisions/0010-never-suggest-or-use-hidden-or-archived-categories.md) | Never suggest or use hidden or archived categories | 2026-02-06 | Active |
| [11](decisions/0011-auto-import-checking-account-transfers-and-review-the-rest-in-a-session.md) | Auto-import checking-account transfers and review the rest in a session | 2026-02-08 | Superseded by [#20](decisions/0020-classify-rows-with-config-driven-provider-rules-always.md) |
| [25](decisions/0025-model-ynab-split-transactions-as-a-first-class-row-type.md) | Model YNAB split transactions as a first-class row type | 2026-07-25 | Active |
| [32](decisions/0032-hold-the-session-lock-across-the-whole-import-capture.md) | Hold the session lock across the whole import; capture after the write | 2026-09-02 | Active |
| [44](decisions/0044-pending-updates-write-the-banks-date-and-amount-memo.md) | Pending updates write the bank's date and amount; memo starts from YNAB | 2026-09-27 | Active |
| [60](decisions/0060-enforce-the-income-only-category-rule-in-one-module-by-name.md) | Enforce the income-only category rule in one module, by name | 2026-07-25 | Active |
| [62](decisions/0062-create-new-rows-cleared-and-unapproved.md) | Create new rows cleared and unapproved | 2026-06-06 | Amended by [#155](decisions/0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md) |
| [128](decisions/0128-hold-back-unanswered-creates-without-an-import-id-ignore-duplicate-ids.md) | Hold back unanswered creates without an import id; ignore duplicate ids | 2026-11-27 | Active |
| [135](decisions/0135-split-the-import-route-into-stage-modules-the-route-is-the-sequence.md) | Split the import route into stage modules; the route is the sequence | 2026-11-28 | Active |

### Credentials and security

| # | Decision | Date | Status |
|---|---|---|---|
| [2](decisions/0002-store-all-credentials-in-1password-and-read-them-with-the-cli.md) | Store all credentials in 1Password and read them with the CLI | 2026-02-05 | Amended by [#55](decisions/0055-keep-every-credential-in-one-1password-note-read-once-at-boot.md) |
| [3](decisions/0003-allow-a-custom-1password-item-name-per-account-mapping.md) | Allow a custom 1Password item name per account mapping | 2026-02-05 | Active |
| [55](decisions/0055-keep-every-credential-in-one-1password-note-read-once-at-boot.md) | Keep every credential in one 1Password note, read once at boot | 2026-07-24 | Amended by [#130](decisions/0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md), [#175](decisions/0175-read-each-login-from-its-own-1password-item-in-one-call.md) |
| [56](decisions/0056-guard-every-mutating-route-with-a-same-origin-check.md) | Guard every mutating route with a same-origin check | 2026-07-24 | Amended by [#68](decisions/0068-bind-to-loopback-and-check-the-host-header-on-every-request.md) |
| [63](decisions/0063-run-op-with-an-argument-list-only-and-never-print-a-secret.md) | Run `op` with an argument list only, and never print a secret | 2026-09-02 | Amended by [#130](decisions/0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md) |
| [68](decisions/0068-bind-to-loopback-and-check-the-host-header-on-every-request.md) | Bind to loopback and check the Host header on every request | 2026-10-05 | Amended by [#74](decisions/0074-tighten-the-origin-fallback-do-not-cache-api-responses.md), [#117](decisions/0117-move-to-next-js-16-on-webpack-the-request-guard-becomes-a-proxy.md) |
| [74](decisions/0074-tighten-the-origin-fallback-do-not-cache-api-responses.md) | Tighten the Origin fallback; do not cache API responses; record the guard's limits | 2026-10-06 | Active |
| [89](decisions/0089-keep-the-app-captured-onezero-phone-when-the-note-is-rebuilt.md) | Keep the app-captured OneZero phone when the note is rebuilt | 2026-11-14 | Amended by [#151](decisions/0151-a-rebuilt-note-keeps-the-onezero-idtoken-the-app-saved.md), [#162](decisions/0162-keep-onezero-s-token-in-its-own-1password-item.md) |
| [123](decisions/0123-annotate-every-mcp-tool-and-let-the-ynab-server-run-read-only.md) | Annotate every MCP tool and let the YNAB server run read-only | 2026-11-27 | Amended by [#148](decisions/0148-the-ynab-mcp-server-is-read-only-by-default-writes-are-opt-in.md), [#156](decisions/0156-agents-use-ynabs-own-mcp-server-for-the-budget.md) |
| [125](decisions/0125-log-to-a-redacted-rotating-file-prune-finished-sessions-version.md) | Log to a redacted rotating file, prune finished sessions, version session files | 2026-11-27 | Amended by [#129](decisions/0129-demo-mode-runs-the-real-app-on-invented-data-behind-one-switch.md), [#170](decisions/0170-log-json-records-with-event-names-error-codes-and-traces.md) |
| [130](decisions/0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md) | Bound op, save the note crash-safely, allow-list worker variables, flag readable keys | 2026-11-28 | Amended by [#162](decisions/0162-keep-onezero-s-token-in-its-own-1password-item.md), [#175](decisions/0175-read-each-login-from-its-own-1password-item-in-one-call.md) |
| [148](decisions/0148-the-ynab-mcp-server-is-read-only-by-default-writes-are-opt-in.md) | The YNAB MCP server is read-only by default; writes are opt-in | 2026-11-29 | Superseded by [#156](decisions/0156-agents-use-ynabs-own-mcp-server-for-the-budget.md) |
| [151](decisions/0151-a-rebuilt-note-keeps-the-onezero-idtoken-the-app-saved.md) | A rebuilt note keeps the OneZero idToken the app saved | 2026-12-15 | Active |
| [156](decisions/0156-agents-use-ynabs-own-mcp-server-for-the-budget.md) | Agents use YNAB's own MCP server for the budget | 2026-12-19 | Active |
| [162](decisions/0162-keep-onezero-s-token-in-its-own-1password-item.md) | Keep OneZero's token in its own 1Password item | 2026-12-19 | Amended by [#175](decisions/0175-read-each-login-from-its-own-1password-item-in-one-call.md) |
| [170](decisions/0170-log-json-records-with-event-names-error-codes-and-traces.md) | Log JSON records with event names, error codes and traces | 2026-12-22 | Amended by [#172](decisions/0172-take-error-reports-from-the-app-s-pages-without-their-message.md), [#173](decisions/0173-log-the-sync-worker-s-steps-failures-ynab-calls-and-matching-rules.md), [#174](decisions/0174-record-what-each-import-and-reconcile-wrote-to-ynab.md), [#176](decisions/0176-act-on-every-caught-failure-or-say-why-it-is-quiet.md) |
| [172](decisions/0172-take-error-reports-from-the-app-s-pages-without-their-message.md) | Take error reports from the app's pages, without their message | 2026-12-22 | Active |
| [173](decisions/0173-log-the-sync-worker-s-steps-failures-ynab-calls-and-matching-rules.md) | Log the sync worker's steps, failures, YNAB calls and matching rules | 2026-12-22 | Amended by [#176](decisions/0176-act-on-every-caught-failure-or-say-why-it-is-quiet.md) |
| [174](decisions/0174-record-what-each-import-and-reconcile-wrote-to-ynab.md) | Record what each import and reconcile wrote to YNAB | 2026-12-23 | Active |
| [175](decisions/0175-read-each-login-from-its-own-1password-item-in-one-call.md) | Read each login from its own 1Password item, in one call | 2026-12-23 | Active |
| [176](decisions/0176-act-on-every-caught-failure-or-say-why-it-is-quiet.md) | Act on every caught failure or say why it is quiet | 2026-12-23 | Active |

### Web app and review

| # | Decision | Date | Status |
|---|---|---|---|
| [14](decisions/0014-derive-the-dashboard-in-a-pure-view-model-module.md) | Derive the dashboard in a pure view-model module | 2026-05-31 | Amended by [#36](decisions/0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md), [#58](decisions/0058-a-closed-status-ends-a-review-finished-means-imported-or-closed.md) |
| [15](decisions/0015-model-the-sync-journey-as-routes-with-a-pluggable-sync.md) | Model the sync journey as routes with a pluggable sync runner | 2026-05-31 | Amended by [#16](decisions/0016-add-multi-account-review-alongside-the-single-session.md), [#17](decisions/0017-run-real-bank-sync-in-a-spawned-worker-and-poll-job.md), [#58](decisions/0058-a-closed-status-ends-a-review-finished-means-imported-or-closed.md) |
| [16](decisions/0016-add-multi-account-review-alongside-the-single-session.md) | Add multi-account review alongside the single-session path | 2026-05-31 | Amended by [#24](decisions/0024-remove-ai-entirely-and-retire-the-legacy-per-account.md), [#37](decisions/0037-revert-failed-bulk-actions-per-row-and-report-them-as-notifications.md), [#58](decisions/0058-a-closed-status-ends-a-review-finished-means-imported-or-closed.md) |
| [19](decisions/0019-production-builds-default-to-the-real-sync-runner.md) | Production builds default to the real sync runner | 2026-07-25 | Active |
| [37](decisions/0037-revert-failed-bulk-actions-per-row-and-report-them-as-notifications.md) | Revert failed bulk actions per row and report them as notifications | 2026-09-04 | Active |
| [47](decisions/0047-skip-means-ignore-skipped-rows-are-recorded-hidden-and-restorable.md) | Skip means ignore: skipped rows are recorded, hidden, and restorable | 2026-09-30 | Amended by [#128](decisions/0128-hold-back-unanswered-creates-without-an-import-id-ignore-duplicate-ids.md), [#134](decisions/0134-review-shows-failed-captures-and-closes-finished-sessions-open-read-only.md) |
| [52](decisions/0052-add-a-confirmed-cancel-sync-button-defer-pre-start.md) | Add a confirmed Cancel sync button; defer pre-start cancel only on request | 2026-10-03 | Active |
| [53](decisions/0053-confirm-sync-all-only-when-the-lookback-exceeds-one-month.md) | Confirm Sync all only when the lookback exceeds one month | 2026-10-03 | Active |
| [58](decisions/0058-a-closed-status-ends-a-review-finished-means-imported-or-closed.md) | A closed status ends a review; finished means imported or closed | 2026-07-25 | Amended by [#47](decisions/0047-skip-means-ignore-skipped-rows-are-recorded-hidden-and-restorable.md) |
| [59](decisions/0059-propagate-a-category-within-the-review-only-with-no-persisted-store.md) | Propagate a category within the review only, with no persisted store | 2026-07-25 | Amended by [#152](decisions/0152-a-picked-category-spreads-too-and-a-selection-takes-one-category.md) |
| [71](decisions/0071-a-finished-review-and-an-imported-row-cannot-be-edited.md) | A finished review and an imported row cannot be edited | 2026-10-06 | Amended by [#125](decisions/0125-log-to-a-redacted-rotating-file-prune-finished-sessions-version.md), [#134](decisions/0134-review-shows-failed-captures-and-closes-finished-sessions-open-read-only.md) |
| [72](decisions/0072-one-rule-decides-which-session-is-waiting-for-an-account.md) | One rule decides which session is waiting for an account | 2026-10-06 | Amended by [#101](decisions/0101-every-sync-writes-its-own-session-never-reusing-an-open-one.md) |
| [88](decisions/0088-self-host-the-web-fonts-never-fetch-them-from-google.md) | Self-host the web fonts; never fetch them from Google at build | 2026-11-14 | Amended by [#91](decisions/0091-each-fallback-font-face-claims-only-its-own-family-s-characters.md) |
| [91](decisions/0091-each-fallback-font-face-claims-only-its-own-family-s-characters.md) | Each fallback font face claims only its own family's characters | 2026-11-14 | Active |
| [117](decisions/0117-move-to-next-js-16-on-webpack-the-request-guard-becomes-a-proxy.md) | Move to Next.js 16 on webpack; the request guard becomes a proxy | 2026-11-27 | Amended by [#136](decisions/0136-web-takes-the-base-strictness-flags-one-module-formats-every-amount.md) |
| [131](decisions/0131-an-mcp-server-lets-an-agent-propose-on-pending-review-rows.md) | An MCP server lets an agent propose on pending review rows | 2026-11-28 | Amended by [#155](decisions/0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md) |
| [134](decisions/0134-review-shows-failed-captures-and-closes-finished-sessions-open-read-only.md) | Review shows failed captures and closes; finished sessions open read-only | 2026-11-28 | Active |
| [136](decisions/0136-web-takes-the-base-strictness-flags-one-module-formats-every-amount.md) | Web takes the base strictness flags; one module formats every amount | 2026-11-28 | Active |
| [152](decisions/0152-a-picked-category-spreads-too-and-a-selection-takes-one-category.md) | A picked category spreads too, and a selection takes one category | 2026-12-15 | Active |
| [154](decisions/0154-a-failed-account-can-be-retried-from-the-sync-screen.md) | A failed account can be retried from the sync screen | 2026-12-16 | Active |
| [180](decisions/0180-a-failed-account-shows-its-message-next-step-and-code.md) | A failed account shows its message, next step and code | 2026-12-24 | Active |

### Worker and jobs

| # | Decision | Date | Status |
|---|---|---|---|
| [17](decisions/0017-run-real-bank-sync-in-a-spawned-worker-and-poll-job.md) | Run real bank sync in a spawned worker and poll job status | 2026-06-01 | Amended by [#19](decisions/0019-production-builds-default-to-the-real-sync-runner.md), [#21](decisions/0021-run-hapoalim-sync-in-app-with-a-visible-browser.md), [#35](decisions/0035-run-one-sync-job-at-a-time-a-second-start-attaches.md), [#36](decisions/0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md), [#55](decisions/0055-keep-every-credential-in-one-1password-note-read-once-at-boot.md), [#81](decisions/0081-spawn-the-worker-as-node-with-tsx-s-loader-never-the-tsx-cli.md), [#84](decisions/0084-kill-the-browsers-own-process-group-when-the-sync-worker.md) |
| [33](decisions/0033-the-worker-never-guesses-the-card-one-accounts-failure.md) | The worker never guesses the card; one account's failure is isolated | 2026-09-03 | Amended by [#99](decisions/0099-accounts-on-one-bank-login-share-its-sign-in.md), [#122](decisions/0122-config-errors-name-the-file-the-place-and-the-fix.md) |
| [35](decisions/0035-run-one-sync-job-at-a-time-a-second-start-attaches.md) | Run one sync job at a time; a second start attaches | 2026-09-03 | Amended by [#52](decisions/0052-add-a-confirmed-cancel-sync-button-defer-pre-start.md), [#54](decisions/0054-treat-a-refused-login-page-as-blocked-all-failed-sync-is-a-failure.md), [#65](decisions/0065-allow-a-12-month-lookback-pausing-between-an-accounts.md), [#76](decisions/0076-a-sync-job-is-busy-until-its-worker-process-has-closed.md) |
| [36](decisions/0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md) | Worker stops on a signal or dead parent; missing config fails loud | 2026-09-04 | Amended by [#66](decisions/0066-treat-a-onezero-token-as-single-use-one-window-and-a-freshness-gate.md), [#81](decisions/0081-spawn-the-worker-as-node-with-tsx-s-loader-never-the-tsx-cli.md), [#102](decisions/0102-sync-every-bank-at-once-one-lane-per-bank.md), [#122](decisions/0122-config-errors-name-the-file-the-place-and-the-fix.md), [#126](decisions/0126-a-rule-s-target-account-name-matches-the-budget-after-whitespace-normalisation.md), [#132](decisions/0132-the-sync-worker-ends-itself-once-its-output-has-flushed.md) |
| [54](decisions/0054-treat-a-refused-login-page-as-blocked-all-failed-sync-is-a-failure.md) | Treat a refused login page as blocked; all-failed sync is a failure | 2026-10-05 | Amended by [#79](decisions/0079-wait-out-a-cloudflare-challenge-and-run-isracard-in-a-visible-browser.md) |
| [65](decisions/0065-allow-a-12-month-lookback-pausing-between-an-accounts.md) | Allow a 12-month lookback, pausing between an account's fetch windows | 2026-09-28 | Amended by [#99](decisions/0099-accounts-on-one-bank-login-share-its-sign-in.md), [#102](decisions/0102-sync-every-bank-at-once-one-lane-per-bank.md) |
| [73](decisions/0073-test-the-sync-worker-as-a-real-process-through-a-loopback-only-ynab-override.md) | Test the sync worker as a real process, through a loopback-only YNAB override | 2026-10-06 | Amended by [#81](decisions/0081-spawn-the-worker-as-node-with-tsx-s-loader-never-the-tsx-cli.md), [#129](decisions/0129-demo-mode-runs-the-real-app-on-invented-data-behind-one-switch.md) |
| [76](decisions/0076-a-sync-job-is-busy-until-its-worker-process-has-closed.md) | A sync job is busy until its worker process has closed; silent work is bounded | 2026-10-06 | Amended by [#122](decisions/0122-config-errors-name-the-file-the-place-and-the-fix.md) |
| [81](decisions/0081-spawn-the-worker-as-node-with-tsx-s-loader-never-the-tsx-cli.md) | Spawn the worker as node with tsx's loader, never the tsx CLI | 2026-11-14 | Amended by [#83](decisions/0083-run-the-launcher-as-node-with-tsx-s-loader-never-the-tsx-cli.md) |
| [82](decisions/0082-anchor-every-fetch-window-to-the-lookback-start-not-the-previous-window.md) | Anchor every fetch window to the lookback start, not the previous window | 2026-11-14 | Amended by [#124](decisions/0124-read-israel-s-today-for-both-the-fetch-end-and-the-lookback-start.md) |
| [84](decisions/0084-kill-the-browsers-own-process-group-when-the-sync-worker.md) | Kill the browser's own process group when the sync worker closes | 2026-11-14 | Amended by [#85](decisions/0085-chromium-talks-to-the-worker-over-a-pipe-and-dies.md), [#86](decisions/0086-the-server-removes-the-browser-profiles-a-killed-worker-leaves.md) |
| [85](decisions/0085-chromium-talks-to-the-worker-over-a-pipe-and-dies.md) | Chromium talks to the worker over a pipe and dies with it | 2026-11-14 | Active |
| [86](decisions/0086-the-server-removes-the-browser-profiles-a-killed-worker-leaves.md) | The server removes the browser profiles a killed worker leaves behind | 2026-11-14 | Amended by [#130](decisions/0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md) |
| [90](decisions/0090-time-every-sync-run-and-measure-speed-changes-against-a-baseline.md) | Time every sync run and measure speed changes against a baseline | 2026-11-14 | Amended by [#170](decisions/0170-log-json-records-with-event-names-error-codes-and-traces.md) |
| [99](decisions/0099-accounts-on-one-bank-login-share-its-sign-in.md) | Accounts on one bank login share its sign-in | 2026-11-15 | Amended by [#102](decisions/0102-sync-every-bank-at-once-one-lane-per-bank.md) |
| [101](decisions/0101-every-sync-writes-its-own-session-never-reusing-an-open-one.md) | Every sync writes its own session, never reusing an open one | 2026-11-15 | Active |
| [102](decisions/0102-sync-every-bank-at-once-one-lane-per-bank.md) | Sync every bank at once, one lane per bank | 2026-11-15 | Amended by [#103](decisions/0103-the-sync-screen-shows-a-bank-s-pause-between-sign-ins.md) |
| [103](decisions/0103-the-sync-screen-shows-a-bank-s-pause-between-sign-ins.md) | The sync screen shows a bank's pause between sign-ins | 2026-11-15 | Amended by [#105](decisions/0105-the-sync-screen-shows-its-running-time-and-counts-each-pause-down.md) |
| [105](decisions/0105-the-sync-screen-shows-its-running-time-and-counts-each-pause-down.md) | The sync screen shows its running time and counts each pause down | 2026-11-15 | Active |
| [122](decisions/0122-config-errors-name-the-file-the-place-and-the-fix.md) | Config errors name the file, the place and the fix | 2026-11-27 | Amended by [#147](decisions/0147-the-app-syncs-six-providers-amex-first-class-any-other-is-a-config-error.md) |
| [124](decisions/0124-read-israel-s-today-for-both-the-fetch-end-and-the-lookback-start.md) | Read Israel's today for both the fetch end and the lookback start | 2026-11-27 | Active |
| [132](decisions/0132-the-sync-worker-ends-itself-once-its-output-has-flushed.md) | The sync worker ends itself once its output has flushed | 2026-11-28 | Amended by [#171](decisions/0171-run-ci-on-linux-only.md) |
| [155](decisions/0155-an-account-is-reconciled-when-the-providers-fresh-balance-equals-ynabs-cleared-balance.md) | An account is reconciled when the provider's fresh balance equals YNAB's cleared balance | 2026-12-19 | Amended by [#157](decisions/0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md), [#161](decisions/0161-a-check-s-row-lists-are-matched-again-against-ynab-when-read.md), [#163](decisions/0163-a-card-is-reconciled-against-its-bill-not-its-cleared-balance.md), [#168](decisions/0168-a-balance-check-is-reused-for-a-day-until-a-person-checks-again.md), [#178](decisions/0178-a-sync-saves-the-balance-or-bill-that-a-reconcile-needs.md) |
| [157](decisions/0157-a-person-reconciles-a-matching-account-and-the-app-never-un-reconciles.md) | A person reconciles a matching account, and the app never un-reconciles | 2026-12-19 | Amended by [#161](decisions/0161-a-check-s-row-lists-are-matched-again-against-ynab-when-read.md), [#163](decisions/0163-a-card-is-reconciled-against-its-bill-not-its-cleared-balance.md), [#164](decisions/0164-a-card-is-reconciled-up-to-its-bill-after-its-payment-is-cleared.md), [#168](decisions/0168-a-balance-check-is-reused-for-a-day-until-a-person-checks-again.md), [#174](decisions/0174-record-what-each-import-and-reconcile-wrote-to-ynab.md), [#177](decisions/0177-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md) |
| [161](decisions/0161-a-check-s-row-lists-are-matched-again-against-ynab-when-read.md) | A check's row lists are matched again against YNAB when read | 2026-12-21 | Amended by [#177](decisions/0177-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md) |
| [163](decisions/0163-a-card-is-reconciled-against-its-bill-not-its-cleared-balance.md) | A card is reconciled against its bill, not its cleared balance | 2026-12-21 | Amended by [#164](decisions/0164-a-card-is-reconciled-up-to-its-bill-after-its-payment-is-cleared.md), [#177](decisions/0177-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md), [#178](decisions/0178-a-sync-saves-the-balance-or-bill-that-a-reconcile-needs.md) |
| [164](decisions/0164-a-card-is-reconciled-up-to-its-bill-after-its-payment-is-cleared.md) | A card is reconciled up to its bill, after its payment is cleared | 2026-12-22 | Amended by [#177](decisions/0177-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md) |
| [168](decisions/0168-a-balance-check-is-reused-for-a-day-until-a-person-checks-again.md) | A balance check is reused for a day until a person checks again | 2026-12-22 | Amended by [#178](decisions/0178-a-sync-saves-the-balance-or-bill-that-a-reconcile-needs.md) |
| [177](decisions/0177-a-card-s-check-is-compared-again-with-ynab-when-read-and-reconciled.md) | A card's check is compared again with YNAB when read and reconciled | 2026-12-23 | Amended by [#178](decisions/0178-a-sync-saves-the-balance-or-bill-that-a-reconcile-needs.md) |
| [178](decisions/0178-a-sync-saves-the-balance-or-bill-that-a-reconcile-needs.md) | A sync saves the balance or bill that a reconcile needs | 2026-12-23 | Active |

### Providers and patches

| # | Decision | Date | Status |
|---|---|---|---|
| [12](decisions/0012-use-a-phone-call-otp-for-onezero-sign-in.md) | Use a phone-call OTP for OneZero sign-in | 2026-02-08 | Active |
| [21](decisions/0021-run-hapoalim-sync-in-app-with-a-visible-browser.md) | Run Hapoalim sync in-app with a visible browser | 2026-07-25 | Amended by [#79](decisions/0079-wait-out-a-cloudflare-challenge-and-run-isracard-in-a-visible-browser.md), [#84](decisions/0084-kill-the-browsers-own-process-group-when-the-sync-worker.md) |
| [22](decisions/0022-refresh-an-expired-onezero-token-inside-the-app.md) | Refresh an expired OneZero token inside the app | 2026-07-25 | Amended by [#66](decisions/0066-treat-a-onezero-token-as-single-use-one-window-and-a-freshness-gate.md), [#89](decisions/0089-keep-the-app-captured-onezero-phone-when-the-note-is-rebuilt.md) |
| [46](decisions/0046-carry-the-unreleased-onezero-mtls-fix-as-a-patch-hunk.md) | Carry the unreleased OneZero mTLS fix as a patch hunk | 2026-09-27 | Amended by [#87](decisions/0087-present-onezero-s-rotated-certificate-android-tls-fingerprint-and-user-agent.md), [#119](decisions/0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md) |
| [61](decisions/0061-carry-scraper-fixes-as-a-patch-on-the-published-library.md) | Carry scraper fixes as a patch on the published library | 2026-02-16 | Amended by [#93](decisions/0093-a-changed-patch-invalidates-the-web-build-cache.md), [#97](decisions/0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md) |
| [66](decisions/0066-treat-a-onezero-token-as-single-use-one-window-and-a-freshness-gate.md) | Treat a OneZero token as single-use: one window and a freshness gate | 2026-10-01 | Superseded by [#94](decisions/0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md) |
| [79](decisions/0079-wait-out-a-cloudflare-challenge-and-run-isracard-in-a-visible-browser.md) | Wait out a Cloudflare challenge, and run Isracard in a visible browser | 2026-10-16 | Active |
| [87](decisions/0087-present-onezero-s-rotated-certificate-android-tls-fingerprint-and-user-agent.md) | Present OneZero's rotated certificate, Android TLS fingerprint and User-Agent | 2026-11-14 | Amended by [#94](decisions/0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md), [#119](decisions/0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md) |
| [93](decisions/0093-a-changed-patch-invalidates-the-web-build-cache.md) | A changed patch invalidates the web build cache | 2026-11-14 | Amended by [#140](decisions/0140-the-launcher-says-when-the-running-app-or-install-lags-the-checkout.md) |
| [94](decisions/0094-store-and-reuse-onezero-s-long-lived-idtoken-not-the-single-use-otp-token.md) | Store and reuse OneZero's long-lived idToken, not the single-use OTP token | 2026-11-14 | Amended by [#100](decisions/0100-accept-onezero-s-one-phone-sign-in-per-account-and-say-so.md), [#162](decisions/0162-keep-onezero-s-token-in-its-own-1password-item.md) |
| [96](decisions/0096-retry-a-rejected-cal-sign-in-once-when-its-last-sign-in-succeeded.md) | Retry a rejected Cal sign-in once when its last sign-in succeeded | 2026-11-15 | Amended by [#106](decisions/0106-retry-a-cal-dashboard-that-never-loaded-and-say-so.md) |
| [97](decisions/0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md) | Move the scraper to 6.13.0 and skip Isracard/Amex card balances | 2026-11-15 | Amended by [#159](decisions/0159-move-the-scraper-to-6-13-3-with-the-patch-unchanged.md), [#163](decisions/0163-a-card-is-reconciled-against-its-bill-not-its-cleared-balance.md) |
| [100](decisions/0100-accept-onezero-s-one-phone-sign-in-per-account-and-say-so.md) | Accept OneZero's one phone sign-in per account, and say so | 2026-11-15 | Active |
| [106](decisions/0106-retry-a-cal-dashboard-that-never-loaded-and-say-so.md) | Retry a Cal dashboard that never loaded, and say so | 2026-11-16 | Active |
| [119](decisions/0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md) | Load OneZero's client certificate from a local file, not the patch | 2026-11-27 | Amended by [#122](decisions/0122-config-errors-name-the-file-the-place-and-the-fix.md), [#130](decisions/0130-bound-op-save-the-note-crash-safely-allow-list-worker-variables-flag-readable-keys.md) |
| [147](decisions/0147-the-app-syncs-six-providers-amex-first-class-any-other-is-a-config-error.md) | The app syncs six providers, Amex first-class; any other is a config error | 2026-11-29 | Active |
| [159](decisions/0159-move-the-scraper-to-6-13-3-with-the-patch-unchanged.md) | Move the scraper to 6.13.3 with the patch unchanged | 2026-12-21 | Active |
| [167](decisions/0167-say-what-isracard-answered-when-its-first-sign-in-step-fails.md) | Say what Isracard answered when its first sign-in step fails | 2026-12-22 | Active |

### CI and process

| # | Decision | Date | Status |
|---|---|---|---|
| [26](decisions/0026-run-the-e2e-suite-in-ci-on-pull-requests-against-next.md) | Run the e2e suite in CI on pull requests against next dev | 2026-09-01 | Amended by [#95](decisions/0095-start-every-ci-job-at-once-and-cut-the-test.md) |
| [27](decisions/0027-use-one-eslint-flat-config-for-the-monorepo-and-keep.md) | Use one ESLint flat config for the monorepo and keep Prettier | 2026-09-02 | Amended by [#38](decisions/0038-use-one-root-typecheck-program-treat-a-slow-port-as-taken.md) |
| [28](decisions/0028-merge-dependabot-bumps-as-one-change-pin-and-hold-back.md) | Merge Dependabot bumps as one change; pin and hold back the scraper | 2026-09-02 | Amended by [#97](decisions/0097-move-the-scraper-to-6-13-0-and-skip-isracard-amex.md), [#117](decisions/0117-move-to-next-js-16-on-webpack-the-request-guard-becomes-a-proxy.md), [#120](decisions/0120-accept-the-advisories-that-only-an-upstream-release-clears.md) |
| [30](decisions/0030-cut-ci-cost-on-the-review-workflow-do-not-path-gate.md) | Cut CI cost on the review workflow; do not path-gate tests | 2026-09-02 | Amended by [#51](decisions/0051-run-the-plugin-review-on-opus-and-add-a-broad-review.md), [#112](decisions/0112-make-the-workflows-fit-for-a-public-repository.md), [#165](decisions/0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md) |
| [38](decisions/0038-use-one-root-typecheck-program-treat-a-slow-port-as-taken.md) | Use one root typecheck program; treat a slow port as taken | 2026-09-04 | Active |
| [39](decisions/0039-align-the-automated-code-review-with-the-actions.md) | Align the automated code review with the action's official example | 2026-09-04 | Amended by [#41](decisions/0041-cap-the-mention-workflow-deny-risky-tools-keep-its-permissions-read-only.md), [#45](decisions/0045-post-review-summaries-through-a-stdin-heredoc-do-not-reset-the-config.md), [#49](decisions/0049-run-the-reviews-subagents-in-the-foreground.md), [#51](decisions/0051-run-the-plugin-review-on-opus-and-add-a-broad-review.md), [#112](decisions/0112-make-the-workflows-fit-for-a-public-repository.md) |
| [41](decisions/0041-cap-the-mention-workflow-deny-risky-tools-keep-its-permissions-read-only.md) | Cap the mention workflow, deny risky tools, keep its permissions read-only | 2026-09-25 | Superseded by [#112](decisions/0112-make-the-workflows-fit-for-a-public-repository.md) |
| [45](decisions/0045-post-review-summaries-through-a-stdin-heredoc-do-not-reset-the-config.md) | Post review summaries through a stdin heredoc; do not reset the config | 2026-09-27 | Amended by [#49](decisions/0049-run-the-reviews-subagents-in-the-foreground.md), [#51](decisions/0051-run-the-plugin-review-on-opus-and-add-a-broad-review.md), [#112](decisions/0112-make-the-workflows-fit-for-a-public-repository.md) |
| [49](decisions/0049-run-the-reviews-subagents-in-the-foreground.md) | Run the review's subagents in the foreground | 2026-09-30 | Amended by [#112](decisions/0112-make-the-workflows-fit-for-a-public-repository.md) |
| [51](decisions/0051-run-the-plugin-review-on-opus-and-add-a-broad-review.md) | Run the plugin review on Opus and add a broad review | 2026-10-02 | Amended by [#169](decisions/0169-the-broad-review-checks-this-project-s-risks-not-a-generic-list.md) |
| [75](decisions/0075-enforce-process-file-write-and-route-body-rules.md) | Enforce process, file-write and route-body rules mechanically; one budget-id reader | 2026-10-06 | Amended by [#92](decisions/0092-config-examples-are-templates-only-the-live-files-are-read.md) |
| [77](decisions/0077-gate-docs-only-changes-guard-the-ci-workflow-itself-and-enforce-the-coverage-ratchet.md) | Gate docs-only changes, guard the CI workflow itself, and enforce the coverage ratchet | 2026-10-06 | Amended by [#95](decisions/0095-start-every-ci-job-at-once-and-cut-the-test.md), [#98](decisions/0098-run-ci-on-every-change-and-drop-the-docs-only.md) |
| [78](decisions/0078-run-the-e2e-suite-on-its-own-project-root-and-refuse-a-server-that-is-not-its-own.md) | Run the e2e suite on its own project root, and refuse a server that is not its own | 2026-10-06 | Amended by [#129](decisions/0129-demo-mode-runs-the-real-app-on-invented-data-behind-one-switch.md) |
| [95](decisions/0095-start-every-ci-job-at-once-and-cut-the-test.md) | Start every CI job at once and cut the test runners' overhead | 2026-11-14 | Amended by [#98](decisions/0098-run-ci-on-every-change-and-drop-the-docs-only.md), [#138](decisions/0138-run-the-unit-suites-on-macos-in-ci-too-and-turn-next-telemetry-off-in-every-launcher-build.md), [#165](decisions/0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md), [#171](decisions/0171-run-ci-on-linux-only.md) |
| [98](decisions/0098-run-ci-on-every-change-and-drop-the-docs-only.md) | Run CI on every change and drop the docs-only workflow | 2026-11-15 | Amended by [#165](decisions/0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md), [#166](decisions/0166-run-ci-on-pull-requests-only-not-after-a-merge.md) |
| [107](decisions/0107-no-personal-data-anywhere-invented-values-replace-real-rows.md) | No personal data anywhere; invented values replace real rows | 2026-11-27 | Amended by [#118](decisions/0118-scrub-the-old-records-once-for-publication-and-guard-the-docs.md), [#121](decisions/0121-code-and-tests-drop-household-payees-and-co-brand-card-names.md), [#139](decisions/0139-name-the-copyright-holder-and-offer-a-commercial-licence-beside-agpl-3-0-only.md) |
| [108](decisions/0108-scan-the-tree-for-secrets-in-ci-with-a-pinned-gitleaks.md) | Scan the tree for secrets in CI with a pinned gitleaks | 2026-11-27 | Amended by [#119](decisions/0119-load-onezero-s-client-certificate-from-a-local-file-not-the-patch.md) |
| [109](decisions/0109-license-the-project-agpl-3-0-only-the-scraper-patch-stays-mit.md) | License the project AGPL-3.0-only; the scraper patch stays MIT | 2026-11-27 | Amended by [#139](decisions/0139-name-the-copyright-holder-and-offer-a-commercial-licence-beside-agpl-3-0-only.md), [#1081](decisions/1081-only-the-review-mcp-server-ships-as-an-npm-package.md) |
| [111](decisions/0111-internal-tooling-and-plans-are-removed-from-the-tree-before-publication.md) | Internal tooling and plans are removed from the tree before publication | 2026-11-27 | Amended by [#142](decisions/0142-curate-the-process-material-and-confine-private-references-to-decision-records.md) |
| [112](decisions/0112-make-the-workflows-fit-for-a-public-repository.md) | Make the workflows fit for a public repository | 2026-11-27 | Amended by [#142](decisions/0142-curate-the-process-material-and-confine-private-references-to-decision-records.md) |
| [113](decisions/0113-an-opt-in-local-guard-keeps-sensitive-text-from-a-plain-push.md) | An opt-in local guard keeps sensitive text from a plain push | 2026-11-27 | Active |
| [115](decisions/0115-publish-a-security-policy-and-scan-with-codeql-once-public.md) | Publish a security policy and scan with CodeQL once public | 2026-11-27 | Active |
| [120](decisions/0120-accept-the-advisories-that-only-an-upstream-release-clears.md) | Accept the advisories that only an upstream release clears, and record each | 2026-11-27 | Active |
| [121](decisions/0121-code-and-tests-drop-household-payees-and-co-brand-card-names.md) | Code and tests drop household payees and co-brand card names | 2026-11-27 | Active |
| [138](decisions/0138-run-the-unit-suites-on-macos-in-ci-too-and-turn-next-telemetry-off-in-every-launcher-build.md) | Run the unit suites on macOS in CI too, and turn Next telemetry off in every launcher build | 2026-11-29 | Amended by [#146](decisions/0146-ci-also-runs-the-unit-suites-on-node-22-and-builds-and-boots-the-mcp-servers-on-macos.md), [#165](decisions/0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md), [#171](decisions/0171-run-ci-on-linux-only.md) |
| [139](decisions/0139-name-the-copyright-holder-and-offer-a-commercial-licence-beside-agpl-3-0-only.md) | Name the copyright holder and offer a commercial licence beside AGPL-3.0-only | 2026-11-29 | Active |
| [146](decisions/0146-ci-also-runs-the-unit-suites-on-node-22-and-builds-and-boots-the-mcp-servers-on-macos.md) | CI also runs the unit suites on Node 22 and builds and boots the MCP servers on macOS | 2026-11-29 | Amended by [#165](decisions/0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md), [#171](decisions/0171-run-ci-on-linux-only.md) |
| [160](decisions/0160-group-codeql-s-bumps-and-commit-the-dependabot-triage-config.md) | Group CodeQL's bumps and commit the Dependabot triage config | 2026-12-21 | Active |
| [165](decisions/0165-skip-the-heavy-ci-jobs-when-a-pull-request-changes-only-documents.md) | Skip the heavy CI jobs when a pull request changes only documents | 2026-12-22 | Amended by [#166](decisions/0166-run-ci-on-pull-requests-only-not-after-a-merge.md), [#171](decisions/0171-run-ci-on-linux-only.md) |
| [166](decisions/0166-run-ci-on-pull-requests-only-not-after-a-merge.md) | Run CI on pull requests only, not after a merge | 2026-12-22 | Active |
| [169](decisions/0169-the-broad-review-checks-this-project-s-risks-not-a-generic-list.md) | The broad review checks this project's risks, not a generic list | 2026-12-22 | Active |
| [171](decisions/0171-run-ci-on-linux-only.md) | Run CI on Linux only | 2026-12-22 | Active |
| [179](decisions/0179-review-md-says-how-to-review-and-holds-no-rule.md) | REVIEW.md says how to review and holds no rule | 2026-12-24 | Active |
| [183](decisions/0183-a-new-decision-takes-its-number-from-its-ticket.md) | A new decision takes its number from its ticket | 2026-12-24 | Active |
| [1081](decisions/1081-only-the-review-mcp-server-ships-as-an-npm-package.md) | Only the review MCP server ships as an npm package | 2026-12-24 | Active |

### Documentation

| # | Decision | Date | Status |
|---|---|---|---|
| [42](decisions/0042-instruction-file-trim-is-a-script-enforced-skill-sourced.md) | Instruction-file trim is a script-enforced skill sourced from this repo | 2026-09-27 | Superseded by [#111](decisions/0111-internal-tooling-and-plans-are-removed-from-the-tree-before-publication.md) |
| [50](decisions/0050-keep-one-line-rules-in-claude-md-and-move-detail-to-on-demand-docs.md) | Keep one-line rules in CLAUDE.md and move detail to on-demand docs | 2026-10-01 | Active |
| [67](decisions/0067-keep-one-file-per-decision-and-guard-the-docs-with-a-test.md) | Keep one file per decision, and guard the docs with a test | 2026-10-05 | Amended by [#118](decisions/0118-scrub-the-old-records-once-for-publication-and-guard-the-docs.md) |
| [110](decisions/0110-take-contributions-under-agpl-with-a-relicensing-grant.md) | Take contributions under AGPL with a relicensing grant, and publish a disclaimer | 2026-11-27 | Amended by [#139](decisions/0139-name-the-copyright-holder-and-offer-a-commercial-licence-beside-agpl-3-0-only.md) |
| [114](decisions/0114-docs-state-the-code-defaults-and-label-deployment-names-as-examples.md) | Docs state the code defaults and label deployment names as examples | 2026-11-27 | Amended by [#143](decisions/0143-agents-get-an-llms-txt-per-client-mcp-snippets-and-a-demo-walkthrough.md) |
| [116](decisions/0116-status-becomes-a-current-state-page-the-dated-log-leaves-the-tree.md) | STATUS becomes a current-state page; the dated log leaves the tree | 2026-11-27 | Active |
| [118](decisions/0118-scrub-the-old-records-once-for-publication-and-guard-the-docs.md) | Scrub the old records once for publication, and guard the docs | 2026-11-27 | Amended by [#142](decisions/0142-curate-the-process-material-and-confine-private-references-to-decision-records.md) |
| [127](decisions/0127-describe-the-api-routes-in-openapi-held-equal-to-the-route-files.md) | Describe the API routes in OpenAPI, held equal to the route files | 2026-11-27 | Active |
| [142](decisions/0142-curate-the-process-material-and-confine-private-references-to-decision-records.md) | Curate the process material and confine private references to decision records | 2026-11-29 | Amended by [#143](decisions/0143-agents-get-an-llms-txt-per-client-mcp-snippets-and-a-demo-walkthrough.md), [#150](decisions/0150-agents-md-is-the-rule-file-and-the-reference-docs-describe-the-present.md) |
| [143](decisions/0143-agents-get-an-llms-txt-per-client-mcp-snippets-and-a-demo-walkthrough.md) | Agents get an llms.txt, per-client MCP snippets and a demo walkthrough | 2026-11-29 | Amended by [#1081](decisions/1081-only-the-review-mcp-server-ships-as-an-npm-package.md) |
| [144](decisions/0144-the-readme-opens-on-a-scripted-recording-one-version-is-stated-everywhere.md) | The README opens on a scripted recording; one version is stated everywhere | 2026-11-29 | Amended by [#145](decisions/0145-a-plain-npm-install-downloads-no-chrome-a-missing-one-is-explained.md) |
| [145](decisions/0145-a-plain-npm-install-downloads-no-chrome-a-missing-one-is-explained.md) | A plain npm install downloads no Chrome; a missing one is explained | 2026-11-29 | Active |
| [150](decisions/0150-agents-md-is-the-rule-file-and-the-reference-docs-describe-the-present.md) | AGENTS.md is the rule file and the reference docs describe the present | 2026-11-29 | Active |
