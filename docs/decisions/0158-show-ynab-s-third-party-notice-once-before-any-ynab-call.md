# 158. Show YNAB's third-party notice once, before any YNAB call

- **Status:** Active
- **Date:** 2026-12-19
- **Area:** Product and architecture

**Context.** A review of YNAB's terms on 2026-12-19, made while weighing YNAB's own MCP server
([#156](0156-agents-use-ynabs-own-mcp-server-for-the-budget.md)), found a clause the app did not
meet. YNAB's Terms of Service, section "Third-Party Applications"
(https://www.ynab.com/terms, last modified April 9, 2026), say that "Any application, plugin,
script, or other program that interacts with YNAB's API or acts as a plugin to the official
application (a "OAuth App")" must display a fixed message "at least once, and require the user to
acknowledge before the application will function". The message begins "Such OAuth Apps are not
officially supported by YNAB in any way." The app showed it nowhere. The footer and the README
carry a different requirement, the "not affiliated" paragraph of the API terms' attribution item
([#137](0137-the-product-is-named-israeli-bank-sync-for-ynab.md)), which needs no
acknowledgement.

The clause names "OAuth Apps", and this app uses a personal access token. But the label stands
for the whole definition before it, which lists "script" and "other program", and nothing in it
excludes a personal-token tool. The owner chose to meet it under that reading rather than wait
for YNAB to say otherwise.

The same review found the API terms' item on bank credentials ("You are NEVER ALLOWED to
directly request, handle or store credentials associated with users' financial accounts",
https://api.ynab.com/). That is not something a screen can settle. The README's Disclaimer and
SECURITY.md now say what the app does with the user's own bank credentials and point to YNAB's
terms; the user judges.

**Decision.**
- `src/sync/product.ts` holds YNAB's notice as `YNAB_THIRD_PARTY_ACKNOWLEDGEMENT`, word for word,
  including the word missing from YNAB's own sentence after "channels,": it is YNAB's text, not
  ours to correct. `src/ci/product-name.test.ts` pins it.
- On first start, after 1Password is unlocked, every page shows the notice, one line saying why,
  a link to YNAB's terms and one "I understand" button
  (`web/src/components/ynab-acknowledgement-gate.tsx`, inside the credentials gate).
- The acknowledgement is `data/ynab-acknowledgement.json`: the time and the SHA-256 of the
  notice (`web/src/lib/ynab-acknowledgement.ts`). A different notice is not acknowledged, so a
  new text from YNAB asks again. `GET /api/acknowledgement` gives the state and the hash;
  `POST /api/acknowledgement` records it only for the hash the server holds now (409 otherwise),
  so a tab can acknowledge only the text it showed.
- The server holds the rule without the screen. `getYnabToken()`, where every YNAB call takes its
  token, and `startSyncJob()`, before it reserves a job, throw `ApiError(428)` with a fixed text
  until the notice is acknowledged. 428 (Precondition Required), not 409: the sync routes' 409
  already means "attach to the running job", and the dashboard's means a configuration message.
- Demo mode skips the notice: the demo talks only to its stand-in on this machine, never to
  YNAB's API. The README recording and stills are unchanged.

**Alternatives considered.**
- *A yes/no prompt in `npm run app` before the server starts.* Less code, but it covers only that
  launcher: `npm run dev:web`, and an app started without a terminal, would never show it, and a
  start without a terminal would have to refuse.
- *A screen with no server-side check.* Then "before the application will function" would hold
  only for a person using the screen; a request from anything else would still reach YNAB.
- *The footer.* It is shown, but nobody acknowledges it, and it already carries a different text.
- *Asking YNAB first.* The owner chose not to contact YNAB.

**Consequences.**
- A new install shows one more screen, once. Removing `data/ynab-acknowledgement.json` shows it
  again.
- Every YNAB-bound route answers 428 before the acknowledgement, whatever calls it. A new route
  that reaches YNAB is covered as long as it takes the token through `getYnabToken()`.
- Tests that reach YNAB's token or start a job set the acknowledgement: the scenario harness
  writes it into each scenario root, and the e2e global setup acknowledges through the route.
- If YNAB changes its text, `YNAB_THIRD_PARTY_ACKNOWLEDGEMENT` and its pin change together, and
  every install asks again.
