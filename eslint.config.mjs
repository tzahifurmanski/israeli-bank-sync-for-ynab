// ESLint flat config for the whole monorepo: src/, scripts/, mcp-servers/*, web/.
// Two type-aware scopes, each naming an explicit lint tsconfig (`parserOptions.project`,
// NOT `projectService`) — rationale and the tsconfig layout: docs/DECISIONS.md #27.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import nextPlugin from '@next/eslint-plugin-next';
import globals from 'globals';

const tsconfigRootDir = import.meta.dirname;

// Three documented invariants, enforced at the import site:
//  - `child_process` is imported only where a process is legitimately run (the allow-list below);
//    every `op` call goes through src/credentials/op-exec.ts.
//  - a file is written only through `writeJsonAtomic` (src/sync/write-json-atomic.ts) — a bare
//    `writeFile`/`writeFileSync` can truncate a live store or leave raw bank rows world-readable.
//  - a file is appended to only by the log file's one writer (src/sync/log-file.ts), which
//    redacts every line, rotates and keeps the file owner-only (DECISIONS #125).
// `no-restricted-imports` is ONE rule key, so each override block restates the parts that still
// apply. Limits: it sees `import { writeFile } from 'fs'` and `import * as fs from 'fs'`, but
// not `import fs from 'fs'; fs.writeFileSync(…)`, `require()` or a dynamic import.
const CHILD_PROCESS_PATHS = ['child_process', 'node:child_process'].map((name) => ({
  name,
  message:
    'Run processes only from the files allow-listed in eslint.config.mjs; run `op` through src/credentials/op-exec.ts.',
}));
const FS_MODULES = ['fs', 'node:fs', 'fs/promises', 'node:fs/promises'];
const FS_WRITE_NAMES = ['writeFile', 'writeFileSync'];
const FS_APPEND_NAMES = ['appendFile', 'appendFileSync', 'createWriteStream'];
/** One entry per fs module (the rule matches a module by name), naming every restricted API. */
const fsPaths = ({ fsWrite, fsAppend }) => {
  const importNames = [...(fsWrite ? FS_WRITE_NAMES : []), ...(fsAppend ? FS_APPEND_NAMES : [])];
  if (importNames.length === 0) return [];
  return FS_MODULES.map((name) => ({
    name,
    importNames,
    message:
      'Write JSON through writeJsonAtomic (src/sync/write-json-atomic.ts) and log through logEvent (src/sync/log-file.ts, the one appender); any other write belongs on the allow-list in eslint.config.mjs.',
  }));
};
const restrictedImports = ({ childProcess, fsWrite, fsAppend = true }) => [
  'error',
  { paths: [...(childProcess ? CHILD_PROCESS_PATHS : []), ...fsPaths({ fsWrite, fsAppend })] },
];

// Rules shared by every TypeScript scope (carried over from the legacy .eslintrc.json files).
const sharedRules = {
  '@typescript-eslint/explicit-function-return-type': 'warn',
  '@typescript-eslint/no-unused-vars': [
    'error',
    { argsIgnorePattern: '^_', ignoreRestSiblings: true },
  ],
  '@typescript-eslint/no-explicit-any': 'error',
  '@typescript-eslint/prefer-nullish-coalescing': 'error',
  '@typescript-eslint/prefer-optional-chain': 'error',
  'no-console': ['warn', { allow: ['warn', 'error'] }],
  'no-restricted-imports': restrictedImports({ childProcess: true, fsWrite: true }),
};

// The `any`-flow family: keeps untyped values out of PRODUCTION code paths. Switched off
// only where `any` is the material itself — untyped SDK glue, Next's webpack hook, and the
// specific test files built on untyped mocks/fixtures (see the last block).
const anyFlowOff = {
  '@typescript-eslint/no-unsafe-assignment': 'off',
  '@typescript-eslint/no-unsafe-member-access': 'off',
  '@typescript-eslint/no-unsafe-call': 'off',
  '@typescript-eslint/no-unsafe-argument': 'off',
  '@typescript-eslint/no-unsafe-return': 'off',
};

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      '**/.next-realsync/**',
      // Whole-repo copies with no project of their own.
      '.claude/worktrees/**',
      'web/next-env.d.ts',
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,

  // Plain JS (this file, jest/postcss configs, any future script): JS-recommended only —
  // there is no TS project to type-lint it against.
  {
    files: ['**/*.{js,mjs,cjs}'],
    ...tseslint.configs.disableTypeChecked,
  },
  // Puppeteer's project configuration is a CommonJS file (`module.exports`), read by its installer.
  {
    files: ['**/*.cjs'],
    languageOptions: { sourceType: 'commonjs', globals: globals.node },
  },

  // ── Root scope: src/, scripts/, mcp-servers/*/src (incl. their tests) ──────────────
  {
    files: ['src/**/*.ts', 'scripts/**/*.ts', 'mcp-servers/*/src/**/*.ts'],
    languageOptions: {
      parserOptions: { project: './tsconfig.eslint.json', tsconfigRootDir },
      globals: globals.node,
    },
    rules: sharedRules,
  },

  // scripts/ are CLIs: console output is their interface. Everything else (the `any`-flow
  // family, explicit return types, no `any`) applies — sync-cli.ts and app.ts handle credentials.
  {
    files: ['scripts/**/*.ts'],
    rules: { 'no-console': 'off' },
  },

  // ── Web scope: the Next.js app, its Vitest tests, e2e/ and the tool configs ────────
  {
    files: ['web/**/*.ts', 'web/**/*.tsx'],
    languageOptions: {
      parserOptions: { project: './web/tsconfig.eslint.json', tsconfigRootDir },
      globals: { ...globals.browser, ...globals.node },
    },
    plugins: {
      'react-hooks': reactHooks,
      '@next/next': nextPlugin,
    },
    settings: { next: { rootDir: 'web/' } },
    rules: {
      ...nextPlugin.configs.recommended.rules,
      ...nextPlugin.configs['core-web-vitals'].rules,
      ...sharedRules,
      // Components: return types are inferred; requiring them is noise in TSX.
      '@typescript-eslint/explicit-function-return-type': 'off',
      // Only the two classic hooks rules — NOT v7's React-Compiler preset (that would add a
      // wave of new findings; adopt it deliberately, in its own PR, if ever).
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      // `onClick={async () => …}` is idiomatic React; keep the promise checks elsewhere.
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } },
      ],
    },
  },

  // The global error screen's way back is a plain `<a href="/">`, a full page load: it renders
  // when the root layout failed, and a client-side `Link` to the address already open (the
  // dashboard failing on `/`) would change nothing. No other file may.
  {
    files: ['web/src/app/global-error.tsx'],
    rules: { '@next/next/no-html-link-for-pages': 'off' },
  },

  // Next types the webpack `config` callback parameter as `any`; the alias block is nothing
  // but member access on it. Everything else in the file is still fully linted.
  {
    files: ['web/next.config.ts'],
    rules: anyFlowOff,
  },

  // All tests (Jest + Vitest), the Playwright specs and the Vitest setup: async fakes and
  // `expect(obj.method)` are the norm. Floating promises, await-thenable, hooks, unused
  // vars and the `any`-flow family still apply — a mock whose shape drifts from the real
  // type is exactly what that family catches.
  {
    files: ['**/*.test.ts', '**/*.test.tsx', 'web/e2e/**/*.ts', 'web/vitest.setup.ts'],
    rules: {
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/unbound-method': 'off',
    },
  },

  // The `any`-flow opt-out, scoped to where untyped mocks/fixtures ARE the test: the
  // Playwright specs (JSON fixtures + `page.route` bodies), the API-route tests (mocked
  // Next/store modules) and these named component/store tests. Every Jest test under
  // src/ and mcp-servers/ passes with the family ON. Add a file here only after trying
  // to type its mock — and remove it when that happens.
  {
    files: [
      'web/e2e/**/*.ts',
      'web/src/app/api/**/*.test.ts',
      'web/src/components/dashboard/sync-progress.test.tsx',
      'web/src/components/pickers/payee-autocomplete.test.tsx',
      'web/src/components/review/transaction-row.test.tsx',
      'web/src/stores/session-store.review.test.ts',
      'web/src/stores/session-store.propagation.test.ts',
    ],
    rules: anyFlowOff,
  },

  // ── Allow-lists for the two import restrictions (each entry says why) ──────────────
  // child_process: the only places a process is spawned. No file ever needs both exceptions.
  {
    files: [
      // The ONE `op` runner: argv-only execFileSync, secrets on stdin.
      'src/credentials/op-exec.ts',
      // Spawns the detached sync worker (scripts/sync-cli.ts).
      'web/src/lib/sync-jobs.ts',
      // The launcher: runs `op`/`next`, spawns the server.
      'scripts/app.ts',
      // The login service (DECISIONS #182): what the agent runs spawns the server, and the
      // command that installs it runs `launchctl` (argv only).
      'scripts/service-start.ts',
      'scripts/service.ts',
      // The demo launcher (DECISIONS #129): builds, spawns `next start`, reads `ps`, opens the browser.
      'scripts/demo.ts',
      // A separate npm package with its own per-field `op read` (the MCP server cannot
      // import src/credentials); documented in docs/reference/setup-and-integrations.md.
      'mcp-servers/israeli-banks/src/scraper-client.ts',
      // The YNAB API client keeps its own bounded `op read` of the token, as it had when it lived
      // in the YNAB MCP server's package (DECISIONS #156); its tests mock child_process before
      // importing it.
      'src/ynab/ynab-client.ts',
      // The stand-in launcher src/ci/launcher-signals.test.ts runs: spawns a stand-in server.
      'src/launcher/test-support/signal-fixture.ts',
      // The stand-in demo launcher src/ci/demo-launcher.test.ts runs: a stand-in server, and ps.
      'src/launcher/test-support/demo-fixture.ts',
      // The local push guard: runs git and gitleaks (argv only) to scan outgoing commits.
      'src/ci/git-guard.ts',
      // The maintainer's hand check of `npm audit` against the accepted advisories (argv only).
      'scripts/audit-accepted.ts',
      // The build stamp's commit: one bounded `git rev-parse` (argv only), from the web build and
      // the launcher (DECISIONS #140).
      'src/launcher/git-head.ts',
      // Posts macOS notifications via bounded argv-only `osascript` when no app tab is open.
      'web/src/lib/notifications.ts',
    ],
    rules: { 'no-restricted-imports': restrictedImports({ childProcess: false, fsWrite: true }) },
  },
  // writeFile: nothing but the atomic JSON writer itself, the demo root's one non-JSON file
  // (its throwaway OneZero PEM, DECISIONS #129), and the release step that writes CHANGELOG.md.
  {
    files: ['src/sync/write-json-atomic.ts', 'src/demo/demo-root.ts', 'scripts/changelog.ts'],
    rules: { 'no-restricted-imports': restrictedImports({ childProcess: true, fsWrite: false }) },
  },
  // writeFile: the launchd agent file, XML and not a store (DECISIONS #182). It is written to a
  // temporary file and renamed into place.
  {
    files: ['src/launcher/service-command.ts'],
    rules: { 'no-restricted-imports': restrictedImports({ childProcess: true, fsWrite: false }) },
  },
  // appendFile: nothing but the log file's one writer, which redacts each line as it appends.
  {
    files: ['src/sync/log-file.ts'],
    rules: {
      'no-restricted-imports': restrictedImports({
        childProcess: true,
        fsWrite: true,
        fsAppend: false,
      }),
    },
  },
  // Tests and e2e seed fixtures in temp dirs / spawn the CLIs they test; neither is production
  // code that can corrupt a live store.
  {
    files: ['**/*.test.ts', '**/*.test.tsx', 'web/e2e/**/*.ts', 'web/vitest.setup.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },

  // Must be last: turns off every stylistic rule Prettier owns.
  prettier
);
