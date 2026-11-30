# 110. Take contributions under AGPL with a relicensing grant, and publish a disclaimer

- **Status:** Amended by [#139](0139-name-the-copyright-holder-and-offer-a-commercial-licence-beside-agpl-3-0-only.md)
- **Date:** 2026-11-27
- **Area:** Documentation
- **Since then:** The relicensing grant names the maintainer and copyright holder, and the Disclaimer is one not-affiliated paragraph plus short points on own accounts, locked accounts, wrong imports, local data, financial advice, the OneZero certificate and liability ([#139](0139-name-the-copyright-holder-and-offer-a-commercial-licence-beside-agpl-3-0-only.md)).

**Context.** The repository is being prepared for publication under AGPL-3.0-only (YNA-181). Readers will be strangers. Two things follow. First, if outside people contribute code under AGPL alone, the maintainer holds only an AGPL licence to that code and cannot later offer the project under any other terms, such as a commercial licence. Second, the project signs in to people's own bank accounts, which a bank's terms of use may forbid, and it names real companies. A stranger needs to be told plainly what the project is and is not.

**Decision.**
- `CONTRIBUTING.md` states that a contribution is licensed under AGPL-3.0-only and that the contributor also grants the maintainer a perpetual, worldwide, non-exclusive, royalty-free, irrevocable licence to use, modify, sublicense and relicense it under other terms, including commercial ones. The contributor confirms they have the right to submit it. The reason is stated in the document: the maintainer can offer the project under additional licences.
- A `Signed-off-by` line on each commit (the Developer Certificate of Origin) is requested, not enforced by a bot.
- The README carries a Disclaimer section before the License section: independent project, no affiliation with or endorsement by YNAB or any named bank or card company, automated sign-in may conflict with a provider's terms and may trigger its automated-access blocks, rows are imported only after approval but the user answers for them, no warranty.
- `CODE_OF_CONDUCT.md` is the Contributor Covenant 2.1, unchanged except for the enforcement contact, which names no person and no email address.
- `CONTRIBUTING.md` also states the no-personal-data rule for everything contributed or reported.
- `src/ci/community-docs.test.ts` keeps these in place: the Disclaimer, the relicensing grant, the personal-data rule, the Covenant title, and no email address in the README, CONTRIBUTING.md or CODE_OF_CONDUCT.md.

**Alternatives considered.**
- AGPL inbound with no grant. Simplest for contributors, but it closes the door on any other licence for contributed code for good.
- A signed contributor licence agreement through a bot. It is the stronger legal instrument, but it adds a service, an account and a signing step before a first small fix. For a project this size the grant in the guide plus a DCO sign-off is proportionate. It can be tightened later, and for the contributions made until then the grant already covers the maintainer.
- A copyright assignment. Rejected: it asks more of the contributor than relicensing needs.
- No disclaimer, relying on the licence's warranty text. Rejected: the warranty text does not mention the terms-of-use risk, which is the one a user is most likely to miss.

**Consequences.** Every contribution carries the grant from the moment it is submitted, so the guide must keep saying so, and the guard fails if the word is removed. A change to the licensing wording is a new decision. The enforcement contact depends on GitHub's private security advisories being enabled for the repository.
