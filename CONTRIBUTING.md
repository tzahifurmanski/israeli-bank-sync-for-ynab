# Contributing

Thanks for taking an interest. This page says what a change needs before it can be merged. [AGENTS.md](AGENTS.md) holds the full set of working rules, and [docs/README.md](docs/README.md) maps the other documents.

By taking part you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Set up

- Node.js 22 or later. `.nvmrc` pins 26, which is the version CI runs.
- `npm install` does not download Chrome for Puppeteer (`.puppeteerrc.cjs` sets `skipDownload`). The tests and the demo do not need it.
- A real sync needs the Chrome that Puppeteer pins. Install it once with `npx puppeteer browsers install chrome`, then check that it launches (see [setup](docs/reference/setup-and-integrations.md)).
- `npm install` also applies the patch to the scraper library (`patch-package`).

## Run the checks

Run these before you open a pull request. CI runs the same ones, on Linux only, so on a Mac your own run is the only one on macOS.

```bash
npm run lint
npm run typecheck
npm run format:check
npm test                                     # every suite
npm run test:sync -- src/sync/matcher.test.ts   # one sync test file
npm run test:sync -- src/ci                  # the docs and process guards
npm run test --workspace=web                 # web unit tests
cd web && npx vitest run src/scenarios       # the cross-layer scenario suite
```

The end-to-end suite is Playwright. It starts its own servers on a temporary project root, so it needs no credentials. If something already listens on port 3141, run it on other ports:

```bash
E2E_PORT=3951 E2E_REALSYNC_PORT=3952 npx playwright test --config web/playwright.config.ts
```

After a Playwright run, restore the one generated file Next rewrites: `git checkout -- web/next-env.d.ts`.

`npm run test:coverage` runs the suites with the coverage gates. The thresholds only go up.

## Working rules

- **Branch and pull request.** Never commit to `main`. Branch from it, open a pull request, and merge only when the CI checks (`unit-gates`, `unit-utc`, `unit-node22`, `e2e`) are green. A pull request that changes only documents skips all of them but `unit-gates`; a skipped check counts only when the `changes` check is green.
- **Tests.** Cover every line you add or change. A new test must fail without your change: remove the change and watch the test go red. Build test data with the helpers in `src/sync/test-support`; do not write new ad hoc ones.
- **Decisions.** A design decision gets a record: copy `docs/decisions/TEMPLATE.md` to a new file under `docs/decisions/`, numbered 1000 plus the number of the issue, or of your pull request when there is no issue. The guard test in `src/ci/docs-guards.test.ts` checks it.
- **Docs stay in step.** That same guard test checks that `docs/reference/module-map.md` lists exactly the source files, and that the route table in `docs/ARCHITECTURE.md` matches the API routes. Adding, renaming or deleting a module or route means updating its row.
- **Status page.** If your change alters what works, fixes or finds a known issue, or changes the plan, update [docs/STATUS.md](docs/STATUS.md) in the same pull request. It describes the current state, so add no dated entry. A change users will notice also gets an entry, in a file of its own under [changelog.d/](changelog.d/README.md). Do not edit `CHANGELOG.md`: a release collects the entries there.
- **Releases.** Releases follow the procedure in [docs/reference/dev-process.md](docs/reference/dev-process.md#release).
- **Commit messages** use the conventional form, such as `fix(sync): ...` or `docs: ...`.

## No personal data

This project handles bank data, so the repository must never contain any of it. Do not put the following in code, tests, docs, commit messages, branch names, pull requests or issues:

- real names, card or account numbers, account ids, employers or places;
- real transactions, merchants or amounts;
- credentials, tokens, API keys or 1Password item contents.

Use the pseudonyms the project already uses: the people are Alex and Sam, and the cards are 7101 to 7109. Make up any other value. The only real name in the repository is the copyright holder's, in the licence notices, the package manifests and the grant below. When you report a problem, never paste real bank output, a real session file or a real log into an issue. Describe its shape with invented values instead.

## Security problems

Do not open a public issue for a security problem. Follow [SECURITY.md](SECURITY.md).

## Changes to the scraper

CI cannot reach a bank. A change to the scraper patch (`patches/`) or to the pinned `israeli-bank-scrapers` version therefore needs a real one-account sync, run by a maintainer, before it is merged. Say in the pull request what you changed and why, and expect the maintainer to run that sync.

## Licensing of contributions

The project is licensed under AGPL-3.0-only (see [LICENSE](LICENSE)). By submitting a contribution you agree that:

1. it is licensed under AGPL-3.0-only, like the rest of the project;
2. you also grant the project maintainer and copyright holder, Tzahi Furmanski, a perpetual, worldwide, non-exclusive, royalty-free, irrevocable licence to use, modify, sublicense and relicense your contribution under other terms, including commercial terms;
3. you have the right to submit it. If your employer or anyone else has rights in the work, you have their permission.

The second point exists so that the maintainer can offer the project under additional licences, such as the commercial licence the [README](README.md#commercial-licensing) describes. You keep the copyright in your contribution.

Please sign off each commit with `git commit -s`. The `Signed-off-by` line confirms the [Developer Certificate of Origin](https://developercertificate.org/).
