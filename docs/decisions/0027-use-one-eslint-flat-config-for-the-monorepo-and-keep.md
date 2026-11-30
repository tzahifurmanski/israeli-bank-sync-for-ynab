# 27. Use one ESLint flat config for the monorepo and keep Prettier

- **Status:** Amended by [#38](0038-use-one-root-typecheck-program-treat-a-slow-port-as-taken.md)
- **Date:** 2026-09-02
- **Area:** CI and process
- **Original title:** ESLint 10 flat config for the whole monorepo; Prettier stays (2026-09-02)
- **Since then:** The separate typecheck programs for scripts and sync were merged into one ([#38](0038-use-one-root-typecheck-program-treat-a-slow-port-as-taken.md)).

**Decision:** one root `eslint.config.mjs` (ESLint 10 + typescript-eslint 8, type-aware) covering `src/`, `scripts/`, both MCP servers and `web/` — including tests, `e2e/` and the tool configs — replaces the two legacy `.eslintrc.json` files and web's `next lint`. Prettier remains the formatter, unchanged (no Tailwind class-sorting plugin — the owner's call: keep the migration focused; trivial to add later). `web/tsconfig.eslint.json` doubles as the web workspace's `typecheck` config, and `scripts/` gets `typecheck:scripts`.

**Why ESLint + typescript-eslint over Biome:** this codebase is async/fs/API-heavy and leans on the type-aware rules (`no-floating-promises`, `no-misused-promises`, `no-unsafe-*`, typed `prefer-nullish-coalescing`) — the migration itself found 8 un-awaited promises in the web app. Biome's own type inference covers only part of that. Speed is not the constraint (lint is ~15s).

**Why not keep ESLint 8 + `next lint`:** ESLint 8 has been EOL since Oct 2024, `next lint` prints "deprecated, removed in Next 16" (the Next plugin was not even installed — the "Next.js plugin was not detected" warning), and its parser errors came from a structural mismatch (`web/tsconfig.json` excludes tests) that only a lint-specific tsconfig fixes.

**Why explicit `parserOptions.project` per scope, not `projectService`:** the TS project service only discovers files named `tsconfig.json`; `web/tsconfig.json` must keep excluding tests/e2e so `next build`'s type pass stays app-only; `allowDefaultProject` is capped at a handful of files. Two small lint-only tsconfigs are the honest fix and they double as typecheck configs, so lint and typecheck coverage cannot drift apart.

**Rule posture:** shared rules carried over verbatim; `--max-warnings 0` so warnings cannot creep; tests/e2e turn off ONLY the `any`-flow + `unbound-method` family (untyped mocks and JSON fixtures) — floating promises, hooks, unused vars etc. still apply to tests; react-hooks v7's React-Compiler preset deliberately NOT adopted (own PR, if ever); ESLint 10's `preserve-caught-error` is honoured where the caught error is safe and explicitly opted out (with the reason inline) where it is an `op` exec error whose `.stdout` may hold a secret.

**Lesson recorded (CLAUDE.md):** `eslint --fix` removed two type assertions that were needed (`as HTMLInputElement | null`, `null as unknown` in `vi.hoisted` mocks); only `npm run typecheck` caught it. An auto-fix pass is never done until typecheck is green.

**Simplify/altitude pass outcomes (same PR):** the six inline `preserve-caught-error` opt-outs became ONE `opFailure()` helper in `op-note.ts` (the rule stays on at every call site; the two MCP-server sites keep a uniform one-line opt-out — they live in separate workspaces and must not import from `src/`); the merged-review screens call the pure `getMergedView` directly, so their `useMemo` deps are real and the hook-rule opt-outs are gone; the `any`-flow opt-out was narrowed from all tests to a named list (every Jest test under `src/` and `mcp-servers/` passes with the family on); plain JS files get JS-recommended via `disableTypeChecked` instead of being ignored.

**Known follow-ups:** (1) the single-session `getFilteredTransactions` still reads its inputs from the store — lift it to a pure `getFilteredView` (mirroring `getMergedView`) and drop the last two hook-rule opt-outs; (2) the four typecheck programs (`typecheck:sync`, `typecheck:scripts`, two MCP workspaces) could collapse into `tsc -p tsconfig.eslint.json` — gated on 32 pre-existing type errors in the MCP servers' `Response`-mock tests that nothing typechecks today (ts-jest runs `isolatedModules`); (3) the root `package.json` has no `"type"` while `src/` is run as ESM by every runner — root `"type": "module"` would make the declaration match reality and retire the `scripts/package.json` marker + ts-jest's `extensionsToTreatAsEsm`, but it changes the emit for the 955-test suite, so it is its own PR.
