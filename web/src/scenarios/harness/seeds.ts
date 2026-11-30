/**
 * Scenario-owned config seed content, written into a
 * scenario's temp `<root>/config/` by `scenario-root.ts`.
 *
 * Deliberately NOT copies of the committed `config/*.example.json` templates. This is
 * minimal content that exercises exactly what scenarios A/B (and later C/D/I) need: one
 * category rule, one provider transfer rule and one skip rule (written as the LIVE rules
 * files), and one payee alias written only as the example template, which the loader never
 * reads (DECISIONS #92).
 */
import type { ProviderRules } from '@sync/provider-rules';
import type { CategoryRules } from '@sync/category-rules';
import type { PayeeAliasStore } from '@sync/payee-aliases';

export const SEED_PROVIDER_RULES: ProviderRules = {
  providers: {
    hapoalim: {
      transferRules: [{ descriptionPattern: 'מקס איט', targetAccount: 'Max - 7101 (A)' }],
    },
    max: {
      skipRules: [{ zeroAmountOnly: true, reason: 'Card fee - zero amount' }],
    },
  },
};

export const SEED_CATEGORY_RULES: CategoryRules = {
  rules: [{ pattern: 'מאפה', categoryName: '🍎 Groceries' }],
};

/** Written only as `payee-aliases.example.json`, which the loader never reads: never applied. */
export const SEED_PAYEE_ALIASES: PayeeAliasStore = {
  aliases: { 'בי דראגסטורס': 'BE' },
};

/** Minimal `accounts.json` content for scenario H (dashboard). */
export interface ScenarioAccountsJson {
  budgetName: string;
  mappings: Array<{
    ynabAccountId: string;
    ynabAccountName: string;
    provider: string;
    owner: string;
    kind: string;
  }>;
}

export const SEED_ACCOUNTS_JSON: ScenarioAccountsJson = {
  budgetName: 'Scenario Budget',
  mappings: [
    {
      ynabAccountId: 'aa000003-0000-4000-8000-000000000003',
      ynabAccountName: 'Checking - Poalim',
      provider: 'hapoalim',
      owner: 'Shared',
      kind: 'bank',
    },
    {
      ynabAccountId: 'aa000001-0000-4000-8000-000000000001',
      ynabAccountName: 'Max - 7101 (A)',
      provider: 'max',
      owner: 'Alex',
      kind: 'card',
    },
  ],
};
