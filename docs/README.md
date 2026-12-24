# Documentation map

What each document is for, and whether it is kept current.

Two conventions hold across these documents. "The owner" or "the user" means the person who runs
the app on their own machine with their own accounts; "the maintainer" owns the repository. In the
decision records, `PR #n`, `#n`, `YNA-n` and short commit hashes point at the project's private
development history (pull requests, an issue tracker and commits that are not public); they are
kept there because they tie a decision to the change that made it, and no other document cites
them ([process.md](process.md#what-is-private)).

## Start here

| If you want to know | Read |
|---|---|
| How the system is built | [ARCHITECTURE.md](ARCHITECTURE.md) |
| Why it is built that way | The [decision records](decisions/); [DECISIONS.md](DECISIONS.md) says how to read them |
| Where a module lives | [reference/module-map.md](reference/module-map.md) |
| How to call the running app's HTTP routes, as a client or an agent | [openapi.yaml](openapi.yaml) |
| How to register the MCP servers, and try the review agent on the demo | [agents.md](agents.md), with the per-client snippets in the [README](../README.md#for-ai-agents) and a project map for agents in [../llms.txt](../llms.txt) |
| How to install and use the app | [../README.md](../README.md) |
| Switching from Caspion or moneyman | [coming-from-caspion-or-moneyman.md](coming-from-caspion-or-moneyman.md) |
| What works today, what does not, and what is planned | [STATUS.md](STATUS.md) |
| How the project is built: agents, approval, checks and what is private | [process.md](process.md) |
| The rules to follow when changing code | [../AGENTS.md](../AGENTS.md), for every coding agent ([../CLAUDE.md](../CLAUDE.md) imports it for Claude Code) |
| Why a sync or an import failed, or where a row went | [reference/observability.md](reference/observability.md#how-to-investigate), with `npm run logs` |
| How a pull request is reviewed, by a person or a model | [../REVIEW.md](../REVIEW.md) |
| What changed in each release | [../CHANGELOG.md](../CHANGELOG.md), and [../changelog.d/](../changelog.d/README.md) for what is not released yet |
| How to contribute, and the terms a contribution is under | [../CONTRIBUTING.md](../CONTRIBUTING.md) |
| Where to ask a question or report a problem | [../SUPPORT.md](../SUPPORT.md) |
| The standard of conduct for the project's spaces | [../CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md) |
| What the project is not, and what use of it risks | The Disclaimer section of [../README.md](../README.md) |

## Living documents

These describe the project as it is now. A change to the code that makes one of them wrong
should change it in the same pull request.

| Document | What it holds |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | The system: processes, the sync pipeline, review and import, state models, routes, data at rest, the security model and its known gaps |
| [openapi.yaml](openapi.yaml) | The app's HTTP API in OpenAPI 3.1: every route under `web/src/app/api`, its parameters, bodies and responses, and the rules a caller must know (loopback and same-origin only, no authentication, a person approves every row) |
| [DECISIONS.md](DECISIONS.md) | How to read, cite and add a decision. `npm run decisions` prints the index, grouped by area, with the status of each |
| [decisions/](decisions/) | One file per decision: context, the decision, what follows from it. [TEMPLATE.md](decisions/TEMPLATE.md) is the form for a new one |
| [process.md](process.md) | How changes are made and checked: agents write, a person approves, guards, CI and review check, and what stays private |
| [agents.md](agents.md) | The two MCP servers and YNAB's own, notes on registering them per client, and a walkthrough of the demo with the review agent proposing and a person approving. `src/ci/agent-docs.test.ts` holds it, the README's snippets and `../llms.txt` to the code |
| [LESSONS.md](LESSONS.md) | The engineering lessons from incidents, each with the mechanism behind it |
| [STATUS.md](STATUS.md) | The current state: what works, the known issues and limits, and what is planned. Not a log: it changes when one of those changes |
| [perf/sync-all-baseline-2026-11.md](perf/sync-all-baseline-2026-11.md) | What a 1-month "Sync all" costs, step by step, on the maintainer's real runs, and one row per change that set out to make it faster |

A test, `src/ci/docs-guards.test.ts`, keeps the mechanical parts honest. The decision index must
be exactly what the decision files' headers render to. The module map must list exactly the
source files, and the architecture document exactly the API routes. Every path, link and
decision reference must resolve. A second test, `src/ci/openapi-guard.test.ts`, holds
`openapi.yaml`'s routes and methods equal to the route files and checks that every reference in
it resolves; it does not compare the shapes with the code. `STATUS.md` must keep its three sections and stay short, with
no dated entries. It cannot check that a description is true.

## Reference

The full detail behind the one-line rules in `AGENTS.md`. Read the matching file before
changing that area.

| Document | Covers |
|---|---|
| [reference/module-map.md](reference/module-map.md) | Every source module, one line each |
| [reference/sync-logic.md](reference/sync-logic.md) | Matching tiers, the ledger, splits, propagation, import rules, YNAB API behaviour |
| [reference/web-gui.md](reference/web-gui.md) | The web app: routes, stores, review screen rules |
| [reference/setup-and-integrations.md](reference/setup-and-integrations.md) | Project structure, MCP servers, patches, configuration, provider rules, credentials |
| [reference/dev-process.md](reference/dev-process.md) | Commands, CI, the merge gate, development rules |
| [reference/observability.md](reference/observability.md) | The log: the record, levels, traces, every event and error code, and how to investigate a failure. `src/ci/observability-docs.test.ts` holds its tables to the code |
| [images/](images/) | The README's screenshots and its demo recording (`demo.gif`), all of demo mode on invented data. Regenerated from a running `npm run demo` by `scripts/demo-screenshots.ts` and `scripts/demo-recording.ts`, never edited by hand; `src/ci/readme-assets.test.ts` checks that each one the README shows exists and stays under 400 KB, and that the recording is a looping GIF on the README's first screen, with alt text, under 5 MB |

## The scraper patches

| Document | Covers |
|---|---|
| [patches/README.md](patches/README.md) | Overview of the library patch and its ten hunks |
| [patches/UPSTREAM.md](patches/UPSTREAM.md) | Per hunk: what it does, why, upstream status, and when it can be dropped |
| [patches/israeli-bank-scrapers-enddate.md](patches/israeli-bank-scrapers-enddate.md) | The end-date change in depth |

## Historical records

Kept for the reasoning they hold. They describe a plan at a point in time and are **not**
updated when the code moves on. Do not treat them as a description of the current system.

| Path | What it is |
|---|---|
| [design/real-sync-pipeline.md](design/real-sync-pipeline.md) | The design, as proposed before it was built, for starting a real bank sync from the web app. It was built; decision 17 records the outcome |
