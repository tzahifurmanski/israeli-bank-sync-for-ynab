# 1075. Setup starts Chrome in the web server, one at a time

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Product and architecture
- **Amends:** [#149](0149-npm-run-doctor-says-what-a-first-real-sync-still-needs.md)

**Context.** Ticket 75 puts the doctor's checks on a Setup screen, for a person who has mapped no
account yet and may never open a terminal. One of the checks starts the pinned Chrome and closes
it, because an install that looks complete and does not start has happened
([#149](0149-npm-run-doctor-says-what-a-first-real-sync-still-needs.md)). `AGENTS.md` said that
the sync worker is the only place Puppeteer runs. The first version of the screen broke that rule
without saying so, and it started a Chrome for every load, two for two tabs.

**Decision.**

- `GET /api/setup` may start Chrome in the web server, for this check only. It opens no page,
  signs in nowhere, and closes Chrome at once. A Chrome that misses the doctor's time limits (30 s to
  start, 10 s to close) is killed.
- One at a time: requests that overlap share one launch (`launchChromeForSetup`).
- A launch that worked counts for a minute. One that failed is not kept, so a person who repairs
  Chrome and reloads sees the new state.
- A sync still runs Puppeteer in the worker only, and `AGENTS.md` says both.

**Alternatives considered.**

- *Look for the Chrome file and do not start it.* Misses the broken install, which is why the
  doctor starts it.
- *Start it in a child process.* Another entry point to build and to stop, for a browser that opens
  no page.
- *Check on a click only, like 1Password.* That check waits for a click because it can bring up a
  prompt. This one cannot, and the screen would open with an answer missing.

**Consequences.** The web server loads Puppeteer when Setup is opened, and never otherwise. A
Chrome that breaks shows on the screen up to a minute late. Any other use of a browser in the web
server needs a decision of its own.
