- macOS: `npm run service -- install` starts the app when you log in and keeps it running in the
  background, on this machine only. It shows the launchd agent file and asks before writing it.
  `uninstall` removes it and `status` says how it is doing.
- Undo the last Approve or Ignore in review, including a bulk action, from its toast or with
  Cmd/Ctrl+Z. Undo reports how many rows it restored and how many it skipped after later edits.
- `logins` in `config/accounts.json` says where each login is in 1Password: its vault, its item and
  its field names, each optional. Logins can be in different vaults, and an item you already have
  works as it is. The bank MCP server and the fallback scripts follow it too.
- `npm run doctor` checks that every login is in its vault and has every required field, naming
  missing items or fields and how to add or map them under `logins`.
- `npm run logs` explains what happened: the last failures with what each code means and what to
  check, or everything about one sync, review session or server run. It only reads, and prints no
  transaction.
- The log says which version and configuration the app started with, when a run ended without
  stopping properly, and any error that nothing caught, which until now reached only the terminal.
- The log now holds every change you make in the app, every request it refused or failed, and
  errors in the page itself, which are recorded without their message because it could quote a
  transaction. A failure on the screen shows a short reference, and `npm run logs -- trace` with
  that reference shows what happened.
- The log now follows a sync or a balance check from your click to its end: each step of the sync,
  the bank's own error text when a sign-in fails, how the sync process ended if it stopped early,
  and each request to YNAB with its status and time. Cases that used to pass without a word are
  recorded too, such as a sign-in that lists no account. A review session records which matching
  rule tied each bank row to its YNAB transaction, and `npm run logs -- session` counts them.
- Every import now leaves a record of what it did: the transactions YNAB created and updated, and
  why each other row failed. `npm run logs -- session` lists the imports of a session. Reconciling,
  the OneZero phone code and saving to 1Password are recorded in the log too, with the cause when
  they fail.
- A sync now also saves each account's balance, or a card's bill, from the same sign-in. After you
  import, the dashboard compares it with YNAB and you can reconcile, with no "Check balances" and no
  second sign-in to the bank. While a sync's rows wait for review, the account says "Import its rows
  first", unless it is still reconciled, and its page links to the review. A sync that gets no
  balance keeps the one an earlier sync saved, and the page says that the later rows are not in it.
  The rows a sync puts in review are the same as before. "Check balances" stays for accounts with no
  balance from the last day, and "Check again" reads one anew. A card synced for a short period can
  show "Off by" when the sync did not reach the bill before this one; the account's page says so,
  and "Check again" compares them all.
- Balance check: results are kept for a day instead of an hour, so you can check once, leave and
  come back to work through the differences and reconcile. The dashboard says when the balances
  were checked and signs in only for accounts with no current result ("Check balances (2)");
  "Check again" there, and on each account's page, reads the balance anew.
- Balance check: Isracard, Amex and Visa Cal cards are now checked against their bill, the way
  you reconcile against a statement, instead of a balance that never matched. The chip names the
  bill ("Matches the 10 Jan bill", "Off by ₪X from the 10 Jan bill"), and its page lists the bills
  compared and counts the rows on a later bill and the card payments not cleared in YNAB. A card
  payment made from your bank stays uncleared on the card's side, so the page lists it under
  "Card payments to clear" with Mark cleared, and the bill matches once it counts. Reconcile
  locks the rows up to that bill, and those payments, after a confirm ("Reconcile 4 rows up to
  the 10 Jan bill? They lock in YNAB."); it is refused if a payment is still uncleared or the
  rows no longer add up to the bill. A second click does nothing more. "Reconcile all matching" lists a
  matching card by its bill, with how many rows it would lock, when it has no payment to clear. The demo gains two cards that
  reconcile by bill.
- YNAB's notice, once. YNAB's terms ask every program that uses its API to show that it is not
  officially supported by YNAB, and to have you acknowledge that before it works. The app now
  shows that notice the first time it starts, after 1Password, and works once you click
  "I understand"; until then nothing reaches YNAB. It asks again only if YNAB changes the text.
  The demo does not show it. The README's Disclaimer and SECURITY.md now also say what YNAB's API
  terms say about bank credentials, and what the app does with yours.
- Reconcile a matching account; mark a listed row uncleared or cleared. When an account's fresh
  check matches YNAB's cleared balance to the milliunit, a Reconcile button (and "Reconcile all
  matching" on the dashboard) marks its `cleared` YNAB rows `reconciled` after a confirm
  dialog, with no adjustment row. A listed row can be marked uncleared, or a done row cleared, so
  a balance can be made to match. The app never changes a `reconciled` row. The review MCP
  server's status tool now shows `reconciled`.
- Balance check: "Check balances" on the dashboard signs in once to each bank login that can report a balance, reads each
  provider's balance and a short window of rows, and shows whether it equals YNAB's cleared
  balance to the agora, with a chip per account and a read-only page listing the row
  differences. Nothing is written to YNAB, and an account with rows still waiting for review
  is not checked. Isracard and Amex give no balance yet, so they are left out. The review MCP server has a fourth,
  read-only tool, `review_reconcile_status`.
- Sync: an account that failed can be synced again from the sync screen once the sync is over.
  Its row has a Retry button, and "Retry failed (N)" retries several at once. Only those
  accounts sign in again; the others keep their results. A blocked bank, a configuration error
  and an expired OneZero code get no Retry: waiting, fixing the file or refreshing the code is
  the fix.
- On the review screen, hovering a row's bank or card badge shows the full name of the account
  the row came from, so rows from two cards of one provider can be told apart.
- Review: picking a category on a row now fills it into the other uncategorised rows of the same
  payee, as approving did; changing the pick moves those fills with it, and a category you set
  yourself is never replaced.
- Review: "Set category" in the selection bar gives every selected row one category at once.
  Transfers, splits and rows the category does not fit are skipped and counted; the rows stay
  selected, so Approve Selected can follow.
