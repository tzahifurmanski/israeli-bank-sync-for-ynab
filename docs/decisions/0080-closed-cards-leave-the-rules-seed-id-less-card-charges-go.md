# 80. Closed cards leave the rules seed; id-less card charges go to Cal-7104

- **Status:** Amended by [#92](0092-config-examples-are-templates-only-the-live-files-are-read.md)
- **Date:** 2026-11-14
- **Area:** Sync and matching
- **Since then:** The rules it changed now live only in the owner's gitignored live file; the committed example is a generic template ([#92](0092-config-examples-are-templates-only-the-live-files-are-read.md)).

**Context.** On 2026-11-14 a Hapoalim sync failed before fetching anything: `provider-rules: transfer target account(s) not found among open YNAB accounts: hapoalim transferRules → "Max - 7101 (A)"; hapoalim ccSplitRule.largerTargetAccount → "VISA - 7102 (A)"`. The live budget's open accounts (`GET /api/ynab/accounts`) no longer held either account id (`aa000001…`, `aa000002…`), so this was not a rename. The owner had closed both cards. This project has no live `config/provider-rules.json`, so the committed seed is the config, and it still targeted both. The fail-loud boot check ([#64](0064-match-a-rule-classified-transfer-to-its-pending.md), scoped per provider by [#36](0036-worker-stops-on-a-signal-or-dead-parent-missing-config.md)) did its job. Its hint, "or rename the account in YNAB", sent the owner looking for a rename that never happened.

Until then, Hapoalim's id-less `כרטיסי אשראי ל` charges came in same-date pairs. The seed's `ccSplitRule` sent the smaller one to `Cal - 7104 (A)` and the larger one to `VISA - 7102 (A)`, and any date without exactly two stayed regular for review.

**Decision.**
1. The seed drops the `מקס איט` → `Max - 7101 (A)` transfer rule and the `ccSplitRule`. A late Max charge lands in review as a regular row, the same way the closed `Checking - Discount` rule was retired earlier.
2. The owner chose to send every `כרטיסי אשראי` charge (both the `ל` and the bare variant, any count per date, either sign) to `Cal - 7104 (A)`. A `cardTransferRules` entry at the end of the Hapoalim list does this, after `^כאל$`. Its pattern is anchored, `^כרטיסי אשראי( ל)?$`, to the only two shapes among the 35 rows on disk. The old by-size rule had a pair guard and the plain card rule has none, so an unknown variant (Cal's full legal name, a refund label) lands in review rather than on Cal-7104. This is the same reason the bare-`ישראכרט` fallback is anchored. The PR #175 security review raised it. The `ccSplitRule` engine and schema stay; only the seed stops using them. Their tests move to an inline config.
3. When an unresolved target names an account that is closed (not deleted) in YNAB, the boot failure marks it `(closed in YNAB)`, and the advice depends on the targets' state:
   - Only missing names: the text is unchanged, byte for byte ("Fix the name …, or rename the account in YNAB.").
   - Only closed accounts, as in this incident: "Remove or retarget the rule … or reopen the account in YNAB." It never mentions a rename.
   - Both: the rename advice, plus a sentence saying a marked target needs its rule removed or retargeted.
4. Both cards also leave the owner's live `config/accounts.json`, so the dashboard stops offering them. Their session files stay on disk, and their 1Password items stay too, because the MCP servers and the migration still read them.

**Alternatives considered.**
- **Leave `כרטיסי אשראי` rows for review** (drop the rule without replacing it): safe if a final VISA-7102 statement still arrives, but every Cal-7104 payment would need a manual transfer. The owner chose the rule.
- **A live `config/provider-rules.json` override:** it would fix this machine only, and the seed would keep naming two closed accounts. Since the seed is the live config here, the change belongs in the seed. This is the precedent set by the September 2026 renames (PR #53).
- **Skipping closed targets at boot instead of failing:** this would bring back the silent per-row degradation that #64 removed. A closed target is still config drift, and the owner should hear about it.

**Consequences.**
- If a last VISA - 7102 statement ever reaches Hapoalim, it shows up as a transfer to Cal - 7104 in review. The owner fixes that one row there.
- If the owner reopens either card, the rules come back from git history, together with the two `accounts.json` mappings recorded in `docs/STATUS.md`.
- The CLAUDE.md "CC payments" rule now reads `כרטיסי אשראי` → Cal-7104.
