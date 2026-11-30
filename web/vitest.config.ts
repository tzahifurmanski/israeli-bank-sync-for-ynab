import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const dir = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // Mirror the tsconfig path aliases so tests resolve like the app does.
      '@': resolve(dir, 'src'),
      '@sync': resolve(dir, '../src/sync'),
      '@credentials': resolve(dir, '../src/credentials'),
      '@ynab-client': resolve(dir, '../mcp-servers/ynab/src/ynab-client'),
      // The review MCP server's client and tools, for the cross-layer scenario that runs them
      // against the real routes (DECISIONS #131). Tests only: no app code imports it.
      '@review-mcp': resolve(dir, '../mcp-servers/review/src'),
    },
  },
  test: {
    // Node by default; a test that needs a DOM (every .tsx test, the two hook tests) opens
    // with `// @vitest-environment jsdom`, so no file pays for a jsdom it never touches
    // (DECISIONS #95). A new DOM test without it fails loudly: "document is not defined".
    environment: 'node',
    setupFiles: ['./vitest.setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      // `text` feeds the CI log; `json-summary` feeds scripts/check-coverage-drift.ts. No
      // `lcov`: it also renders a full HTML report nothing consumes.
      reporter: ['text', 'json-summary'],
      // Explicit include so files no test imports still count toward the
      // denominator (an honest baseline, not just "coverage of what's tested").
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        // shadcn primitives — generated/vendored, not this project's logic.
        'src/components/ui/**',
        // Edge-runtime stub with no independent logic of its own.
        'src/lib/server-boot.edge-stub.ts',
        '**/*.test.*',
        // Playwright territory, not unit-test territory.
        'src/app/**/page.tsx',
        'src/app/**/layout.tsx',
        // Precautionary (none under src/ today): type declarations carry no
        // executable code, and Vitest 4 ships no default coverage excludes.
        '**/*.d.ts',
        // Test-only fixture/stub helpers — mirrors src/jest.config.js's equivalent exclude.
        'src/**/test-support/**',
        // The scenario suite's harness (fake scraper, fake YNAB, clock, seeds): test
        // infrastructure, not source.
        'src/scenarios/harness/**',
      ],
      // Rule: thresholds = floor(measured − 1) per metric (AGENTS.md, coverage ratchet).
      // `npm run coverage:drift` fails when a threshold falls more than 2 points behind measured.
      thresholds: {
        statements: 95,
        branches: 91,
        functions: 92,
        lines: 96,
      },
    },
  },
});
