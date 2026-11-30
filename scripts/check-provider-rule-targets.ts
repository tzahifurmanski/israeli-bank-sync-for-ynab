/**
 * scripts/check-provider-rule-targets.ts — STRICTLY READ-ONLY preflight.
 *
 * Provider rules name their transfer target accounts by YNAB account NAME. This script loads the
 * live `config/provider-rules.json` with the real loader, reads the budget's accounts with one
 * GET, and says for each target whether it resolves, resolves only after whitespace
 * normalisation (tidy the file), is ambiguous (two open accounts share the normalised name) or is
 * missing (with close names). It uses the same lookup the sync worker uses
 * (`src/sync/account-names.ts`), so a clean run here means a sync will not fail on a target.
 *
 * It NEVER writes: no YNAB write, no file write, no bank. Output is account names and rule
 * locations only. Exit code 1 when a target is missing or ambiguous (or on a fatal error).
 *
 * USAGE
 *   npx tsx scripts/check-provider-rule-targets.ts
 *     -> prints what it would do and exits 0 (no network, no `op` prompt).
 *   npx tsx scripts/check-provider-rule-targets.ts --run [--budget <id>]
 *     -> does the check. `new YnabClient()` does its own `op read` for the token: expect one
 *        1Password prompt. The budget defaults to YNAB_BUDGET_ID, else "last-used".
 */
import { YnabClient } from '../mcp-servers/ynab/src/ynab-client.js';
import { getBudgetId } from '../web/src/lib/budget-id.js';
import { loadProviderRules } from '../src/sync/provider-rules.js';
import { checkRuleTargets, formatTargetCheck } from '../src/sync/rule-target-check.js';
import { redact } from '../src/sync/redact.js';

const USAGE = `Usage:
  npx tsx scripts/check-provider-rule-targets.ts
      Prints what the check does and exits 0. No network, no 1Password prompt.

  npx tsx scripts/check-provider-rule-targets.ts --run [--budget <id>]
      Loads config/provider-rules.json (from the current directory), reads the budget's
      accounts (one GET) and reports every transfer target. Read-only. Exit 1 when a target
      is missing or ambiguous.
`;

function parseArgs(argv: string[]): {
  run: boolean;
  help: boolean;
  budgetId: string;
  bad: string[];
} {
  const args = { run: false, help: false, budgetId: getBudgetId(), bad: [] as string[] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--run') args.run = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--budget') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) args.bad.push('--budget (needs a value)');
      else args.budgetId = value;
    } else if (a !== undefined) args.bad.push(a);
  }
  return args;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (args.bad.length > 0) {
    console.error(`Unrecognized argument(s): ${args.bad.join(' ')}\n`);
    console.error(USAGE);
    return 1;
  }
  if (!args.run) {
    console.log(
      'Dry run. With --run this would: load config/provider-rules.json, read the accounts of ' +
        `budget "${args.budgetId}" from YNAB (one GET, one 1Password prompt), and report each ` +
        'transfer target. It never writes anything.\n\n' +
        USAGE
    );
    return 0;
  }

  const rules = await loadProviderRules();
  const { accounts } = await new YnabClient().getAccounts(args.budgetId);
  const report = checkRuleTargets(rules, accounts);
  for (const line of formatTargetCheck(report)) console.log(line);
  return report.ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`Fatal: ${redact(err instanceof Error ? err.message : String(err))}`);
    process.exit(1);
  }
);
