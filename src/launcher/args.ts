/**
 * Pure CLI arg parsing for `scripts/app.ts` (the `npm run app` single-command
 * launcher) — extracted so the parsing rules are unit-tested without going
 * through `process.argv`.
 */

export interface ParsedArgs {
  forceBuild: boolean;
}

export type ArgResult =
  { kind: 'run'; args: ParsedArgs } | { kind: 'help' } | { kind: 'error'; flag: string };

export function parseArgs(argv: string[]): ArgResult {
  let forceBuild = false;
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') return { kind: 'help' };
    if (arg === '--build') {
      forceBuild = true;
      continue;
    }
    return { kind: 'error', flag: arg };
  }
  return { kind: 'run', args: { forceBuild } };
}
