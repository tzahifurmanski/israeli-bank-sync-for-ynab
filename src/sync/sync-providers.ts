/**
 * The providers the app syncs: the ONE list (DECISIONS #147).
 *
 * `israeli-bank-scrapers` knows more banks than these (`CREDENTIAL_FIELDS` in the MCP
 * workspace, whose server calls the library directly and keeps them all). The app syncs only
 * the ones below: the worker signs in to no other (`sync-cli-core.ts`), each has a dashboard
 * tile (`PROVIDER_KEYS` in `dashboard-view.ts`), and `config/accounts.schema.json` accepts no
 * other, so an account mapped to another provider is a config error from `config-files.ts`
 * before any sync starts. `provider-registry-agreement.test.ts` holds the schema's enum, the
 * worker's sign-in sets and the dashboard keys equal to this list, and
 * `src/ci/community-docs.test.ts` the bank-failure issue form and the README's list of banks
 * the app does not sync.
 *
 * Spelled as `config/accounts.json` spells them (the library's company ids), banks first.
 * Dependency-free. Web code imports only its type (`dashboard-view.ts`), so it needs no
 * `.js→.ts` alias in `web/next.config.ts` until a web module imports a value from it.
 */
export const SYNC_PROVIDERS = [
  'hapoalim',
  'oneZero',
  'max',
  'visaCal',
  'isracard',
  'amex',
] as const;

export type SyncProvider = (typeof SYNC_PROVIDERS)[number];

/** Whether the app syncs this provider. Exact spelling, as the schema checks it. */
export function isSyncProvider(provider: string): provider is SyncProvider {
  return (SYNC_PROVIDERS as readonly string[]).includes(provider);
}
