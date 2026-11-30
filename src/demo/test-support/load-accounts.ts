/**
 * Read a demo `config/accounts.json` back for a test, in the shape `config/accounts.schema.json`
 * gives it. The web app's real loader (`web/src/lib/accounts-config.ts`) runs on it in the demo
 * scenario; this keeps the Jest suites free of a web import.
 */
import fs from 'node:fs';

export function loadAccountsConfigForTest(file: string): {
  budgetName?: string;
  mappings: Array<{ ynabAccountId: string; provider: string; providerAccountNumber?: string }>;
} {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as ReturnType<typeof loadAccountsConfigForTest>;
}
