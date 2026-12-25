# 149. npm run doctor says what a first real sync still needs

- **Status:** Amended by [#181](0181-doctor-checks-login-field-names-via-op-item-get.md), [#1075](1075-setup-starts-chrome-in-the-web-server-one-at-a-time.md)
- **Date:** 2026-11-29
- **Area:** Product and architecture
- **Since then:** Decision [#181](0181-doctor-checks-login-field-names-via-op-item-get.md) added `op item get` per login item to check field IDs and labels while dropping field values in the JSON reviver. Decision [#1075](1075-setup-starts-chrome-in-the-web-server-one-at-a-time.md) shows the same checks in the app, so the web server starts Chrome for this one check too.

**Context.** YNA-218, before the public release. A new user learned what was missing only by
meeting it: no Chrome stopped the first sync (decision 145 made that message readable), a missing
1Password note blocked the app at start, a missing OneZero certificate failed the OneZero account,
and a broken Chrome failed a sign-in a second after it began. Each piece already had its own
check somewhere in the code, but nothing ran them together before a first sync. The owner decided
that 1Password stays the only credential store for 1.0, so the question was not how to avoid it,
but how a user finds out, before the first sync, that it and everything else are in place. The
README added to the gap: it called the first-time credential step a "migration", and said
nowhere how to find the YNAB account ids that `config/accounts.json` asks for.

**Decision.**

- **One command, `npm run doctor`.** `scripts/doctor.ts` is a thin shell over
  `src/launcher/doctor*.ts`: a runner (`doctor.ts`) that prints one line per check, ok, warning
  or problem with the fix in plain words, then a tally, and exits 1 when any check is a problem.
  Each check is a function of facts it is given, and `doctor-deps.ts` gathers the facts, so the
  tests replace the port probe, the Chrome launch and the `op` runner and never reach port 3141,
  a real Chrome or 1Password. Nothing in `src/` prints: the runner hands lines to the script. A
  check that throws is a problem naming only the error's type, never its text. A warning exits
  0. A check that did not run (`--no-op`, demo mode, or the certificate when the accounts file
  cannot be read) carries its reason, and the summary names it instead of saying that nothing
  stops a real sync.
- **Each check reuses the code that later meets the same thing.** Node against `engines` and
  the install against the lockfile and the patches are the launcher's (`readInstallState`,
  decision 140; the patch half reads, for every line a patch adds, the same marker the patch
  tests read: that line in the installed file), with the launcher's fixes (`npm install`, or
  `rm -rf node_modules/<package> && npm install` for a patch). The config files go through
  `reportConfigFile` (decision 122): missing is a state with the copy-me hint (a warning only for
  `accounts.json`, which a sync cannot do without), an unknown key a warning, invalid a problem,
  in that module's words. The OneZero certificate is checked only when a `oneZero` account is
  mapped, with `prepareOneZeroClientCert`'s rules: the path pinned from the project root, the
  loader's own checks (its `problem` text, never the file's content), and the mode from `stat`
  alone, not judged on Windows. The port is the launcher's probe: free or this app is ok,
  something else is a problem. The build is the launcher's out-of-date notice when the app is
  running (its stamp against the checkout) and its rebuild rule when not; behind is a warning,
  because `npm run app` builds.
- **Chrome is launched, not looked for.** Puppeteer's own launcher finds the build it pins, as
  for the worker, and its "Could not find Chrome" refusal is recognised by the sync's predicate,
  now exported as `isChromeNotInstalled` with `CHROME_INSTALL_COMMAND` (decision 145). The launch
  is the worker's (headless, `WORKER_BROWSER_ARGS`, so Chrome exits with the doctor), through the
  Puppeteer that `israeli-bank-scrapers` resolves from its folder in this checkout. A resolution
  outside the checkout (a worktree finding its parent's `node_modules`) counts as no Puppeteer.
  Installed but not starting is its own problem, because the installer once left exactly that.
- **One `op` call, the least that answers the question.** The 1Password check runs
  `op item list --vault <vault> --format json` through `defaultExec` (bounded at 120 s, SIGKILL,
  decision 130) and the note writer's own `listNoteCopies`, which keeps each entry's id, title
  and date and drops the rest. A listing reads item overviews, never an item's fields, so no
  secret is fetched, and that one answer proves `op` is on PATH (ENOENT otherwise), signed in,
  able to reach the vault, and whether the note is there, or only an interrupted save's copy, or
  two notes. `op whoami` was considered: it reads no vault data, but it proves only that a
  session exists, so it would add a call and still leave the vault and the note unknown. The
  check prints yes, no and counts of the note's own titles only. op's output and error text are
  never printed: a failure is classified from op's message (not signed in, no such vault,
  approval dismissed, a timeout, no `op`) and answered with fixed words, with a generic answer
  when the message matches none of them. The vault and note names come from
  `resolveNoteLocation`, and one `op` could misread (a leading `-`) is refused before any call.
- **It says so first, and it can be skipped.** The call can bring up 1Password's approval
  prompt, so the check carries a notice the runner prints before it runs, and it runs last.
  `--no-op` skips it (a warning: not checked). Under `YNAB_SYNC_DEMO=1` it is a problem and no
  runner is called, before `defaultExec`'s own demo refusal could be reached (decision 129).
- **A one-shot script.** npm runs it as `tsx scripts/doctor.ts`, like the other one-shot
  scripts. The launcher's `node --import tsx` rule (decision 83) is for an entry point that keeps
  a child the `tsx` CLI's relay could orphan; the doctor's children end with it. It is a runtime
  entry point for `src/ci/runtime-dependencies.test.ts`, because a user runs it on the install a
  sync uses. `src/ci/doctor-command.test.ts` runs the npm command line with `--help` and an
  unknown flag only.
- **The README says it plainly.** Prerequisites say 1Password and its CLI are needed for every
  real sync and the demo needs none of it. The credential step reads as first-time setup, under a
  new alias, `npm run setup:credentials`, for the same script
  (`scripts/migrate-credentials-to-note.ts`, which still needs the per-provider items and the
  `ynab_api_token` item first, so the README says so). A new section, "Find your YNAB account
  ids", gives YNAB's own address (`app.ynab.com/<budget id>/accounts/<account id>`) and the app's
  `GET /api/ynab/accounts` once the note is in place. `npm run doctor` is a step before
  `npm run app` and a Troubleshooting row.

**Alternatives considered.**

- **Doctor checks inside `npm run app`.** The launcher already warns on Node and the install, but
  running Chrome and `op` on every start would add a second 1Password prompt and seconds to each
  start. A separate command runs them when the user asks.
- **`op whoami` before the listing.** It adds a call and answers less (above). With the 1Password
  app integration it may also not reflect what a prompting command would do; that was not
  measured here, because no test or run may call the real `op`.
- **Reading the note to check its fields.** That is the app's own boot read and prompt; the
  doctor would then hold the credentials. Checking that the note is there, by title, is enough
  to tell a first-time user what is missing; a note with a missing field is named by the app at
  start.
- **Checking the certificate's presence by `stat` only.** It would pass a wrong file. The loader
  is what a OneZero sign-in runs first, so the doctor runs it too; the mode check alone stays
  content-free.
- **A Chrome check by the executable's path.** The installer's broken build had an executable;
  only a launch shows it.

**Consequences.**

- `op`'s error wording is matched by a few patterns written from its 2.x messages, not measured
  for this record (no real `op` may run in a test). A message they miss gets the generic answer,
  which still says what to check, never a wrong one.
- On a real machine the 1Password check can bring up a prompt; the notice and `--no-op` are the
  answer. The check never reads the note, so a note with a missing field passes it.
- The Chrome check starts the pinned Chrome headless for a moment, with a throwaway profile.
- A new requirement of a first real sync gets a check here, through the code that later meets it.
