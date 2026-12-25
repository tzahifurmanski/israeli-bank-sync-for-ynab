# 176. Act on every caught failure or say why it is quiet

- **Status:** Active
- **Date:** 2026-12-23
- **Area:** Credentials and security
- **Amends:** [#170](0170-log-json-records-with-event-names-error-codes-and-traces.md), [#173](0173-log-the-sync-worker-s-steps-failures-ynab-calls-and-matching-rules.md)

**Context.** [#170](0170-log-json-records-with-event-names-error-codes-and-traces.md) and the three decisions after it recorded the failures that were known to be missing from the log. Nothing kept the next one from being swallowed: a `catch` that returns an empty list looks the same whether somebody weighed it or nobody did. A reading of every caught error in the code that ships, about 270 places, found some 90 with no word said to anyone. Most were right. These were not:

- **The worker's own files.** The ledger and the learned payees are read by modules the server and the sync worker share. In the worker, their failures reached the log as a line of plain text at the level of information, so `npm run logs -- failures` did not list a ledger that could not be read, which makes ignored rows come back.
- **Earlier sign-ins.** A timing report that could not be read was passed over. The rule that allows one more sign-in to Visa Cal reads its last result from there.
- **The acknowledged notice.** A record that could not be read showed YNAB's notice again, with no reason.
- **Billing days.** A card row whose billing day could not be read is on no bill, so a balance check could not match and did not say why.

Twenty calls also still used the older helper, whose records had no event name and no code.

**Decision.**

1. **Every caught failure acts on every path, or says why it is quiet.** To act is to throw, log, print (in a command), answer an error or `{ ok: false }`, show it on the screen, or hand the caught error on. Asking about the error is none of these, and a name that takes something from it has to be handed on in its place. A file that is not there (`ENOENT`) needs no words. Anything else needs a `// silent-ok: <reason>` comment beside it.
2. **A test reads them all.** `src/ci/silent-failure.test.ts` parses `src`, `web/src`, `scripts` and `mcp-servers`: each `catch` clause, `.catch(…)` and second argument of `.then(…)`. It also refuses a reason with nothing in it, and one that stands beside nothing quiet, so a reason cannot outlive its code.
3. **The older helper is gone.** `logServer`, its `log.message` event and its `UNCODED` code are removed, and each call has an event and, for a failure, a code. A record an older build wrote can still be read.
4. **The worker logs through `logEvent` too.** `logAsWorker` makes it print the record on stderr for the server to check and write, as [#173](0173-log-the-sync-worker-s-steps-failures-ynab-calls-and-matching-rules.md) has it, so a shared module logs the same way in both processes.
5. **The rules are written where changes are made**: an Observability section in `AGENTS.md`, a line in the pull request's checklist, and the reference in the form for a bug.

**Alternatives considered.**

- **An ESLint rule.** The ones that exist look for an empty block. A `return []` passes them, and that is the harmful case.
- **A list of allowed files.** A file with one good reason would hide the next bad catch in it. The reason belongs beside the code, where a reviewer reads it.
- **A log record in every catch.** A poll that is tried again a second later, or an answer that is not JSON, would bury the failures that matter.
- **Following the error through every function.** It needs the types of the whole program, and a reviewer sees the same thing sooner.

**Consequences.** A new `catch` costs a decision and sometimes a sentence. The test cannot see a function that takes an error and drops it, a second quiet path in a `catch` that already gives a reason, or a branch that gives up with no error at all; a review looks for those. A name in the test's list of functions that tell (`logEvent`, `errorResponse`, `setError` and a few more) is trusted, so a function that takes one of those names must really tell.
