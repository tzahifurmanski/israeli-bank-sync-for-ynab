# 104. A pending charge's reconciliation releases its row once the charge posts

- **Status:** Amended by [#1088](1088-keep-succeeded-windows-on-partial-sync-and-retry-missing-ones.md)
- **Date:** 2026-11-15
- **Area:** Sync and matching
- **Amends:** [#57](0057-remember-reconciled-rows-in-a-ledger-instead-of-marking.md)
- **Since then:** [#1088](1088-keep-succeeded-windows-on-partial-sync-and-retry-missing-ones.md) restricts the release of fallback-keyed owners to dates inside `fetchedWindows` on a partial or `windows`-limited sync so an unfetched window never releases a ledger owner.

**Context.** A Visa Cal card kept offering the same −₪1,400 row on every sync. It had been reviewed, approved and imported, and it was in YNAB, a day off.

The session files showed this sequence:

1. A first sync. Cal still listed the charge as pending: no identifier, dated that day, with a long description. The row was new and was imported. A row without an identifier gets no import id.
2. A later sync the same day. The YNAB row read uncleared with no import id, so the same pending bank row was offered as a pending update. The pending update was approved. The ledger recorded the reconciliation under the fallback key `<date>|-1400|<description>`, because the bank row had no identifier.
3. A sync a few minutes later. Cal had posted the charge as a new row: an identifier, a date a day earlier, a shorter description. Its key, `<identifier>|<date>`, was not in the ledger. The ledger still said the YNAB row belonged to the fallback key. `isSettledWithOther` read that as "another bank row owns it", and every tier from the cleared tier down refused the row. The posted row was offered as new.
4. The row was imported. YNAB matched the import into the same YNAB row (the link icon) and left the visible row without an import id, so nothing changed for the next sync.
5. The next sync, and every sync after it: the same as step 3.

The reservation exists so that no other bank row can take a reconciled YNAB row while its owner is still around ([#57](0057-remember-reconciled-rows-in-a-ledger-instead-of-marking.md), [#43](0043-record-the-bank-amount-in-ledger-entries-clear.md)). Here the owner could never come back: a card company re-issues a pending charge as a new row when it posts it. The live ledger holds 128 reconciliations and this was its only fallback-keyed one.

**Decision.**
1. `isSettledWithOther` takes the keys of the current fetch (`fetchedKeys`, required). It still answers true for an owner that is in the fetch, and for an owner keyed by its identifier whether or not it is in the fetch.
2. An owner with a fallback key (`isFallbackKey`: `providerKey`'s `{date}|{amount}|{description}` form, a row the bank gave no identifier) that is missing from the fetch no longer reserves its YNAB row. The tiers' own checks (exact amount, date window, cleared or pending) decide who gets it. In the incident, the cleared tier matches the posted row (11-14 against 11-15).
3. `isFallbackKey` reads the key's shape, a date, then a plain number. The ledger stores only the key. A round-trip test against `providerKey` pins it, including an identifier shaped like a date.
4. The matcher passes its per-key count map (`keyCounts`) at all six call sites.

**Alternatives considered.**
- Release any owner that is missing from the fetch. Not chosen: an owner with an identifier may only have aged out of the fetch window, and a different charge must not take its row. The test "never lets a DIFFERENT bank transaction claim an already-settled YNAB row" pins that.
- Have the posted row take over the ledger entry: rewrite its key to the posted row's. Not chosen: nothing ties the two rows together except the amount and date the tiers already compare. The cleared tier matches the row on every later sync without an entry.
- Record a "provisional" flag on new entries. Not chosen: the live entry has no such flag, so the incident would still need the shape check.
- Stop recording reconciliations for rows with no identifier. Not chosen: the ledger is what stops a still-pending row from being re-offered on every sync while it stays pending.

**Consequences.**
- When a pending charge that was reconciled posts, it is matched to its YNAB row if that row is cleared and within a day. If the row is uncleared, for example a split or locked row, it is offered once as a pending update. Approving it records the posted key.
- "Missing from the fetch" means missing from every window together. `runAccountSync` matches all windows' rows in one call, and a test in `run-account-sync.test.ts` pins that: an owner in a later window keeps its row against a lookalike from an earlier one. Matching one window at a time would break this rule.
- If the bank leaves a still-pending row out of one sync, its row is released for that sync. A different charge with the same amount within a day can then be matched to it, and is not offered. When the pending row comes back, it reclaims the row, and that charge is offered on the next sync. It is delayed by one sync, never lost.
- Before this, the stuck row could become a real duplicate. YNAB merges an import into a row only if that row has no import id. When it does not merge, the import creates a second row.
- A Hapoalim row with no identifier keeps its fallback key while it posts. Once it ages out of the fetch window, a different charge with the same amount, dated within a day of it at the start of the window, can take its YNAB row. The cleared tier already allows this for every row matched by import id, so this adds no new kind of risk.
- An owner keyed by its identifier whose date changes when it posts (`{identifier}|{date}`) still holds its row. No such case has been seen. If one appears, the fix is to release an owner whose identifier matches the claiming row.
