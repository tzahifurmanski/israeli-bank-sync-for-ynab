import type { ProviderTransaction } from '../types.js';

/**
 * Test-Data-Builder for a normalized bank/card transaction.
 *
 * The default shape mirrors the identical local `createProviderTx`/`makeTx` helpers that used
 * to be copy-pasted across `matcher.test.ts` (6 copies), `session-writer.test.ts` and
 * `run-account-sync.test.ts` — deliberately kept as-is (rather than switched to a fresh Hebrew
 * fixture) so migrating those describes needed zero or near-zero override churn. Every field is
 * overridable; nothing here is derived from another field (no computed `import_id`, no
 * milliunits conversion) — callers pass literals, same as production code expects.
 */
export function providerTx(overrides: Partial<ProviderTransaction> = {}): ProviderTransaction {
  return {
    date: '2025-01-15',
    amount: -100,
    description: 'Test Store',
    identifier: 'provider-123',
    type: 'normal',
    ...overrides,
  };
}
