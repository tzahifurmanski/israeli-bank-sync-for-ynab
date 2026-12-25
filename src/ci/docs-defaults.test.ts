import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import {
  planCredentialSources,
  type AccountsCredentialConfig,
} from '../credentials/credential-plan.js';
import { checkConfigDocument } from '../sync/config-files.js';

/**
 * Documented defaults guard (DECISIONS #114).
 *
 * A reader meets the same names in the README, the reference doc and the example settings file.
 * They must agree with the CODE defaults, and the docs must not call a deployment's own naming a
 * default. The defaults are read from the source text with narrow patterns (the modules cannot
 * all be imported here: some pull in `child_process` or live in another workspace). A pattern
 * that stops matching fails loudly, so a rewrite of those lines also updates this file.
 *
 *   1. README.md and docs/reference/setup-and-integrations.md each name the web app's vault and
 *      item, the MCP vault default, the YNAB token reference and the per-provider item names.
 *   2. AGENTS.md, the rule file (`CLAUDE.md` imports it), names the per-provider item defaults.
 *   3. .mcp.json.example parses, and its token reference and app URL equal the code defaults.
 *      Its bank vault is the web app's default vault, set explicitly because the MCP code default
 *      differs (`Finance`). The README's example block carries the same values (DECISIONS #143
 *      removed the second copy, `.claude/settings.example.json`).
 *   4. The review server's README names its app URL default and variable, and every example
 *      sets that URL to the code default (DECISIONS #131).
 *
 *   5. The `logins` example in both documents fits the schema and the planner (DECISIONS #175).
 *
 * Pure fs, repo root = `process.cwd()`. Run via `npm run test:sync -- src/ci/docs-defaults.test.ts`.
 */

const ROOT = process.cwd();
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** The first capture group of `pattern` in `file`, or a loud failure. */
function fromSource(file: string, pattern: RegExp): string {
  const match = pattern.exec(read(file));
  if (!match?.[1]) {
    throw new Error(`docs-defaults: ${file} no longer matches ${String(pattern)}; update the test`);
  }
  return match[1];
}

const WEB_VAULT = fromSource('src/credentials/op-location.ts', /const DEFAULT_VAULT = '([^']+)'/);
const WEB_ITEM = fromSource('src/credentials/op-location.ts', /const DEFAULT_ITEM = '([^']+)'/);
const MCP_VAULT = fromSource(
  'mcp-servers/israeli-banks/src/index.ts',
  /process\.env\.ISRAELI_BANKS_VAULT \?\? '([^']+)'/
);
const BANKS_LOGINS = 'mcp-servers/israeli-banks/src/accounts-logins.ts';
const TOKEN_REF = fromSource('src/ynab/ynab-client.ts', /accessTokenRef \?\? '(op:\/\/[^']+)'/);
const APP_URL = fromSource(
  'mcp-servers/review/src/app-url.ts',
  /export const DEFAULT_APP_URL = '([^']+)'/
);
const ITEM_DEFAULTS: Record<string, string> = Object.fromEntries(
  ['hapoalim', 'visaCal', 'max', 'isracard', 'oneZero', 'amex'].map((key) => [
    key,
    fromSource('mcp-servers/israeli-banks/src/types.ts', new RegExp(`\\b${key}: '([^']+)'`)),
  ])
);

/** What a doc that explains the defaults must contain, each in backticks. */
const REQUIRED = [WEB_VAULT, WEB_ITEM, MCP_VAULT, TOKEN_REF, ...Object.values(ITEM_DEFAULTS)].map(
  (value) => `\`${value}\``
);

describe('documented defaults match the code', () => {
  it('reads sane values from the source', () => {
    expect(WEB_VAULT).not.toBe(MCP_VAULT); // the split the docs must explain
    expect(APP_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/); // loopback, as the validator demands
    expect(TOKEN_REF.startsWith(`op://${WEB_VAULT}/`)).toBe(true);
    expect(read('scripts/fetch-hapoalim.ts')).not.toContain('ISRAELI_BANKS_VAULT');
    expect(read('scripts/onezero-get-token.ts')).not.toContain('ISRAELI_BANKS_VAULT');
    expect(Object.values(ITEM_DEFAULTS)).toHaveLength(6);
  });

  it('the bank server looks for the saved OneZero token where the app writes it', () => {
    expect(fromSource(BANKS_LOGINS, /YNAB_SYNC_OP_VAULT \?\? '([^']+)'/)).toBe(WEB_VAULT);
    expect(fromSource(BANKS_LOGINS, /YNAB_SYNC_OP_ITEM \?\? '([^']+)'/)).toBe(WEB_ITEM);
  });

  it.each(['README.md', 'docs/reference/setup-and-integrations.md'])(
    '%s names every code default',
    (file) => {
      const text = read(file);
      const missing = REQUIRED.filter((value) => !text.includes(value));
      expect(missing).toEqual([]);
    }
  );

  it('AGENTS.md names the per-provider item defaults', () => {
    const text = read('AGENTS.md');
    const missing = Object.entries(ITEM_DEFAULTS)
      .filter(([key, value]) => !text.includes(`\`${key}\`→\`${value}\``))
      .map(([key]) => key);
    expect(missing).toEqual([]);
  });

  it('the README item table lists the code default for every provider key', () => {
    const lines = read('README.md').split('\n');
    for (const [key, value] of Object.entries(ITEM_DEFAULTS)) {
      // A table row whose own cell is the key, not the `provider` field's list of keys.
      const row = lines.find((line) => new RegExp(`\\|\\s*\`${key}\`\\s*\\|`).test(line));
      expect(row).toBeDefined();
      expect(row).toContain(`\`${value}\``);
    }
  });

  it.each(['mcp-servers/israeli-banks/README.md', 'mcp-servers/review/README.md'])(
    '%s names the vault or app URL defaults of its server',
    (file) => {
      const text = read(file);
      const wanted = file.includes('israeli-banks')
        ? [MCP_VAULT, 'ISRAELI_BANKS_VAULT']
        : [APP_URL, 'YNAB_SYNC_APP_URL'];
      const missing = wanted.filter((value) => !text.includes(`\`${value}\``));
      expect(missing).toEqual([]);
    }
  );

  describe('.mcp.json.example', () => {
    const example = JSON.parse(read('.mcp.json.example')) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };

    it('uses the code default for the app URL', () => {
      expect(example.mcpServers.review?.env.YNAB_SYNC_APP_URL).toBe(APP_URL);
    });

    it('registers no local YNAB server: YNAB runs its own (DECISIONS #156)', () => {
      expect(Object.keys(example.mcpServers).sort()).toEqual(['israeli-banks', 'review']);
    });

    it("sets the bank vault to the web app's vault, not the MCP code default", () => {
      expect(example.mcpServers['israeli-banks']?.env.ISRAELI_BANKS_VAULT).toBe(WEB_VAULT);
    });

    it('runs the bank server from its built relative path and the review server from its package bin', () => {
      const reviewPkg = JSON.parse(read('mcp-servers/review/package.json')) as {
        bin?: Record<string, string>;
      };
      const [reviewBin] = Object.keys(reviewPkg.bin ?? {});
      expect(reviewBin).toBe('israeli-bank-sync-review');

      const banks = example.mcpServers['israeli-banks'];
      expect(banks?.command).toBe('node');
      expect(banks?.args).toEqual(['mcp-servers/israeli-banks/dist/index.js']);
      expect(fs.existsSync(path.join(ROOT, 'mcp-servers/israeli-banks/src/index.ts'))).toBe(true);

      const review = example.mcpServers.review;
      expect(review?.command).toBe(reviewBin);
      expect(review?.args).toEqual([]);
      expect(fs.existsSync(path.join(ROOT, 'mcp-servers/review/src/index.ts'))).toBe(true);
    });

    it("carries the same values as the README's example block", () => {
      const block = /```json\n(\{\n {2}"mcpServers"[\s\S]*?)\n```/.exec(read('README.md'));
      expect(block).not.toBeNull();
      const readme = JSON.parse(block?.[1] ?? 'null') as typeof example | null;
      for (const name of ['ynab', 'israeli-banks', 'review']) {
        expect([name, readme?.mcpServers[name]?.env]).toEqual([
          name,
          example.mcpServers[name]?.env,
        ]);
      }
    });

    it('is not committed as .mcp.json: the user copy is gitignored', () => {
      expect(read('.gitignore').split('\n')).toContain('.mcp.json');
    });
  });

  it.each(['README.md', 'docs/reference/setup-and-integrations.md'])(
    '%s: the "logins" example fits the schema and the example file\'s accounts',
    async (doc) => {
      const block = /```json\n("logins": \{[\s\S]*?)\n```/.exec(read(doc))?.[1];
      if (block === undefined) throw new Error(`${doc} has no "logins" example`);
      const { logins } = JSON.parse(`{${block}}`) as Pick<AccountsCredentialConfig, 'logins'>;
      const example = JSON.parse(read('config/accounts.example.json')) as AccountsCredentialConfig;
      const config = { ...example, logins };

      expect(await checkConfigDocument('accounts', config)).toEqual({ errors: [], warnings: [] });
      expect(() =>
        planCredentialSources(config, { vault: WEB_VAULT, item: WEB_ITEM })
      ).not.toThrow();
    }
  );
});
