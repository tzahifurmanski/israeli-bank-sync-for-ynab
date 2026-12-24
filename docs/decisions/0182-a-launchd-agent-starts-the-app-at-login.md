# 182. A launchd agent starts the app at login

- **Status:** Active
- **Date:** 2026-12-24
- **Area:** Product and architecture

**Context.** The app ran only while a terminal with `npm run app` stayed open, so a user who
wanted it always there had to start it after every login. The command that changes this writes a
file outside the checkout, and launchd gives an agent a `PATH` that holds neither a Homebrew
`node` nor `op`.

**Decision.** `npm run service -- install | uninstall | status`, macOS only.

- `install` writes one agent for the current user, after showing it and asking. It does not load
  it: the app starts at the next login.
- The agent names only paths in the checkout. `install` links `node` and `op` into
  `data/service/bin`, and the service puts that folder first on `PATH`.
- It runs `scripts/service-start.ts` as `node --import` with tsx's loader, which starts
  `next start` on `127.0.0.1`. It never builds and opens no browser.
- When the port is held it exits 0. `KeepAlive` restarts only after a failure.
- stdout and stderr go to `data/logs/service.log`, mode 0600, emptied at a start past 5 MB.
- One agent per user: a checkout does not replace or remove another's while that one exists.

**Alternatives considered.** Running `npm run app` from the agent: it opens a browser at login,
exits 1 on a held port (which launchd would retry), and runs `npm`, which writes outside the
checkout. Naming `node`'s real path in the agent: a path outside the checkout that an upgrade
removes. Sending output to `events.jsonl`: that file holds JSON records and has one writer, which
redacts them (DECISIONS #125, #170).

**Consequences.** The service serves a build older than the sources and says so, so an update
needs `npm run build` and a restart. A hand-started app that is stopped later does not bring the
service up before the next login. Shell variables do not reach it. `service.log` can hold what
Next prints itself, which the app's redaction does not see. A crash loop reads 1Password once a
minute.
