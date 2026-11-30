/**
 * Shared Jest config for the MCP server workspaces (`mcp-servers/*`).
 *
 * Each server's `jest.config.js` spreads this and supplies only its own
 * `coverageThreshold` — the same shape as the `tsconfig.json` → `tsconfig.base.json`
 * split those workspaces already use. `.mjs` because `mcp-servers/` has no
 * package.json of its own, so a plain `.js` here would be read as CommonJS.
 *
 * @type {import('jest').Config}
 */
export default {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/*.test.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        useESM: true,
        isolatedModules: true,
      },
    ],
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.test.ts',
    // Thin stdio bootstrap — connects the transport at module load, untestable
    // by design (no runtime import of the SDK transport in unit tests).
    '!src/index.ts',
    // Test-only fixture builders (mirrors src/sync/test-support's exclusion) — never
    // shipped (tsconfig `exclude`) and never imported by production code.
    '!src/test-support/**',
  ],
  coverageDirectory: 'coverage',
  // `text` feeds the CI log; `json-summary` feeds scripts/check-coverage-drift.ts. No `lcov`:
  // it also renders a full HTML report nothing consumes.
  coverageReporters: ['text', 'json-summary'],
};
