# 83. Run the launcher as node with tsx's loader, never the tsx CLI

- **Status:** Active
- **Date:** 2026-11-14
- **Area:** Product and architecture
- **Amends:** [#81](0081-spawn-the-worker-as-node-with-tsx-s-loader-never-the-tsx-cli.md)

**Context.** The review of PR #178, which made the server spawn the sync worker as `node --import` with tsx's loader ([#81](0081-spawn-the-worker-as-node-with-tsx-s-loader-never-the-tsx-cli.md)), found that `npm run app` still ran `tsx scripts/app.ts`. The `tsx` CLI is a supervisor, not a thin exec. It runs the script in a second Node process and relays SIGINT and SIGTERM to it. If the script has not acknowledged the signal within 30 ms, it re-sends it. After 30 ms more it SIGKILLs the script and exits 128 + the signal number (tsx 4.23.15, `relaySignalToChild` in `dist/cli.mjs`). tsx has no option to turn the relay off.

The launcher owns `next start` (not detached, stdio inherited) and forwards SIGINT and SIGTERM to it. A launcher that is SIGKILLed before it forwards leaves `next start` running on its own: it keeps serving `127.0.0.1:3141` with the credential bundle in memory, and the next `npm run app` finds "this app" on the port and only opens the browser. A terminal's Ctrl-C reaches the whole foreground process group, `next start` included, so there the cost is cosmetic: the exit line is lost and the exit status is tsx's. The orphan needs a signal that reaches the launcher alone (`kill <pid>`, a process manager) while the launcher is slow to answer (busy, or descheduled on a loaded machine).

Measured on the old command with a stand-in launcher and server: the process `npm run app` started was not the server's parent, and a launcher frozen with SIGSTOP while a SIGTERM arrived was SIGKILLed by tsx. tsx exited 143, the server never saw the signal and was left running.

**Decision.**
1. The root `package.json` `app` script is `node --import tsx scripts/app.ts`. The process npm starts is the launcher itself. npm runs scripts from the repository root, so the bare `tsx` specifier resolves to the project's tsx and its `exports` map picks the loader. Arguments after the script reach the launcher's argv as before (`npm run app -- --build`).
2. The launcher's last step (forward SIGINT/SIGTERM to the server, exit with the server's code once it has exited) moves unchanged into `src/launcher/forward-signals.ts`, so a real-process test can run it without a port, a build or a browser.
3. `src/ci/launcher-signals.test.ts` reads the `app` script and runs it as npm does (root cwd, `node_modules/.bin` on PATH):
   - the command starts with `node --import tsx`;
   - the real launcher with `--help` prints its usage and exits 0 (the import graph loads, and arguments after the script arrive);
   - with the stand-in launcher `src/launcher/test-support/signal-fixture.ts` in place of `scripts/app.ts`:
     - the server's parent is the process the command started;
     - a SIGTERM or SIGINT sent to the launcher alone stops the server, and the launcher exits 0;
     - a launcher frozen with SIGSTOP for 300 ms while the SIGTERM lands still forwards it.

   The last three fail against `tsx scripts/app.ts`. The test's PATH holds only `node_modules/.bin` and Node's own directory, so even a launcher that ignored `--help` could not reach `open` or `npm`.

**Alternatives considered.**
- **Keep the `tsx` CLI and make the launcher more robust** (spawn `next start` detached and kill its group): a SIGKILLed launcher runs no code. A parent-death watch inside `next start` (from `web/src/instrumentation.ts`, like the worker's parent-pid poll) is possible, but it would only clean up after a SIGKILL that removing the relay prevents. After the spawn the launcher has no path that throws, so with the relay gone, only someone else SIGKILLing the launcher can orphan the server.
- **An absolute loader URL, as #81's `workerCommand` uses:** the worker needs one because its cwd may lack `node_modules` (the real-process tests run it in a temp dir). An npm script cannot compute an absolute path, always runs from the root, and the bare specifier also survives a change to tsx's internal file layout.
- **Running `node` with a `.js` build of the launcher:** another build step and another output to keep fresh, for no gain over the loader.

**Consequences.**
- In a terminal, `npm run app` behaves as before, minus one process. The exit status after a forwarded Ctrl-C is unchanged (`code ?? (signal ? 1 : 0)`).
- A long-running TypeScript entry point that owns child processes or handles signals runs as `node --import tsx`, never under the `tsx` CLI. [#81](0081-spawn-the-worker-as-node-with-tsx-s-loader-never-the-tsx-cli.md) is the same rule for the sync worker. Short-lived CLIs (`npm run coverage:drift`, the probes) are unaffected.
- The running app changes nothing until it is restarted. No rebuild is needed: the script line is read on each `npm run app`.
- If tsx's loader ever stops being the package's main export, `node --import tsx` fails at once and loudly, and the `--help` test goes red.
