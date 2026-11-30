/**
 * The provider lists that must agree, pinned against each other. The MCP workspace
 * pins its own four lists in `mcp-servers/israeli-banks/src/provider-registry.test.ts`; this
 * file adds the cross-workspace agreements it cannot express (that workspace compiles with
 * `rootDir: ./src` and cannot import outward; `src/` compiles with `rootDir: ..` and already
 * imports the registry — `sync-cli-core.ts`, `src/credentials/*`).
 *
 * `SYNC_PROVIDERS` is the one list of what the app syncs (DECISIONS #147): the schema's enum,
 * the worker's sign-in sets and the dashboard keys are held equal to it here, and the
 * bank-failure issue form in `src/ci/community-docs.test.ts`.
 */
import { CREDENTIAL_FIELDS } from '../../mcp-servers/israeli-banks/src/types.js';
import { HEADLESS_PROVIDERS, INTERACTIVE_PROVIDERS } from './sync-events.js';
import { PROVIDER_KEYS, toProviderKey } from './dashboard-view.js';
import { maxMonthsForProvider } from './sync-windows.js';
import { SYNC_PROVIDERS, isSyncProvider } from './sync-providers.js';
import { readConfigJson } from './test-support/config-files.js';

const REGISTRY = Object.keys(CREDENTIAL_FIELDS).sort();
const NOT_SYNCED = REGISTRY.filter((p) => !isSyncProvider(p));

describe('provider registry agreement', () => {
  it('config/accounts.schema.json provider enum is exactly the providers the app syncs, in order', () => {
    // `mappings.items` is a `$ref` to `#/definitions/AccountMapping`, not an inline
    // object — the enum lives under `definitions.AccountMapping.properties.provider`.
    const schema = readConfigJson('accounts.schema.json') as {
      definitions: { AccountMapping: { properties: { provider: { enum: string[] } } } };
    };
    expect(schema.definitions.AccountMapping.properties.provider.enum).toEqual([...SYNC_PROVIDERS]);
  });

  it('every provider the app syncs is one the scraper library knows', () => {
    for (const p of SYNC_PROVIDERS) expect(REGISTRY).toContain(p);
    expect(new Set(SYNC_PROVIDERS).size).toBe(SYNC_PROVIDERS.length);
  });

  it('the library knows banks the app does not sync, and isSyncProvider refuses them', () => {
    expect(NOT_SYNCED).toContain('leumi');
    for (const p of NOT_SYNCED) expect(isSyncProvider(p)).toBe(false);
    for (const p of SYNC_PROVIDERS) expect(isSyncProvider(p)).toBe(true);
    expect(isSyncProvider('AMEX')).toBe(false); // exact spelling, as the schema checks it
  });

  it('HEADLESS_PROVIDERS and INTERACTIVE_PROVIDERS are disjoint and together exactly the providers the app syncs', () => {
    for (const p of HEADLESS_PROVIDERS) expect(INTERACTIVE_PROVIDERS.has(p)).toBe(false);
    expect([...HEADLESS_PROVIDERS, ...INTERACTIVE_PROVIDERS].sort()).toEqual(
      [...SYNC_PROVIDERS].sort()
    );
  });

  it('every provider the app syncs has a dashboard key, Amex included, and only those do', () => {
    for (const p of SYNC_PROVIDERS) expect(toProviderKey(p)).not.toBeNull();
    expect(toProviderKey('amex')).toBe('amex');
    expect(Object.keys(PROVIDER_KEYS).sort()).toEqual([...SYNC_PROVIDERS].sort());
    for (const p of NOT_SYNCED) expect(toProviderKey(p)).toBeNull();
  });

  it('no two providers share a dashboard key (each has a tile of its own)', () => {
    const keys = Object.values(PROVIDER_KEYS);
    expect(new Set(keys).size).toBe(keys.length);
  });

  // oneZero is the pinned exception: an API (not a scraped site) whose login uses up its
  // OTP token, so it must fetch any 1–12 month lookback in ONE window (sync-windows.ts).
  it('maxMonthsForProvider stays within the Isracard-safe ceiling (6) for every registry provider except oneZero', () => {
    expect(maxMonthsForProvider('oneZero')).toBe(12);
    for (const p of REGISTRY.filter((name) => name !== 'oneZero')) {
      const months = maxMonthsForProvider(p);
      expect(Number.isInteger(months) && months >= 1 && months <= 6).toBe(true);
    }
  });
});
