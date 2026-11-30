# 70. Reserve every exact import-id match before any weaker tier runs

- **Status:** Active
- **Date:** 2026-10-06
- **Area:** Sync and matching

**Context.** `matchTransactions` (`src/sync/matcher.ts`) walked the fetched bank rows once and tried its first four tiers per row: exact import id, the ledger, a settled YNAB row at the same amount within a day, then a pending one. The date-and-amount tiers never asked whether the YNAB row they were about to take carried the exact import id of another fetched row that had not had its turn yet.

So the result depended on the order the provider returned its rows. Take two charges of the same amount, a day apart or on the same day with different references. Y was imported on an earlier sync, so YNAB holds a settled row with Y's import id. X is new. When X came first in the list:

1. X had no id match, found Y's YNAB row by date and amount, and was classified as already matched.
2. Y found its id already claimed, matched nothing else and was offered as new.
3. On import YNAB refused Y as a duplicate import id, and the row was marked skipped.
4. X, a real charge, never reached YNAB.

With Y first, everything was right. The 2026-10-06 quality review found this by reading the code (YNA-158). It was not observed on live data. Repeated same-amount charges are common (a fare, a coffee, a parking fee), and providers do not promise an order.

The same class had been fixed twice in this function already, each time by making the weaker claim wait: the old-format id accepted on date alone, and the restated-amount tier (both in [#40](0040-make-the-import-id-identify-a-transaction-by-adding-date.md), tightened for same-reference siblings in [#43](0043-record-the-bank-amount-in-ledger-entries-clear.md)). Both fixes were local to their tier.

**Decision.** An exact import id is the strongest claim a bank row can make, so every such claim is settled before any row reaches a weaker tier.

- A pre-pass walks all fetched rows in input order. For each, it looks up the YNAB row carrying that row's exact id, the same lookup tier 1 used, and reserves it: the YNAB row is marked claimed and the pair is remembered by the bank row's position in the input.
- The main loop is otherwise unchanged. At a row's turn, tier 1 uses the reserved pair. The match is still recorded at that point, so the order of the result lists is the same as before for every input the bug did not touch.
- The old-format id tier, the ledger tier and every second-pass tier are as they were.

**Alternatives considered.**
- Give the date-and-amount tiers a guard: skip a YNAB row whose import id belongs to any fetched row. Rejected: it fixes the two tiers found today and leaves the next tier added to rediscover the problem. Reserving up front protects every weaker tier, including ones not written yet.
- Sort the fetched rows so that rows with an id match come first. Rejected: it changes the order of the result lists, and row ids in a session are assigned from that order.
- Reserve old-format ids in the pre-pass too. Not done: an old-format id names a counterparty, not a transaction, which is why [#40](0040-make-the-import-id-identify-a-transaction-by-adding-date.md) lets it claim only with a matching amount, and only on date alone once every exact claimant has gone. Reserving it early would bring back the wrong-row claims that decision removed. Such ids also stopped being written on 2026-09-10 and are ageing out of every lookback window.

**Consequences.**
- For the cases above, the pairing no longer depends on fetch order. A test runs every permutation of the fetched rows and expects one answer.
- A weaker tier can now only take a YNAB row that no fetched bank row owns by exact id. One side effect: a row matching by old-format id can no longer take a YNAB row whose exact id belongs to a later row. That is the intended direction.
- Two bank rows carrying the same exact id still take one YNAB row once, first come first, as before.
- The reservation is kept by position, not by row object. An adversarial review ran 60,000 random inputs through the old and the new matcher: every difference was a row getting back the YNAB row that carries its own id. The one regression it found was the same row object passed twice, which an object-keyed reservation claimed twice; keying by position removed it.
- If a YNAB row were both ledger-settled with one bank row and carrying another bank row's exact id, the exact id now wins. That state should not exist: the ledger records pending rows, which have no import id, and YNAB cannot add one later.
- When adding or changing a tier, ask what happens if the rows arrive in the other order, and add a permutation test. The tier loop is per row, so any tier that claims on weaker evidence than a tier above it can beat that stronger tier for a later row unless the stronger claims are settled first.
