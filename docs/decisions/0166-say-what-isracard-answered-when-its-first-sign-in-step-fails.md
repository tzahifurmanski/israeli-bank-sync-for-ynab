# 166. Say what Isracard answered when its first sign-in step fails

- **Status:** Active
- **Date:** 2026-12-22
- **Area:** Providers and patches

**Context.** A Sync all on 2026-12-22 failed all four Isracard cards, on two separate logins, with
only "unknown error during login" on the screen and in the log. Both logins had synced three days
earlier, and the other banks in the same run were fine. The library throws that text in one place:
the sign-in's first request, `ValidateIdData` (the ID and card digits, before the password), came
back empty, without a `Header`, with a `Header.Status` other than `1`, or without its bean. It
drops the answer, so nothing recorded says which, and the cause could not be established. What the
text does rule out: a 429 or "Block Automation" body and a page that is not JSON each throw their
own message, and the password was never sent.

**Decision.**
- Patch hunk 10 (`base-isracard-amex.js`, `login`) adds the answer's shape to the error:
  `(ValidateIdData: empty answer | no Header | Header.Status N | no ValidateIdDataBean)`. A status
  that is not a number of at most three digits reads "not a number". The bank's own text is never
  included, because it could echo the ID or the card.
- `describeScraperError` turns the text, for Isracard and Amex only, into a readable message: the
  step that failed, that the password was not sent, and how to tell the bank's trouble from ours.
- The type stays `unknown`. The sync screen's Retry is still offered, and nothing retries by itself
  (DECISIONS #96, #106).

**Alternatives considered.**
- **An automatic retry.** The cause is unknown and each sign-in feeds Isracard's bot score.
- **Classify it as `blocked`.** That would hide Retry and tell the user to wait days, on a guess.
- **Include `Header.Message`.** It would explain the most, but it is bank text of unknown content in
  the log and on the screen. Reconsider it if a status alone does not explain a repeat.
- **Read the response from outside the library, as `login-check.ts` does for Cal.** More code for
  the same fact, and it must read a body before the browser closes.

**Consequences.** One more hunk to carry on an upgrade; `patches.test.ts` runs the real `login` on
a fake page for each answer. The next failure of this kind names a status: record what it turns
out to mean here or in the decision that acts on it.
