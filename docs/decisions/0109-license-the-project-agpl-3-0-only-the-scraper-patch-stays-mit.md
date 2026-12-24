# 109. License the project AGPL-3.0-only; the scraper patch stays MIT

- **Status:** Amended by [#139](0139-name-the-copyright-holder-and-offer-a-commercial-licence-beside-agpl-3-0-only.md), [#1081](1081-only-the-review-mcp-server-ships-as-an-npm-package.md)
- **Date:** 2026-11-27
- **Area:** CI and process
- **Since then:** The licence is unchanged, but the owner is now named as copyright holder (README, a root `NOTICE`, `author` in every manifest), the manifests carry the public repository's address, a commercial licence is offered on request beside AGPL-3.0-only, and `THIRD_PARTY_NOTICES.md` names the dependency licences that are not permissive ([#139](0139-name-the-copyright-holder-and-offer-a-commercial-licence-beside-agpl-3-0-only.md)). The review workspace can now be published with the project licence and notices. See [#1081](1081-only-the-review-mcp-server-ships-as-an-npm-package.md).

**Context.** The repository is private and carried "Private - All rights reserved". It is being prepared for publication (YNA-180), so it needs a licence before anyone can lawfully use or build on it. The owner wants reuse of the code to stay open and wants commercial reuse deterred. The project is not public yet.

**Decision.**

- The project is licensed **AGPL-3.0-only**. `LICENSE` at the root is the unmodified GNU AGPL v3 text, so licence detection recognises it. Every workspace `package.json` (the root, `web/` and both MCP servers) declares `"license": "AGPL-3.0-only"`, and `src/ci/license-metadata.test.ts` holds that, the AGPL `LICENSE` header and the notices file below.
- Both MCP server packages are `"private": true`. They rely on the root postinstall patch and must never be published to npm by accident. The manifests carry no `author` and no repository URL; the URL is set when the repository is published.
- `patches/israeli-bank-scrapers+*.patch` modifies MIT-licensed code and stays under MIT. `THIRD_PARTY_NOTICES.md` carries the MIT notice for it, the shadcn/ui notice for the components under `web/src/components/ui/`, and points to each font family's own `OFL.txt`. New vendored or copied code gets an entry there.
- Contributions will need a contributor agreement. That, the contributing guide and the disclaimer are separate tickets and are not part of this decision.

**Alternatives considered.**

- **MIT or Apache-2.0:** permissive, so anyone could close the code or sell a hosted copy without sharing changes. That does not meet the aim of keeping reuse open.
- **GPL-3.0:** keeps distributed copies open, but a hosted modified copy need not share its source. AGPL closes that gap.
- **A source-available licence that forbids commercial use** (for example PolyForm Noncommercial): deters commercial reuse most strongly, but it is not an open-source licence, and many people will not touch it. Not chosen.
- **Keep it private:** the owner chose to publish.

**Consequences.**

- AGPL-3.0 does **not** forbid commercial use. Anyone may use, sell or host the code commercially if they publish their complete corresponding source, including for network use, under the same licence. The licence deters commercial reuse by those who want to keep their changes closed; it does not prevent commercial reuse.
- Third-party code keeps its own licence. A dependency or copied file under a licence incompatible with AGPL-3.0 must not be added.
- Until contributions are covered by a contributor agreement, the owner should not merge outside code.
- Changing the licence later needs every contributor's agreement, so this is cheap to change only while the owner is the sole author. Revisit before the first outside contribution.
