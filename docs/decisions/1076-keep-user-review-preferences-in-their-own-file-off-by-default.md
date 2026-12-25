# 1076. Keep user review preferences in their own file, off by default

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Web app and review

**Context.** Review rows now carry the original foreign currency and amount and the instalment
position ("n of m") when the scraper reports them. Some users also want those details copied
into the memo of new transactions, while others prefer to keep memos clean. Storing that choice
only in browser storage would not reach the sync worker, which creates session rows in its own
process.

**Decision.**

- User review preferences live in `data/preferences.json` (gitignored), read by both the sync
  worker and the web server through `src/sync/preferences.ts`. `detailsInMemo` defaults to
  `false`, and only `ENOENT` falls back quietly; any other read failure or invalid file logs
  `store.file_unusable` (`STORE_FILE_UNUSABLE`) before falling back to the default.
- `GET /api/preferences` and `PATCH /api/preferences` read and update the file under a shared
  write lock. Both `/review` (`ReviewToolbar`) and `/session/[id]` (`FilterBar`) load the
  preference and offer the "Details in memo" toggle.
- When `detailsInMemo` is `true`, the sync worker seeds the memo of new rows (when not already
  set) with the formatted details, and the review row offers a one-click hint to fill or append
  them. Pending updates still start their memo from YNAB's.

**Alternatives considered.**

- *Browser `localStorage` only.* The sync worker runs as a separate Node process and cannot read
  browser storage when creating session rows.
- *Putting the toggle in `config/`.* `config/` holds deployment configuration edited by hand; a
  UI toggle that the app writes at run time belongs under `data/`.

**Consequences.**

- Changing the toggle in the UI affects future syncs (for new row memos) and immediately updates
  the memo hint on open review rows, without rewriting already-created sessions.
- A missing `data/preferences.json` behaves identically to `{ detailsInMemo: false }`.
