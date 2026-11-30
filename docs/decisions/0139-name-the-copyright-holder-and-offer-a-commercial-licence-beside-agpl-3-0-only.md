# 139. Name the copyright holder and offer a commercial licence beside AGPL-3.0-only

- **Status:** Active
- **Date:** 2026-11-29
- **Area:** CI and process
- **Amends:** [#107](0107-no-personal-data-anywhere-invented-values-replace-real-rows.md), [#109](0109-license-the-project-agpl-3-0-only-the-scraper-patch-stays-mit.md), [#110](0110-take-contributions-under-agpl-with-a-relicensing-grant.md)

**Context.** The repository is about to be published (YNA-206). [#109](0109-license-the-project-agpl-3-0-only-the-scraper-patch-stays-mit.md) licensed it AGPL-3.0-only but named no copyright holder anywhere, and left `author` and the repository address out of every manifest until publication. [#110](0110-take-contributions-under-agpl-with-a-relicensing-grant.md) took contributions with a relicensing grant to "the project maintainer", a role, not a person, so it never said whom a commercial licence would come from. Its Disclaimer named the terms-of-use risk but not the others a stranger can run into: an account or IP address locked by a bank, a wrong or duplicate import, bank rows kept in plain text on the user's machine, the OneZero certificate the user supplies. `THIRD_PARTY_NOTICES.md` said every other dependency was permissive, which `package-lock.json` does not bear out. Naming a person also runs against [#107](0107-no-personal-data-anywhere-invented-values-replace-real-rows.md), which keeps every real name out of the tree, so the attribution needs an explicit exception.

The owner's wish was no commercial use without their approval. AGPL-3.0 does not give that: it allows commercial use, selling and hosting included, on the condition that the source of a distributed copy, or of a modified copy used over a network, is published under the same licence. What it does give is that anyone who wants to keep their changes closed needs another licence, and only the copyright holder can grant one.

**Decision.**

- The licence stays **AGPL-3.0-only**, and `LICENSE` stays the unmodified GNU text. No document says the AGPL forbids commercial use.
- The copyright holder is the owner, under their real name, as the root `package.json` `author` spells it. The line `Copyright (C) 2026 <author>` is in the README's Licence section and in a new root `NOTICE`, which also gives the product name, the AGPL-3.0-only notice in the GNU form adapted to "version 3 only", and pointers to `LICENSE`, `THIRD_PARTY_NOTICES.md` and the commercial offer. No email address is published anywhere.
- The README offers a **commercial licence** on request ("Commercial licensing"): using the project on terms other than the AGPL's, for example in a closed-source product or a hosted service whose source is not published, needs a separate licence from the copyright holder, asked for through the repository's Discussions or the maintainer's GitHub profile. The relicensing grant of [#110](0110-take-contributions-under-agpl-with-a-relicensing-grant.md) is what makes this possible once there are outside contributions.
- The README's "Name" note says the licence covers the code, not the name: a fork or derived product uses a different name and must not suggest endorsement. It claims no registered trademark.
- `CONTRIBUTING.md`'s grant names the maintainer and copyright holder by the same name.
- **One exception to [#107](0107-no-personal-data-anywhere-invented-values-replace-real-rows.md):** the copyright holder's own chosen name, as copyright holder (README, `NOTICE`), as `author` in the manifests and as the maintainer in the contribution grant, and the public repository's address are deliberate public attribution. Nothing else about the owner is exempt: no email address and no other personal detail (accounts, cards, ids, employer, places, other people). The name stays out of tests, which read it from the root `package.json`, and out of commit messages, branch names and PR text.
- The Disclaimer is one not-affiliated paragraph that keeps the sentences YNAB's API terms give, word for word, plus short plain-language points: own accounts and own risk, a bank's terms and a locked account or IP address, wrong, duplicate or missing imports and the user's duty to review, local data in plain text, not a financial service and not financial advice, the OneZero certificate the user supplies and must have the right to use, and no warranty or liability to the extent the law allows (AGPL sections 15 and 16). It says it is not legal advice.
- Every workspace manifest carries `author` (the name alone), `repository` (the public repository, with `directory` for a workspace), `homepage` and `bugs`. Package names are not changed here.
- `THIRD_PARTY_NOTICES.md` names the dependency licences that are not permissive: LGPL-3.0-or-later (the libvips binaries `sharp` installs for Next.js, optional and per platform), CC-BY-4.0 (`caniuse-lite`, data) and MPL-2.0 (`lightningcss`, development only). All are compatible with distributing the project under AGPL-3.0-only.
- Tests hold this: `src/ci/license-metadata.test.ts` checks the four manifest fields and every licence in `package-lock.json` against a reviewed list and against `THIRD_PARTY_NOTICES.md`; `src/ci/community-docs.test.ts` checks the copyright line, `NOTICE`, the two README subsections, the Disclaimer's points with YNAB's sentence, and the named grant.

**Alternatives considered.**

- **PolyForm Noncommercial**, or another source-available licence that forbids commercial use (considered by the owner): the closest to the wish, since every commercial use would need permission. It is not an open-source licence, because the Open Source Definition allows no restriction on a field of use, and many people and companies will not contribute to or adopt code under it. [#109](0109-license-the-project-agpl-3-0-only-the-scraper-patch-stays-mit.md) set it aside for the same reasons, and the owner kept AGPL-3.0-only with a commercial offer.
- **AGPL alone, with no commercial offer** (the state before this decision): honest, but it gives someone who wants a closed or hosted use no route to the owner.
- Noted when this record was written, not raised by the owner: **AGPL plus an added "no selling" term**, such as the Commons Clause. The result is no longer the AGPL, and the AGPL's section 7 lets a recipient remove a further restriction of that kind, so it would read as a restriction without being a reliable one.

**Consequences.**

- The project can be used commercially by anyone who honours the AGPL; the offer covers only uses that do not. The README must keep saying so, and never that commercial use is forbidden.
- The commercial offer relies on the relicensing grant: a contribution merged without it could not be included in a commercially licensed copy.
- The name appears in the manifests, the README, `NOTICE` and `CONTRIBUTING.md`; the tests read it from the root `package.json`, so a change of holder is one edit there plus those documents.
- A new dependency licence fails `license-metadata.test.ts` until someone checks that it is compatible with AGPL-3.0-only and names it in `THIRD_PARTY_NOTICES.md`.
- The repository address in the manifests is the public one before the repository exists; the links work once it is published.
