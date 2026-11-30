import { checkRuleTargets, formatTargetCheck } from './rule-target-check.js';
import type { ProviderRules } from './provider-rules.js';
import type { TargetAccount } from './account-names.js';

const acct = (id: string, name: string, over: Partial<TargetAccount> = {}): TargetAccount => ({
  id,
  name,
  transfer_payee_id: `tp-${id}`,
  deleted: false,
  closed: false,
  ...over,
});

const rules = (...targets: string[]): ProviderRules => ({
  providers: {
    hapoalim: {
      transferRules: targets.map((targetAccount, i) => ({
        descriptionPattern: `^t${i}$`,
        targetAccount,
      })),
    },
  },
});

const statusOf = (r: ProviderRules, accounts: TargetAccount[]): string[] =>
  checkRuleTargets(r, accounts).entries.map((e) => e.status);

describe('checkRuleTargets', () => {
  it('reports resolved, normalised, ambiguous and missing, and is not ok', () => {
    const accounts = [
      acct('1', 'Cash (Wallet)'),
      acct('2', 'Isracard - 7105  (A)'),
      acct('3', 'Twin'),
      acct('4', 'Twin '),
    ];
    const report = checkRuleTargets(
      rules('Cash (Wallet)', 'Isracard - 7105 (A)', 'Twin', 'Nowhere'),
      accounts
    );
    expect(report.entries.map((e) => e.status)).toEqual([
      'resolved',
      'normalised',
      'ambiguous',
      'missing',
    ]);
    expect(report.entries[1]?.matches).toEqual(['Isracard - 7105  (A)']);
    expect(report.entries[2]?.matches).toEqual(['Twin', 'Twin ']);
    expect(report.ok).toBe(false);
  });

  it('is ok when every target resolves, normalised ones included', () => {
    const report = checkRuleTargets(rules('Cash (Wallet)', 'Cash  (Wallet) '), [
      acct('1', 'Cash (Wallet)'),
    ]);
    expect(report.entries.map((e) => e.status)).toEqual(['resolved', 'normalised']);
    expect(report.ok).toBe(true);
  });

  it('a changed suffix is missing, with the close name listed', () => {
    const report = checkRuleTargets(rules('Isracard - 7105 (S)'), [
      acct('1', 'Isracard - 7105 (A)'),
    ]);
    expect(report.entries[0]).toMatchObject({
      status: 'missing',
      closed: false,
      close: ['Isracard - 7105 (A)'],
    });
    expect(report.ok).toBe(false);
  });

  it('a closed account is missing and marked closed', () => {
    const report = checkRuleTargets(rules('Old (A)'), [acct('1', 'Old (A)', { closed: true })]);
    expect(report.entries[0]).toMatchObject({ status: 'missing', closed: true });
  });

  it('no rules means no entries and ok', () => {
    expect(checkRuleTargets({ providers: {} }, [])).toEqual({ entries: [], ok: true });
    expect(statusOf(rules(), [])).toEqual([]);
  });
});

describe('formatTargetCheck', () => {
  it('prints one line per target plus a summary, with names and rule locations only', () => {
    const accounts = [
      acct('secret-id-1', 'Isracard - 7105  (A)'),
      acct('2', 'Twin'),
      acct('3', 'Twin '),
    ];
    const lines = formatTargetCheck(
      checkRuleTargets(rules('Isracard - 7105 (A)', 'Twin', 'Isracard - 7105 (S)'), accounts)
    );
    expect(lines).toEqual([
      'OK (tidy) hapoalim transferRules -> "Isracard - 7105 (A)": resolves after whitespace normalisation to "Isracard - 7105  (A)". Tidy the name in config/provider-rules.json to match.',
      'AMBIGUOUS hapoalim transferRules -> "Twin": matches 2 open accounts ("Twin", "Twin "). Rename one in YNAB so the names differ.',
      'MISSING   hapoalim transferRules -> "Isracard - 7105 (S)": no open YNAB account has this name. Close names: "Isracard - 7105  (A)".',
      '2 of 3 targets will fail a sync.',
    ]);
    expect(lines.join('\n')).not.toContain('secret-id');
    expect(lines.join('\n')).not.toContain('tp-');
  });

  it('formats resolved, closed, no-close-names and empty cases', () => {
    const accounts = [acct('1', 'Cash (Wallet)'), acct('2', 'Old (A)', { closed: true })];
    expect(formatTargetCheck(checkRuleTargets(rules('Cash (Wallet)'), accounts))).toEqual([
      'OK        hapoalim transferRules -> "Cash (Wallet)"',
      'All 1 targets resolve.',
    ]);
    expect(formatTargetCheck(checkRuleTargets(rules('Old (A)', 'Zzz'), accounts))).toEqual([
      'MISSING   hapoalim transferRules -> "Old (A)": no open YNAB account has this name. The account is closed in YNAB: remove or retarget the rule.',
      'MISSING   hapoalim transferRules -> "Zzz": no open YNAB account has this name. No close names.',
      '2 of 2 targets will fail a sync.',
    ]);
    expect(formatTargetCheck({ entries: [], ok: true })).toEqual([
      'No transfer targets in the provider rules.',
    ]);
  });
});
