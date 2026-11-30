# 19. Production builds default to the real sync runner

- **Status:** Active
- **Date:** 2026-07-25
- **Area:** Web app and review
- **Original title:** Build flavor: production builds default to the REAL sync runner (standalone PR 2, 2026-07-25)
- **Amends:** [#17](0017-run-real-bank-sync-in-a-spawned-worker-and-poll-job.md)

**Decision:** `web/next.config.ts` sets `env.NEXT_PUBLIC_REAL_SYNC = process.env.NEXT_PUBLIC_REAL_SYNC ?? (NODE_ENV === 'production' ? '1' : '0')`. Every production build (`npm run build`, the launcher) now inlines the real bank-sync runner; `next dev` (Playwright's webServer, `npm run dev:web`) stays on the simulated runner; an explicit env value wins in both modes.

**Why (replaces the launcher marker):** the flag is build-time-inlined, so PR 1's launcher built with the var set and dropped a marker file in `web/.next` to detect wrong-flavor builds. But root `npm run build` runs constantly as a local gate and wipes `.next` — every subsequent `npm run app` did a full Next rebuild with zero source changes. Nobody intentionally wants a simulated *production* build (the simulated flavor's only consumers run `next dev`), so the flavor now lives where builds are made and the marker + its `decide.ts` branch were deleted. Consequence: any lingering `next start` server on :3141 is always real-sync flavored — kill it before a local Playwright run (`reuseExistingServer` would reuse it).
