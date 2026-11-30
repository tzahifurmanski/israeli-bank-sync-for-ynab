import fs from 'node:fs';
import path from 'node:path';

/** The committed `config/` directory, resolved from the test runner's cwd (the repo root). */
export const CONFIG_DIR = path.join(process.cwd(), 'config');

/**
 * The rules and aliases test fixtures: realistic rule sets the engine suites run against.
 * They used to be the committed `config/*.example.json` files, which are now generic
 * templates the loaders never read (DECISIONS #92).
 */
export const FIXTURES_DIR = path.join(process.cwd(), 'src', 'sync', 'test-support', 'fixtures');

/** Parse one `src/sync/test-support/fixtures/<fileName>`. Node-only, like `readConfigJson`. */
export function readFixtureJson(fileName: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, fileName), 'utf8'));
}

/**
 * Parse one committed `config/<fileName>` (a schema or an example template). Node-only, so it is
 * deliberately NOT re-exported from the barrel: web tests import `@sync/test-support` under
 * jsdom and must not pull `node:fs` through it.
 */
export function readConfigJson(fileName: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, fileName), 'utf8'));
}
