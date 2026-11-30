/**
 * The pure half of `scripts/check-provider-rule-targets.ts`: for every transfer target
 * the live provider rules name, say how it meets the budget's accounts. The same lookup the
 * worker uses (`lookupTarget`), so the check and a real sync cannot disagree. Read-only, and it
 * produces account names and rule locations only: no ids, amounts, credentials or paths.
 */
import { closeNames, indexAccounts, lookupTarget, type TargetAccount } from './account-names.js';
import { collectTransferTargetRefs, type ProviderRules } from './provider-rules.js';

export type TargetCheckStatus = 'resolved' | 'normalised' | 'ambiguous' | 'missing';

export interface TargetCheckEntry {
  provider: string;
  group: string;
  targetAccount: string;
  status: TargetCheckStatus;
  /** The budget's own spelling (resolved/normalised) or every account that matched (ambiguous). */
  matches: string[];
  /** A missing target whose account exists but is closed. */
  closed: boolean;
  /** A missing target's nearest open names. */
  close: string[];
}

export interface TargetCheckReport {
  entries: TargetCheckEntry[];
  /** False when any target is missing or ambiguous: the exit code of the script. */
  ok: boolean;
}

export function checkRuleTargets(
  rules: ProviderRules,
  accounts: readonly TargetAccount[]
): TargetCheckReport {
  const index = indexAccounts(accounts);
  const entries = collectTransferTargetRefs(rules).map((ref): TargetCheckEntry => {
    const base = { provider: ref.provider, group: ref.group, targetAccount: ref.targetAccount };
    const found = lookupTarget(ref.targetAccount, index);
    if (found.status === 'resolved') {
      return {
        ...base,
        status: found.exact ? 'resolved' : 'normalised',
        matches: [found.target.name],
        closed: false,
        close: [],
      };
    }
    if (found.status === 'ambiguous') {
      return { ...base, status: 'ambiguous', matches: found.names, closed: false, close: [] };
    }
    return {
      ...base,
      status: 'missing',
      matches: [],
      closed: found.closed,
      close: closeNames(ref.targetAccount, index),
    };
  });
  return {
    entries,
    ok: entries.every((e) => e.status === 'resolved' || e.status === 'normalised'),
  };
}

const quote = (names: string[]): string => names.map((n) => JSON.stringify(n)).join(', ');

/** One line per target, then a one-line summary. Names and rule locations only. */
export function formatTargetCheck(report: TargetCheckReport): string[] {
  const lines = report.entries.map((e) => {
    const where = `${e.provider} ${e.group} -> ${JSON.stringify(e.targetAccount)}`;
    switch (e.status) {
      case 'resolved':
        return `OK        ${where}`;
      case 'normalised':
        return (
          `OK (tidy) ${where}: resolves after whitespace normalisation to ${quote(e.matches)}. ` +
          'Tidy the name in config/provider-rules.json to match.'
        );
      case 'ambiguous':
        return (
          `AMBIGUOUS ${where}: matches ${e.matches.length} open accounts (${quote(e.matches)}). ` +
          'Rename one in YNAB so the names differ.'
        );
      case 'missing': {
        const hint = e.closed
          ? ' The account is closed in YNAB: remove or retarget the rule.'
          : e.close.length > 0
            ? ` Close names: ${quote(e.close)}.`
            : ' No close names.';
        return `MISSING   ${where}: no open YNAB account has this name.${hint}`;
      }
    }
  });
  const bad = report.entries.filter((e) => e.status === 'missing' || e.status === 'ambiguous');
  lines.push(
    report.entries.length === 0
      ? 'No transfer targets in the provider rules.'
      : bad.length === 0
        ? `All ${report.entries.length} targets resolve.`
        : `${bad.length} of ${report.entries.length} targets will fail a sync.`
  );
  return lines;
}
