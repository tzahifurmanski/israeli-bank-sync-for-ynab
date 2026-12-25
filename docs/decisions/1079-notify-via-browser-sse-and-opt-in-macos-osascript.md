# 1079. Notify via browser SSE and opt-in macOS osascript

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Web app and review

**Context.** Ticket #79 asked to notify the user when a sync finishes with rows to review, when a sync or balance check fails, or when an interactive bank sign-in is waiting for a person, without adding external dependencies, extra permission prompts, or off-machine channels (DECISIONS #125).

**Decision.**
- **Browser notifications (Notifications API):** `NotificationSettings` requests browser permission only on user click. When `Notification.permission === 'granted'`, `SyncNotifications` opens one shared SSE connection per origin to `GET /api/notifications/stream` (coordinated across tabs via the Web Locks API `navigator.locks` when available). Tabs without `'granted'` permission do not open the stream, so they neither consume an HTTP/1.1 connection slot nor suppress macOS notifications.
- **Click targets:** A notification opens `/review?accounts=...` for reviewable rows (counting both `neu` and `pending` rows) or `/sync?job=<id>` (with `kind=check` when applicable). `/sync?job=<id>` shows that job, running or over, and never POSTs a start. Leaving the sync screen cancels nothing ([#1089](1089-a-sync-runs-until-cancel-or-the-app-stops.md)), so a click never needs to guard a running job.
- **Sign-in waiting signal:** The worker emits `sign-in-waiting` only when an interactive provider (`INTERACTIVE_PROVIDERS`) actually starts a browser sign-in (never when reusing a shared login) and does not reach `LOGIN_SUCCESS`, `LOGIN_FAILED`, `TERMINATING`, or `END_SCRAPING` within `SIGN_IN_WAIT_THRESHOLD_MS` (20 s).
- **macOS fallback (`osascript`):** If no subscribed tab accepts an event and the user enabled `macOsNotifications` in `data/notification-settings.json` (off by default), the macOS server runs `/usr/bin/osascript` with the body and title as arguments. AppleScript's `display notification` cannot report a click, so the script posts through the built-in JavaScript bridge to AppKit, waits up to two minutes for a click on its own banner. A banner nobody clicked stays in Notification Center for a person who was away; a click on it after the two minutes opens nothing. Only a click runs `/usr/bin/open` with the app's loopback URL. Whether a banner shows depends on macOS notification settings and Focus. The script names no protocol: macOS 26 refuses `NSUserNotificationCenterDelegate` ("protocol does not exist") and would post nothing.
- **Observability and privacy:** Notification titles and bodies carry only counts and provider labels (never payees, amounts, account numbers, or memos). Failed `osascript` calls log `MACOS_NOTIFICATION_FAILED`; failed tab SSE deliveries log `TAB_NOTIFICATION_FAILED`.

**Alternatives considered.**
- *Polling from every tab:* does not notify when no sync page is open and multiplies background requests.
- *`terminal-notifier` or native `UNUserNotificationCenter` addon:* rejected because they add an external binary dependency or require a signed `.app` bundle.
- *Telegram or email:* out of scope because messages leave the machine.

**Consequences.** Adding `osascript` adds one allow-listed `node:child_process` import in `web/src/lib/notifications.ts` (`eslint.config.mjs`). `NSUserNotification` is deprecated; if macOS removes it, the call fails, `MACOS_NOTIFICATION_FAILED` is logged, and the browser notifications still work.
