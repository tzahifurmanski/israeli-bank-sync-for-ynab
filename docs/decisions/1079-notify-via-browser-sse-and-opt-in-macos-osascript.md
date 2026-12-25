# 1079. Notify via browser SSE and opt-in macOS osascript

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Web app and review

**Context.** Ticket #79 asked to notify the user when a sync finishes with rows to review, when a sync or balance check fails, or when an interactive bank sign-in is waiting for a person, without adding external dependencies, extra permission prompts, or off-machine channels (DECISIONS #125).

**Decision.**
- **Browser notifications (Notifications API):** `NotificationSettings` requests browser permission only on user click. When `Notification.permission === 'granted'`, `SyncNotifications` opens one shared SSE connection per origin to `GET /api/notifications/stream` (coordinated across tabs via the Web Locks API `navigator.locks` when available). Tabs without `'granted'` permission do not open the stream, so they neither consume an HTTP/1.1 connection slot nor suppress macOS notifications.
- **Click targets:** A browser notification opens `/review?accounts=...` for reviewable rows (counting both `neu` and `pending` rows) or `/sync?job=<id>` (with `kind=check` when applicable). `/sync?job=<id>` shows that job, running or over, and never POSTs a start. Leaving the sync screen cancels nothing ([#1089](1089-a-sync-runs-until-cancel-or-the-app-stops.md)), so a click never needs to guard a running job.
- **Sign-in waiting signal:** The worker emits `sign-in-waiting` only when an interactive provider (`INTERACTIVE_PROVIDERS`) actually starts a browser sign-in (never when reusing a shared login) and does not reach `LOGIN_SUCCESS`, `LOGIN_FAILED`, `TERMINATING`, or `END_SCRAPING` within `SIGN_IN_WAIT_THRESHOLD_MS` (20 s).
- **macOS fallback (`osascript`):** If no subscribed tab accepts an event and the user enabled `macOsNotifications` in `data/notification-settings.json` (off by default), the macOS server runs `/usr/bin/osascript` with the body and title as arguments. It posts with AppleScript's `display notification`, which macOS shows as Script Editor's and which cannot report a click, so a click on it does not open the app; the settings screen says so. Only a browser notification has a click target. Whether a banner pops up depends on the macOS notification settings for Script Editor and on Focus; a banner Focus holds back waits in Notification Center.
- **Observability and privacy:** Notification titles and bodies carry only counts and provider labels (never payees, amounts, account numbers, or memos). Failed `osascript` calls log `MACOS_NOTIFICATION_FAILED`; failed tab SSE deliveries log `TAB_NOTIFICATION_FAILED`.

**Alternatives considered.**
- *A banner posted through the JavaScript bridge to AppKit, which can report a click:* its app is `osascript`, which Notification Center does not know. macOS 26 logs "dropping msg 101 app not found" and shows nothing, while the script ends without an error.
- *Polling from every tab:* does not notify when no sync page is open and multiplies background requests.
- *`terminal-notifier` or native `UNUserNotificationCenter` addon:* rejected because they add an external binary dependency or require a signed `.app` bundle.
- *Telegram or email:* out of scope because messages leave the machine.

**Consequences.** Adding `osascript` adds one allow-listed `node:child_process` import in `web/src/lib/notifications.ts` (`eslint.config.mjs`). If `osascript` fails, `MACOS_NOTIFICATION_FAILED` is logged; a banner that macOS holds back is not a failure the app can see.
