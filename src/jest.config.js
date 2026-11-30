/** @type {import('jest').Config} */
export default {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  roots: ['<rootDir>'],
  testMatch: ['**/*.test.ts'],
  extensionsToTreatAsEsm: ['.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        useESM: true,
        tsconfig: '<rootDir>/tsconfig.jest.json',
      },
    ],
  },
  collectCoverageFrom: [
    '**/*.ts',
    '!**/*.test.ts',
    // Shared test fixtures: builders, no source to cover.
    '!**/test-support/**',
  ],
  coverageDirectory: 'coverage',
  // `text` feeds the CI log; `json-summary` feeds scripts/check-coverage-drift.ts. No `lcov`:
  // it also renders a full HTML report nothing consumes.
  coverageReporters: ['text', 'json-summary'],
  // Rule: thresholds = floor(measured − 1) per metric (AGENTS.md, coverage ratchet).
  // `npm run coverage:drift` fails when a threshold falls more than 2 points behind measured.
  coverageThreshold: {
    global: {
      statements: 98,
      branches: 93,
      functions: 98,
      lines: 98,
    },
  },
};
