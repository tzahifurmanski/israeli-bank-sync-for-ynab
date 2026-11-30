# 126. A rule's target account name matches the budget after whitespace normalisation

- **Status:** Active
- **Date:** 2026-11-27
- **Area:** Sync and matching
- **Amends:** [#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md), [#92](0092-config-examples-are-templates-only-the-live-files-are-read.md)

**Context.** Provider rules name a transfer target by the YNAB account name, and the worker
compared the two byte for byte. Twice a purely cosmetic change in the budget (a double space
collapsed, a trailing space) made a target miss. Since decision 36 a miss fails the provider's
accounts loudly, so nothing was silent any more, but the user still had to hand-edit a rules file
for a change nobody meant as a rename (YNA-64).

**Decision.**

1. One exported normaliser, `normalizeAccountName` in `src/sync/account-names.ts`: Unicode NFC,
   every run of whitespace (a non-breaking space included) collapsed to one space, trimmed. It is
   applied to BOTH sides, the rule's text and the budget's account name, and to nothing else.
   Case, punctuation and the `(A)`/`(OZ)` suffix still have to match, so a real rename or a
   changed suffix fails loud exactly as before.
2. Every site that resolves a target name goes through `lookupTarget` over a `TargetIndex` built
   once per run by `indexAccounts`: the open-accounts map and the closed-accounts set in
   `runSyncJob`, the up-front validation (`collectTransferTargetRefs` refs), and
   `resolveDirectives`. `account-names.test.ts` scans the source and fails a raw-name comparison
   (a lookup keyed by a target name, an equality on one, a map keyed by an account name).
3. When two open accounts normalise to the same name, a target that matches them is AMBIGUOUS. It
   never resolves, even when the rule's text equals one of them byte for byte, because the code
   must not guess. The provider's accounts fail with a `config` error whose text says
   "(ambiguous: more than one open YNAB account has this name)" and advises renaming one account.
   A closed twin does not count.
4. The transfer row shows the budget's own spelling of the account name, not the rule's text.
5. `scripts/check-provider-rule-targets.ts` is a read-only preflight (`--run` to act; without it
   the script only prints its plan). Its logic is the pure `checkRuleTargets` in
   `src/sync/rule-target-check.ts`, which uses the same `lookupTarget`. It reports each target as
   resolved, resolved after whitespace normalisation (tidy the file), ambiguous, or missing with
   close names, prints account names and rule locations only, and exits 1 when anything is
   missing or ambiguous.

**Alternatives considered.** Case-folding and ignoring the suffix too: rejected, because a
changed `(S)`/`(A)` suffix can be a different account, and guessing a transfer target moves
money to the wrong place. Matching by account id: the config would have to hold ids, which the
user cannot read or retype. Reusing `findCategoryByName`'s normaliser: it lower-cases and strips
emoji, which is too loose for account names, so a separate function was kept. Letting an exact
match win over a whitespace twin: rejected, the ticket asks for no guessing.

Folding zero-width characters and direction marks (U+200B, U+200E, U+200F) as well: not done. They are not whitespace, a name that differs only by one is rare, and it fails loud with the close name listed, which is the intended behaviour for anything the rule does not name.

**Consequences.** A cosmetic rename in the budget no longer breaks the rules, and the preflight
tells the user which names to tidy. Two accounts that differ only in whitespace now block the
rules that name them until one is renamed. Any new site that resolves a target name must use
`lookupTarget`, or the source guard fails.
