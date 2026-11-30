# 75. Enforce process, file-write and route-body rules mechanically; one budget-id reader

- **Status:** Amended by [#92](0092-config-examples-are-templates-only-the-live-files-are-read.md)
- **Date:** 2026-10-06
- **Area:** CI and process
- **Since then:** Item 6 now reads: a rules file that exists and cannot be read fails the job; a missing one means no rules (there is no seed to fall back to) ([#92](0092-config-examples-are-templates-only-the-live-files-are-read.md)).

**Context.** The project's own lesson is that a documented invariant needs code that enforces it. Several rules in `CLAUDE.md` were held by convention and by grep, and the 2026-10-05 quality review found each of them broken somewhere (YNA-128):

- **JSON on disk only through `writeJsonAtomic`.** Two scripts wrote JSON with a bare `writeFile`. One of them wrote raw bank rows at the default file mode.
- **`op` only through `src/credentials/op-exec.ts`.** The migration script called it directly.
- **Route bodies are parsed, never cast.** Three routes did `request.json().catch(() => ({})) as {…}`. Malformed JSON quietly became `{}`, and a body of `null` made the next property read throw.
- **No route echoes `error.message`.** Two OneZero routes returned it with a hand-written 502. The test that guards this only knew one spelling.
- **The lint exemption for `scripts/`** switched off the whole `any`-flow family and three more rules for every script, the credential-handling worker and the launcher included. The scripts contained no `any` at all.

Three smaller things were fixed in the same change, because each is the same kind of gap, a rule that one caller forgot:

- **`YNAB_BUDGET_ID` was read in one place** (the worker's job spec). The import route and the YNAB routes hardcoded `last-used`. With the variable set, a sync read one budget and the import wrote to another (YNA-154). A blank value built a `/budgets//…` URL.
- **The rule loaders treated every read error as "no file"** and fell back to the committed seed, although a broken live rules file is supposed to fail the job (YNA-161).
- **Two routes and one component had no caller** (YNA-81).

**Decision.**
1. **Two lint rules, with allow-lists that say why.** `no-restricted-imports` bans `child_process` and bans importing `writeFile` or `writeFileSync`, everywhere except the files listed in `eslint.config.mjs`, each with a one-line reason. An exception is added there, never with a disable comment. Tests and e2e files are exempt.
2. **The `scripts/` exemption is `no-console` only.** Every other rule applies to scripts as it does to the rest of the code.
3. **A route never reads its own request body and never turns a caught error into text.** `route-error-coverage.test.ts` parses each route file and fails on a body read (`.json()`, `.text()`, `.formData()`, `.arrayBuffer()`, `.blob()`) on the handler's request parameter, whatever it is named, and on a caught value read through `.message`, `.stack`, `String(…)`, a template literal, `JSON.stringify(…)` or concatenation. Passing the caught value to `errorResponse`, to `console.error` or to an `instanceof` check stays allowed. Bodies go through `parseJsonBody` or the new `parseJsonObjectBody`.
4. **A OneZero failure is shown as one of our own sentences**, chosen by the error's typed kind and status (`web/src/lib/onezero-otp-failure.ts`). A request that looks blocked (403, 429, or a page that is not JSON) says to wait and that each attempt places a phone call. It does not say "try again".
5. **`getBudgetId()` is the one reader of `YNAB_BUDGET_ID`** (`web/src/lib/budget-id.ts`): trimmed, and blank means `last-used`. The worker's job spec, the import route and the accounts route use it. A test fails if the literal `'last-used'` appears elsewhere in `web/src`.
6. **A rules file that exists and cannot be read fails the job.** Only a missing file falls back to the seed.
7. **`errorResponse` logs through `redact`**, keeping the stack.
8. **The exact number of route files and handlers is pinned**, so a route that disappears is noticed by the route guard test and not only by the docs.

**Alternatives considered.**
- A lint rule against comparing a status to `'imported'`. Rejected: comparing a row's `reviewStatus` to `'imported'` is legitimate, and a syntactic rule cannot tell that from a session status.
- A custom ESLint rule for the route checks. Rejected: a test that reads the route files already existed, runs with the suite and can use the TypeScript parser without a plugin.
- Record the budget id on each session, so an import always goes to the budget the session was synced against. Not done: one reader removes the mismatch within a running server. A server restarted with another budget id between a sync and its import would still write to the new one. Noted, not ticketed as urgent, because the app is used with one budget.

**Consequences.**
- The lint rule sees named and namespace imports. It does not see `import fs from 'fs'` followed by `fs.writeFileSync(…)`, a `require`, or a dynamic import. No production file uses those forms today.
- The route test does not follow a caught error through an alias, a destructure, or a helper in another file. Its header lists these limits.
- `request.json()` on an absent body used to become `{}`. It is now a 400 "Invalid JSON body". The app's own clients always send JSON; a script calling these routes by hand must too.
- A failure that is not a `OneZeroOtpError` in the two OneZero routes now answers 500 through `errorResponse` where it answered a generic 502. The dialog shows the text either way and does not branch on the code.
- `GET /api/ynab/categories`, `GET /api/ynab/payees` and `stats-bar.tsx` are deleted.
