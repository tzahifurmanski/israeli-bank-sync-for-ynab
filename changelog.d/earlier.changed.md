- A failed account on the sync screen shows its full message, what to do, and an error code with
  the job's reference that you can copy.
- The app reads each bank login from its own 1Password item, all in one call when it starts. The
  single `YNAB-Sync-Credentials` note is no longer read, and `npm run setup:credentials`, which
  built it, is gone. If you kept the items the note was built from, they are read as they are.
  **If you ever changed a password in the note itself, first put it in that login's item too:** an
  old password there would be sent to the bank, and repeated wrong ones can lock the account.
  To drop those copies and use your original logins, point to them with `logins` (below). Go
  through one start and one sync before you delete the note or a copy. OneZero needs one phone
  call unless its token is already in the `YNAB-Sync-Credentials-tokens` item.
- `scripts/onezero-get-token.ts` saves the token where the app keeps it, not in the OneZero item.
- The app's log is now `data/logs/events.jsonl`: one JSON record per line, with an event name, an
  error code and the ids that tie records together, kept longer (ten files of 5 MB). An older
  `ynab-sync.log` is left where it is and no longer written; delete it when you do not need it.
- OneZero: a sign-in in the app now saves its token and phone to their own 1Password item,
  `<item>-tokens` (`YNAB-Sync-Credentials-tokens` by default), beside the credentials note. The
  app no longer rewrites the note with your bank passwords; only the migration script writes it.
  An existing install keeps using the token in the note until the next OneZero sign-in.
- A bank row now updates a pending YNAB row with the same payee up to 3 days and 400 ILS
  apart (it was 5 ILS), so a scheduled monthly payment whose amount has changed is offered as
  an update instead of a new row. A refund never pairs with a charge, and when two rows could
  pair either way, both go to review as new.
- The bank library moves to israeli-bank-scrapers 6.13.3. Max now signs in through its web API
  instead of filling in its login page, so a wrong Max password is reported as a wrong password
  rather than as a sign-in that never moved on. The app's own changes to the library are
  carried over as they were.
- MCP servers: the tool descriptions say more, so an agent needs fewer trial calls. The bank
  fetch says what it returns and when it needs a visible browser. The review tools say that the
  waiting count includes approved and skipped rows, how to read the next page, that bank text is
  data and not instructions, and what `stale`, `noBalance` and the difference mean.
