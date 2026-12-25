# 1079. Notify via browser SSE and opt-in macOS osascript

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Web app and review
- **Since then:** The macOS fallback gained click handling through the built-in JavaScript bridge to AppKit. A bounded `osascript` process listens for activation of its own banner for two minutes, then removes it. Only a click triggers `/usr/bin/open` with the app's loopback review or sync URL. This keeps the same dependency and opt-in model. Native delivery and permissions need a real Mac check.

**Context.** Ticket #79 asked to notify the user when a sync finishes with rows to review, when a sync or balance check fails, or when an interactive bank sign-in is waiting for a person, without adding external dependencies, extra permission prompts, or off-machine channels (DECISIONS #125).

**Decision.**
- **Browser notifications (Notifications API):** `NotificationSettings` requests browser permission only on user click. When `Notification.permission === 'granted'`, `SyncNotifications` opens one shared SSE connection per origin to `GET /api/notifications/stream` (coordinated across tabs via the Web Locks API `navigator.locks` when available). Tabs without `'granted'` permission do not open the stream, so they neither consume an HTTP/1.1 connection slot nor suppress macOS notifications.
- **Click targets:** Browser notifications open `/review?accounts=...` for reviewable rows (counting both `neu` and `pending` rows) or `/sync?job=<id>` (with `kind=check` when applicable). Review opens in a new tab during an active sync so navigation cannot cancel the job. `/sync?job=<id>` attaches read-only to `GET /api/sync/status?job=<id>` in any tab and never POSTs `/api/sync` or `/api/reconcile/check`.
- **Sign-in waiting signal:** The worker emits `sign-in-waiting` only when an interactive provider (`INTERACTIVE_PROVIDERS`) actually starts a browser sign-in (never when reusing a shared login) and does not reach `LOGIN_SUCCESS`, `LOGIN_FAILED`, `TERMINATING`, or `END_SCRAPING` within `SIGN_IN_WAIT_THRESHOLD_MS` (20 s).
- **macOS fallback (`osascript`):** If no subscribed tab accepts an event and the user enabled `macOsNotifications` in `data/notification-settings.json` (off by default), the macOS server runs `/usr/bin/osascript` with the body and title as arguments. Delivery depends on macOS notification settings. AppleScript's `display notification` has no click handler for opening `/review` or `/sync`.
- **Observability and privacy:** Notification titles and bodies carry only counts and provider labels (never payees, amounts, account numbers, or memos). Failed `osascript` calls log `MACOS_NOTIFICATION_FAILED`; failed tab SSE deliveries log `TAB_NOTIFICATION_FAILED`.

**Alternatives considered.**
- *Polling from every tab:* does not notify when no sync page is open and multiplies background requests.
- *`terminal-notifier` or native `UNUserNotificationCenter` addon:* rejected because they add an external binary dependency or require a signed `.app` bundle.
- *Telegram or email:* out of scope because messages leave the machine.

**Consequences.** Adding `osascript` adds one allow-listed `node:child_process` import in `web/src/lib/notifications.ts` (`eslint.config.mjs`). On macOS, clicking a server-posted banner does not navigate to the app; only browser notifications support click navigation.
