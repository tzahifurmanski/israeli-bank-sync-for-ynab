# 69. Never write a new store over one that could not be loaded

- **Status:** Amended by [#134](0134-review-shows-failed-captures-and-closes-finished-sessions-open-read-only.md)
- **Date:** 2026-10-05
- **Area:** Sync and matching
- **Amends:** [#18](0018-persist-learned-payee-renames-and-apply-them-first.md), [#57](0057-remember-reconciled-rows-in-a-ledger-instead-of-marking.md)
- **Since then:** The browser now says it too ([#134](0134-review-shows-failed-captures-and-closes-finished-sessions-open-read-only.md)): the import and close answers carry `storeNotices` for a failed capture and for a file set aside or copied (the copy named from the project root), and the review screens and the dashboard show them until dismissed.

**Context.** Two files hold things the app has learned and cannot get back from YNAB: the decisions ledger (`data/sync-decisions.json`) and the learned payee aliases (`config/payee-aliases.json`). Each is one JSON document, read whole and rewritten whole, and both are gitignored. A review on 2026-10-05 (YNA-123) found four ways to lose one, in whole or in part:

- **A file that could not be loaded was treated as an empty store, and the next write put that empty store over it.** The ledger loader returned an empty store when the file was unreadable, was not JSON, had the wrong shape or came from another schema version. The alias loader did the same. Both were written that way on purpose, so a broken file would never block a sync. But the capture path used the same loaders, so one typo in a hand edit, one transient read error or one schema change cost the whole file. Since [#47](0047-skip-means-ignore-skipped-rows-are-recorded-hidden-and-restorable.md) the ledger holds ignores, which exist nowhere else.
- **A file that loaded in part lost the rest, silently.** A valid ledger with one damaged entry, or with the `ignored` key mistyped, loaded without that part. The next write persisted the ledger without it and said nothing.
- **There was no other copy.** Nothing backed either file up.
- **The write lock was one lock per route under `next dev`.** Each store created its lock at module level. `next dev` compiles every route into its own module graph, so the import route and the close route each had their own lock and could both read the ledger before either wrote. Whether a production build shares the module was not established.

**Decision.**
1. **Two doors, and no third.** A store file is reached through `src/sync/store-file.ts` only. `lookAtStoreFile` is for a reader (the sync worker): it never throws, never touches the file, and a file it cannot use costs that one run the store, with a message. `updateStoreFile` is for a writer: it loads the file, hands the store to the caller's `update` function and writes the result. Nothing exports a plain "write", so a store that came from the look-only loader cannot be written back. The ledger and the aliases each wrap the two: `loadDecisionStore` and `updateDecisionStore`, `loadAliasStore` and `updateLiveAliasStore`.
2. **A file that is there and cannot be read stops the update.** It throws before the caller's function runs. Nothing is written and the file stays exactly where it is. It may be perfectly good and the failure may pass.
3. **A file that is not a usable store is moved aside before the new one is written.** Not JSON, the wrong shape or another schema version: the file is renamed, unchanged, to `backups/<name>.set-aside-<time>.json` beside it, and a message names the copy. For a real schema change this is the intended migration, with the old file kept. If it cannot be moved, the update fails and nothing is written.
4. **A usable file that would lose something is copied first.** When the store drops part of the document (a malformed entry, a field on an entry that this build does not keep, a key it does not know), the file is copied to `backups/<name>.before-drop-<time>.json` before the write, and a message names the part and the copy.
5. **Nothing is touched unless something is written.** When the update function returns the store it was given, there is no write, no move and no copy.
6. **The first write of a day keeps the file as it stood.** Before it, the file is copied to `backups/<name>.<YYYY-MM-DD>.json`, by the Israel calendar. Today's and the 13 newest others are kept.
7. **One lock per store for the whole process.** `sharedWriteLock(name)` keeps the lock on `globalThis`, as the session locks and the job registry already do. The lock factory itself is no longer exported, so a store cannot take a lock of its own by mistake.

**Alternatives considered.**
- A second, safe loader beside the old one, with a rule that writers must use it. That was the first version of this change. Rejected in review: a rule in a document is what failed here in the first place. With one function owning load and write, the wrong pairing cannot be written.
- Back up on every write and keep the last N. Rejected: an import across several sessions writes the ledger once per session, so a burst would push every good copy out within seconds. One snapshot a day cannot be flushed by a burst.
- Copy an unusable file instead of moving it. Rejected: if the write that follows fails, the bad file is still in place and is copied again on the next attempt. After a move there is nothing at the path to overwrite.
- Move an unreadable file aside too. Rejected: a rename works on a file that cannot be read, so a transient read error would turn a good ledger into a set-aside copy and start a new, empty one.
- Throw from the reader as well. Rejected: [#57](0057-remember-reconciled-rows-in-a-ledger-instead-of-marking.md) made the ledger optional on purpose. A broken ledger costs repeated offers, and a sync that refuses to run costs more.
- Migrate an older schema instead of setting it aside. Not changed here: the reason an older ledger is dropped is in [#40](0040-make-the-import-id-identify-a-transaction-by-adding-date.md), and it still holds. The difference is that the old file is now kept.
- Keep snapshots for a number of calendar days. Rejected: after two idle weeks there would be none. Counting the days that had a write keeps the last 14 states however old they are.
- Back up the hand-edited config files too (`accounts.json`, the rules files). Out of scope: the app never writes them.

**Consequences.**
- `data/backups/` and `config/backups/` appear the first time each store is rewritten. Both are gitignored. The directory and every file in it are owner-only, like the stores.
- **What a dated snapshot holds.** `<name>.<D>.json` is the file as it stood before the first write on day D. So it is the state at the end of the last day before D that had a write. What was recorded on D itself, and since, is only in the live file. One exception: when the file was set aside earlier on day D, the next write that day finds no file to snapshot, and D's snapshot is taken by the write after that, from the new file. The set-aside copy is the old state on such a day.
- **Restoring.** Stop the app first, because it rewrites the whole file.
  - To go back to before day D, copy `<name>.<D>.json` over the live file. Everything recorded on D and after is lost; rows from those days are offered again and can be decided again.
  - To recover a set-aside file, repair the copy, add to it the entries the new live file has gained since, and put it in place of the live file. Putting it back without them discards them. An older-schema ledger cannot be put back at all: this build would set it aside again. Its rows are offered once more and recorded under the current schema.
  - To recover a dropped part, take it from the `before-drop` copy, fix it, and add it to the live file.
- When a file is set aside or copied, the import or the close still succeeds, and the terminal running the app names the copy. Nothing in the browser says so yet (YNA-156).
- When a ledger cannot be read, the capture fails. An import logs it and still reports success, as it already did for any capture failure. Finishing a review reports `captureFailed`, and un-ignoring a row reports an error. A lasting read error therefore fails every capture until it is fixed, visibly only on the terminal (YNA-156).
- A snapshot that cannot be taken is logged and does not stop the write. A file that cannot be moved or copied aside does stop it.
- An alias whose value is not text is now left out when the file is loaded. It used to crash the worker.
- A capture with nothing to record no longer rewrites the ledger.
- **Adding a third store** means: wrap the two doors with its own validator, give it a name for `sharedWriteLock`, add its `backups/` directory to `.gitignore`, and name the file and that directory in `LIVE_PATHS` in `src/ci/docs-guards.test.ts` if the architecture doc mentions them.
- The tests that keep this true:
  - `src/sync/store-file.test.ts`, for both doors: each outcome of a load, the move, the copy, the refusal, the untouched file when nothing is written, and the daily snapshot with its pruning.
  - `src/sync/sync-decisions-io.test.ts` and `src/sync/payee-aliases.test.ts`, for each kind of unusable or partly usable file, looked at and written over.
  - `web/src/lib/sync-decisions-store.test.ts` and `web/src/lib/payee-aliases-store.test.ts`, for the real writers, for a real permission error, and for two copies of the store module writing at once.
  - `web/src/lib/write-lock.test.ts`, for the shared lock.
  - `web/src/scenarios/ledger-durability.scenario.test.ts`: a hand-edited, invalid ledger survives a real sync, review and import.
