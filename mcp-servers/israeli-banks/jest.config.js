import base from '../jest.config.base.mjs';

/** @type {import('jest').Config} */
export default {
  ...base,
  // Rule: thresholds = floor(measured − 1) per metric (AGENTS.md, coverage ratchet).
  // `npm run coverage:drift` fails when a threshold falls more than 2 points behind measured.
  coverageThreshold: {
    global: {
      statements: 98,
      branches: 91,
      functions: 99,
      lines: 98,
    },
  },
};
