/**
 * Provider-registry agreement tests.
 *
 * Four independent lists describe "the 17 supported providers" across this
 * server: the fetch-tool's JSON-schema `enum`, `ScraperClient.getSupportedProviders()`,
 * `Object.keys(CREDENTIAL_FIELDS)`, and (implicitly) `resolveCredentialItemName`'s
 * private DEFAULT_ITEM_NAMES map. Nothing enforces they stay in sync — this
 * file is that enforcement. Adding a provider to only one of them should make
 * one of these tests fail loudly.
 *
 * `ScraperClient` (imported via tools.ts and scraper-client.ts) pulls in
 * `child_process` and `israeli-bank-scrapers` at module scope, so — same as
 * scraper-client.test.ts — those two are mocked before the dynamic import.
 */

import { jest, describe, it, expect } from '@jest/globals';
import { CREDENTIAL_FIELDS, resolveCredentialItemName, type ProviderType } from './types.js';

const mockExecSync = jest.fn<(cmd: string, options: unknown) => string>();
const mockExecFileSync = jest.fn<(file: string, args: string[], options: unknown) => string>();
const mockScrape = jest.fn();
const mockCreateScraper = jest.fn(() => ({ scrape: mockScrape }));

jest.unstable_mockModule('child_process', () => ({
  execSync: mockExecSync,
  execFileSync: mockExecFileSync,
}));

jest.unstable_mockModule('israeli-bank-scrapers', () => ({
  createScraper: mockCreateScraper,
  CompanyTypes: {
    hapoalim: 'hapoalim',
    leumi: 'leumi',
    discount: 'discount',
    mercantile: 'mercantile',
    mizrahi: 'mizrahi',
    otsarHahayal: 'otsarHahayal',
    beinleumi: 'beinleumi',
    union: 'union',
    visaCal: 'visaCal',
    max: 'max',
    isracard: 'isracard',
    amex: 'amex',
    oneZero: 'oneZero',
    massad: 'massad',
    yahav: 'yahav',
    behatsdaa: 'behatsdaa',
    beyahadBishvilha: 'beyahadBishvilha',
  },
}));

// Import after mocking
const { ScraperClient } = await import('./scraper-client.js');
const { TOOLS } = await import('./tools.js');

/** Hardcoded, ordered list of the 17 providers this server supports. */
const EXPECTED_PROVIDERS: ProviderType[] = [
  'hapoalim',
  'leumi',
  'discount',
  'mercantile',
  'mizrahi',
  'otsarHahayal',
  'beinleumi',
  'union',
  'visaCal',
  'max',
  'isracard',
  'amex',
  'oneZero',
  'massad',
  'yahav',
  'behatsdaa',
  'beyahadBishvilha',
];

function fetchToolProviderEnum(): string[] {
  const fetchTool = TOOLS.find((tool) => tool.name === 'israeli_banks_fetch_transactions');
  const providerSchema = (
    fetchTool?.inputSchema.properties as { provider?: { enum?: string[] } } | undefined
  )?.provider;
  return providerSchema?.enum ?? [];
}

describe('provider registry agreement', () => {
  it('(a) has the fetch tool schema enum match ScraperClient.getSupportedProviders() as a set', () => {
    expect(new Set(fetchToolProviderEnum())).toEqual(
      new Set(ScraperClient.getSupportedProviders())
    );
  });

  it('(b) has ScraperClient.getSupportedProviders() match Object.keys(CREDENTIAL_FIELDS) as a set', () => {
    expect(new Set(ScraperClient.getSupportedProviders())).toEqual(
      new Set(Object.keys(CREDENTIAL_FIELDS))
    );
  });

  it('(c) resolves a non-empty default item name via resolveCredentialItemName for every provider', () => {
    for (const provider of EXPECTED_PROVIDERS) {
      const itemName = resolveCredentialItemName(provider);
      expect(typeof itemName).toBe('string');
      expect(itemName.length).toBeGreaterThan(0);
    }
  });

  it('(d) has a non-empty string-array CREDENTIAL_FIELDS entry for every provider', () => {
    for (const provider of EXPECTED_PROVIDERS) {
      const fields = CREDENTIAL_FIELDS[provider];
      expect(Array.isArray(fields)).toBe(true);
      expect(fields.length).toBeGreaterThan(0);
      for (const field of fields) {
        expect(typeof field).toBe('string');
        expect(field.length).toBeGreaterThan(0);
      }
    }
  });

  it('(e) pins the provider count to exactly 17 across all four lists', () => {
    expect(EXPECTED_PROVIDERS).toHaveLength(17);
    expect(fetchToolProviderEnum()).toHaveLength(17);
    expect(ScraperClient.getSupportedProviders()).toHaveLength(17);
    expect(Object.keys(CREDENTIAL_FIELDS)).toHaveLength(17);
  });

  it('has the fetch tool schema enum match the hardcoded 17-provider list as a set (sanity check on EXPECTED_PROVIDERS itself)', () => {
    expect(new Set(fetchToolProviderEnum())).toEqual(new Set(EXPECTED_PROVIDERS));
  });
});
