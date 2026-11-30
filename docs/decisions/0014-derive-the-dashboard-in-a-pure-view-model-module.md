# 14. Derive the dashboard in a pure view-model module

- **Status:** Amended by [#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md), [#58](0058-a-closed-status-ends-a-review-finished-means-imported-or-closed.md)
- **Date:** 2026-05-31
- **Area:** Web app and review
- **Original title:** Dashboard View-Model & Data Wiring (Phase 3, 2026-05-31)
- **Since then:** A missing accounts file is now an empty config and never the example ([#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md)). "Not imported" became "not finished" when the closed status arrived ([#58](0058-a-closed-status-ends-a-review-finished-means-imported-or-closed.md)).

**Decision:** Derive the Dashboard's `DashAccount[]` in a pure, framework-free module (`src/sync/dashboard-view.ts`) consumed by a presentational `<Dashboard>` and a `GET /api/dashboard` route — not in the component or the route handler.

**Rationale & sub-decisions:**
- **Pure view-model + injected clock:** all derivation (join, state machine, time-ago) lives in `buildDashboardAccounts({mappings, sessions, now})`. `now` is a parameter (never `Date.now()` inside) so the existing Jest runner tests every branch deterministically. Mirrors the Phase-2 `review-table-view.ts`/`session-card-view.ts` pattern.
- **State precedence `review > stale > fresh`:** `pending>0 → review`; else `no session OR latest older than 2-day threshold → stale`; else `fresh`. Outstanding review work outranks staleness.
- **`partially_imported` counts toward pending** (predicate `status !== 'imported'`): keeps the dashboard consistent with `session-card-view.ts` (a session can't show "N to review" on `/sessions` but contribute 0 on `/`).
- **Server-side join, graceful fallback:** the client can't read `config/accounts.json`, so the route does the join and returns ready `DashAccount[]`. Missing config falls back to `accounts.example.json` then empty — never a 500. `budgetName` from config (fallback constant) avoids a YNAB round-trip per load.
- **Two provider maps kept separate:** normalized-key `PROVIDERS` (with label, `provider-tile.tsx`) for the dashboard vs raw-string `providerTile()` (`session-card-view.ts`) for session cards — different layers (session JSON carries raw providers; the dashboard normalizes first).
- **Canonical types:** `DashAccount`/`ProviderKey` live in the pure model; the component and tile import them so they can't drift.
- **`timeAgo` pluralizes** ("1 day ago"/"2 days ago") to match the design reference, not the ticket's "N …" shorthand.
- **Dangling CTAs accepted:** the Dashboard's Sync/Review buttons link to `/sync` and `/review` (Phase 4/5); they 404 in Phase 3 by design — verification asserts the target URL only.
