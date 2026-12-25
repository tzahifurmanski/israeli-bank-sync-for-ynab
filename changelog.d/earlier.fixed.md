- The Sessions page with no sessions says to run a bank sync from the dashboard, and links to it.
  It used to say to run one from the CLI.
- "Cancel sync" says "Sync cancelled" only once the app has confirmed it. When the sync was already
  over, or the app did not answer, the message says that instead.
- When a sync cannot read the app's own files (the list of ignored rows, the learned payees, the
  results of earlier sign-ins), `npm run logs -- failures` now lists it. It used to be a line among
  the ordinary ones, or no line at all. A card row whose billing day cannot be read is counted in
  the log too, because a balance check cannot place it on a bill.
- Review: when your accounts cannot be loaded for the transfer picker, or a row that changed
  meanwhile cannot be shown as it is now, the screen says so. The picker just had no accounts, and
  the row kept its old values.
- If the record that you accepted YNAB's notice cannot be read, the log now says why the notice is
  shown again.
- If the app cannot read its folder of review sessions, it now says so. It used to show no
  sessions, as if every review were finished, and would have let you reconcile an account whose
  review was still waiting.
- Reconcile now stops when a single review session file cannot be read, and names the file. The app
  used to leave that file out and could reconcile an account whose review was still waiting in it.
  Repair the file, or move it out of `data/sessions`, and reconcile again.
- The log and the sync screen no longer repeat the piece of a file that Node quotes when the file is not valid JSON. Of
  a damaged session file, that piece could be a payee.
- Isracard and Amex: when the bank stops the sign-in at its first step, before the password is
  sent, the sync screen says so and what to try, instead of "unknown error during login". It also
  shows what the bank's answer looked like, so a repeat can be diagnosed.
- YNAB's notice: if the app does not answer while it checks the notice, or after
  "I understand", the screen now says it could not reach the app and offers "Try again" after
  15 seconds, instead of staying blank or leaving the button greyed out.
- Reconcile: an account with more than a year of history can be reconciled. The app summed
  only the rows YNAB lists by default, about the last year, so the total fell short of YNAB's
  cleared balance and Reconcile was refused with a message about the balance. It now reads the
  whole history, and that refusal says what it means.
- Balance check: rows you import after a check no longer stay listed as "At the bank, not in
  YNAB". The account page and "Reconcile all matching" now match the check's bank rows against
  YNAB as it is now, so the lists follow an import or a row you mark cleared or uncleared,
  without another bank sign-in.
- Balance check: a card checked by its bill now follows YNAB too. Rows you import or change after
  the check count toward the bill, and a new card payment shows up under "Card payments to clear",
  without another bank sign-in. A card you reconciled shows its next bill once that one matches,
  or "Off by" if a row of the reconciled bill changes. Reconcile refuses if the bill is not the
  one on screen, or if it would lock more rows than it said.
- Balance check: an account's page now reads only that account. After "Mark cleared" or "Mark
  uncleared" it used to read every other account's check again too, with the YNAB requests that takes.
- After an import from the review screen, the "All set!" step no longer disappears when the
  window regains focus, and leaving it returns to the dashboard as before.
- Rebuilding the credentials note (`npm run setup:credentials -- --force`) keeps the OneZero
  token that Refresh token saved, instead of replacing it with the older one in the per-item
  1Password entry. OneZero no longer needs a new code after a rebuild.
- Review: picking a category and clicking Approve straight after it now gives one "Applied …"
  toast that counts every row it filled, and its Undo puts them all back. On a slow connection the
  two could each fill part of the rows, with two toasts that each undid only half.
