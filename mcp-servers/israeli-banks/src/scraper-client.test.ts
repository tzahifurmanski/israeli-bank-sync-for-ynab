/**
 * Tests for Israeli Bank Scraper Client
 */

import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { EventEmitter } from 'events';
import type { ScraperOptions } from 'israeli-bank-scrapers';
import {
  resolveCredentialItemName,
  type ProviderType,
  type ProviderCredentials,
  type ScraperResult,
} from './types.js';

// Create mock functions
// execSync/execFileSync return string when encoding is specified
const mockExecSync = jest.fn<(cmd: string, options: unknown) => string>();
const mockExecFileSync = jest.fn<(file: string, args: string[], options: unknown) => string>();
// The library's own `ScraperScrapingResult` (from `israeli-bank-scrapers`) doesn't fit these
// fixtures: its `Transaction.type`/`status` are real TS enums (`TransactionTypes.Normal`, not
// the string literal `'normal'`) and its `errorType` is `ScraperErrorTypes` (`INVALID_PASSWORD`,
// not `'invalidPassword'`). `scraper-client.ts` itself narrows `scraper.scrape()`'s result down
// to the local `ScraperResult`/`ProviderCredentials` types (see the `result as ScraperResult`
// cast and the `credentials: ProviderCredentials` passed into `scrape()`) — those are exactly
// the shapes every fixture below already uses, so the mock is typed against them instead of
// duplicating a parallel structural type here.
const mockScrape = jest.fn<(credentials: ProviderCredentials) => Promise<ScraperResult>>();
type ProgressListener = (companyId: string, payload: { type: string }) => void;
// `onProgress` is optional on the mock: the client must subscribe only when asked to time a run.
const mockCreateScraper = jest.fn<
  (options: ScraperOptions) => {
    scrape: typeof mockScrape;
    onProgress?: (listener: ProgressListener) => void;
  }
>(() => ({ scrape: mockScrape }));

// Mock modules before importing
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
const { LOGIN_REQUEST_URLS } = await import('./login-check.js');

describe('ScraperClient', () => {
  // Bounded (DECISIONS #130): 120 s for a person to answer the 1Password prompt, SIGKILL at the bound.
  const OP_OPTS = {
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 120_000,
    killSignal: 'SIGKILL',
  };

  let client: InstanceType<typeof ScraperClient>;

  beforeEach(() => {
    client = new ScraperClient({ vault: 'Finance' });
    mockExecSync.mockReset();
    mockExecFileSync.mockReset();
    mockCreateScraper.mockReset();
    mockScrape.mockReset();
    mockCreateScraper.mockReturnValue({ scrape: mockScrape });
  });

  describe('getSupportedProviders', () => {
    it('should return all supported providers', () => {
      const providers = ScraperClient.getSupportedProviders();

      expect(providers).toContain('hapoalim');
      expect(providers).toContain('visaCal');
      expect(providers).toContain('max');
      expect(providers).toContain('isracard');
      expect(providers).toContain('oneZero');
      expect(providers.length).toBeGreaterThan(10);
    });
  });

  describe('getCredentialFields', () => {
    it('should return correct fields for hapoalim', () => {
      const fields = ScraperClient.getCredentialFields('hapoalim');
      expect(fields).toEqual(['userCode', 'password']);
    });

    it('should return correct fields for visaCal', () => {
      const fields = ScraperClient.getCredentialFields('visaCal');
      expect(fields).toEqual(['username', 'password']);
    });

    it('should return correct fields for isracard', () => {
      const fields = ScraperClient.getCredentialFields('isracard');
      expect(fields).toEqual(['id', 'card6Digits', 'password']);
    });

    it('should return correct fields for oneZero', () => {
      const fields = ScraperClient.getCredentialFields('oneZero');
      expect(fields).toEqual(['email', 'password', 'otpLongTermToken']);
    });

    it('should return empty array for unknown provider', () => {
      const fields = ScraperClient.getCredentialFields('unknown' as ProviderType);
      expect(fields).toEqual([]);
    });
  });

  describe('fetchTransactions', () => {
    it('should fetch credentials from 1Password and call scraper', async () => {
      // Mock 1Password responses (returns string with encoding: 'utf-8')
      mockExecFileSync.mockReturnValueOnce('test-user-code').mockReturnValueOnce('test-password');

      // Mock scraper response
      mockScrape.mockResolvedValue({
        success: true,
        accounts: [
          {
            accountNumber: '12345',
            balance: 10000,
            txns: [
              {
                type: 'normal',
                date: '2024-01-15',
                processedDate: '2024-01-15',
                originalAmount: -100,
                originalCurrency: 'ILS',
                chargedAmount: -100,
                description: 'Test transaction',
                status: 'completed',
              },
            ],
          },
        ],
      });

      const result = await client.fetchTransactions(
        'hapoalim',
        new Date('2024-01-01'),
        new Date('2024-01-31')
      );

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.accounts).toHaveLength(1);
        expect(result.accounts[0]?.txns).toHaveLength(1);
      }

      // Verify 1Password was called correctly
      expect(mockExecFileSync).toHaveBeenCalledWith(
        'op',
        ['read', 'op://Finance/Hapoalim/userCode'],
        OP_OPTS
      );
      expect(mockExecFileSync).toHaveBeenCalledWith(
        'op',
        ['read', 'op://Finance/Hapoalim/password'],
        OP_OPTS
      );
      expect(mockExecSync).not.toHaveBeenCalled();

      // Verify scraper was called with credentials
      expect(mockScrape).toHaveBeenCalledWith({
        userCode: 'test-user-code',
        password: 'test-password',
      });
    });

    describe('logins from config/accounts.json (DECISIONS #175)', () => {
      const TOKENS_REF = 'op://App/Creds-tokens/tokens';
      const saved = (oneZero: unknown): string =>
        JSON.stringify({ schemaVersion: 1, updatedAt: '2026-12-23T10:00:00.000Z', oneZero });

      /** An `op read` over these references; any other one is not there. */
      function vault(fields: Record<string, string>): void {
        mockExecFileSync.mockImplementation((_file, args) => {
          const value = fields[args[1] ?? ''];
          if (value === undefined) throw new Error(`${args[1]} isn't a field`);
          return `${value}\n`;
        });
      }
      const refsRead = (): unknown[] => mockExecFileSync.mock.calls.map(([, args]) => args[1]);

      beforeEach(() => {
        mockScrape.mockResolvedValue({ success: true, accounts: [] });
      });

      it('reads each field from where the login is', async () => {
        vault({ 'op://Family/Max (Alex)/email': 'alex', 'op://Family/Max (Alex)/password': 'pw' });
        const withLogins = new ScraperClient({
          vault: 'Finance',
          logins: () => ({
            'Max-Alex': { vault: 'Family', item: 'Max (Alex)', fields: { username: 'email' } },
          }),
        });

        await withLogins.fetchTransactions('max', new Date('2026-01-01'), undefined, 'Max-Alex');

        expect(mockScrape).toHaveBeenCalledWith({ username: 'alex', password: 'pw' });
      });

      it('a login with no entry is read as before', async () => {
        vault({ 'op://Finance/Max/username': 'u', 'op://Finance/Max/password': 'p' });
        const withLogins = new ScraperClient({
          vault: 'Finance',
          logins: () => ({ 'Max-Alex': { vault: 'Family' } }),
        });

        await withLogins.fetchTransactions('max', new Date('2026-01-01'));

        expect(refsRead()).toEqual(['op://Finance/Max/username', 'op://Finance/Max/password']);
      });

      it("OneZero with an entry takes its token from the app's token item", async () => {
        vault({
          'op://Alex/OneZero/username': 'alex@example.invalid',
          'op://Alex/OneZero/password': 'pw',
          [TOKENS_REF]: saved({ OneZero: { otpLongTermToken: 'token-1' } }),
        });
        const withLogins = new ScraperClient({
          logins: () => ({ OneZero: { vault: 'Alex', fields: { email: 'username' } } }),
          oneZeroTokenRef: TOKENS_REF,
        });

        await withLogins.fetchTransactions('oneZero', new Date('2026-01-01'));

        expect(mockScrape).toHaveBeenCalledWith({
          email: 'alex@example.invalid',
          password: 'pw',
          otpLongTermToken: 'token-1',
        });
        expect(refsRead()).not.toContain('op://Alex/OneZero/otpLongTermToken');
      });

      it("OneZero with no entry prefers the app's saved token, else its own item's", async () => {
        const item = {
          'op://Finance/OneZero/email': 'e',
          'op://Finance/OneZero/password': 'p',
          'op://Finance/OneZero/otpLongTermToken': 'old',
        };
        const plain = new ScraperClient({ vault: 'Finance', oneZeroTokenRef: TOKENS_REF });

        // A new sign-in is saved by the app alone, and OneZero ends the older token.
        vault({ ...item, [TOKENS_REF]: saved({ OneZero: { otpLongTermToken: 'token-1' } }) });
        await plain.fetchTransactions('oneZero', new Date('2026-01-01'));
        expect(mockScrape).toHaveBeenLastCalledWith({
          email: 'e',
          password: 'p',
          otpLongTermToken: 'token-1',
        });

        vault(item);
        await plain.fetchTransactions('oneZero', new Date('2026-01-01'));
        expect(mockScrape).toHaveBeenLastCalledWith({
          email: 'e',
          password: 'p',
          otpLongTermToken: 'old',
        });
      });

      it('no answer about the saved token stops there, and never takes the older one', async () => {
        mockExecFileSync.mockImplementation((_file, args) => {
          if (args[1] !== TOKENS_REF) return 'value\n';
          throw Object.assign(new Error('spawnSync op ETIMEDOUT'), { code: 'ETIMEDOUT' });
        });
        const plain = new ScraperClient({ vault: 'Finance', oneZeroTokenRef: TOKENS_REF });

        const result = await plain.fetchTransactions('oneZero', new Date('2026-01-01'));

        expect(result.success).toBe(false);
        if (!result.success) expect(result.errorMessage).toContain('did not answer within');
        expect(refsRead()).not.toContain('op://Finance/OneZero/otpLongTermToken');
        expect(mockScrape).not.toHaveBeenCalled();
      });

      it.each([
        ['another login only', saved({ 'OneZero-Sam': { otpLongTermToken: 'secret-token' } })],
        ['not JSON', 'secret-token {'],
        ['no item', undefined],
      ])('no usable saved token (%s): sign in to OneZero in the app', async (_name, content) => {
        vault({
          'op://Alex/OneZero/email': 'e',
          'op://Alex/OneZero/password': 'p',
          ...(content !== undefined && { [TOKENS_REF]: content }),
        });
        const withLogins = new ScraperClient({
          logins: () => ({ OneZero: { vault: 'Alex' } }),
          oneZeroTokenRef: TOKENS_REF,
        });

        const result = await withLogins.fetchTransactions('oneZero', new Date('2026-01-01'));

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.errorMessage).toContain('"Refresh token"');
          expect(result.errorMessage).not.toContain('secret-token');
        }
        expect(mockCreateScraper).not.toHaveBeenCalled();
      });

      it('settings that cannot be used stop the fetch before op or the bank', async () => {
        const withLogins = new ScraperClient({
          logins: () => {
            throw new Error('config/accounts.json: is not valid JSON');
          },
        });

        const result = await withLogins.fetchTransactions('max', new Date('2026-01-01'));

        expect(result).toMatchObject({
          success: false,
          errorMessage: 'config/accounts.json: is not valid JSON',
        });
        expect(mockExecFileSync).not.toHaveBeenCalled();
        expect(mockCreateScraper).not.toHaveBeenCalled();
      });

      it('an injected bundle wins, and the settings are not read', async () => {
        const logins = jest.fn(() => ({}));
        const injected = new ScraperClient({
          credentials: { Max: { username: 'u', password: 'p' } },
          logins,
        });

        await injected.fetchTransactions('max', new Date('2026-01-01'));

        expect(mockScrape).toHaveBeenCalledWith({ username: 'u', password: 'p' });
        expect(logins).not.toHaveBeenCalled();
      });
    });

    it('should return error when 1Password fails', async () => {
      mockExecFileSync.mockImplementation(() => {
        throw new Error('1Password not signed in');
      });

      const result = await client.fetchTransactions('hapoalim', new Date('2024-01-01'));

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorType).toBe('generic');
        expect(result.errorMessage).toContain('Failed to fetch');
      }
    });

    it('an op that ran out of time reads as a timeout, without what op wrote', async () => {
      mockExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error('spawnSync op ETIMEDOUT'), {
          code: 'ETIMEDOUT',
          stdout: 'concealed-field-value',
        });
      });

      const result = await client.fetchTransactions('hapoalim', new Date('2024-01-01'));

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toContain(
          '1Password did not answer within 120 seconds while reading userCode for hapoalim from ' +
            'op://Finance/Hapoalim/userCode, so the server stopped waiting.'
        );
        expect(result.errorMessage).not.toContain('concealed-field-value');
      }
      expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    });

    it('should return error for unknown provider', async () => {
      const result = await client.fetchTransactions(
        'unknown' as ProviderType,
        new Date('2024-01-01')
      );

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorType).toBe('generic');
        expect(result.errorMessage).toContain('Unknown provider');
      }
    });

    it('should filter transactions by end date', async () => {
      mockExecFileSync.mockReturnValueOnce('test-user').mockReturnValueOnce('test-pass');

      mockScrape.mockResolvedValue({
        success: true,
        accounts: [
          {
            accountNumber: '12345',
            txns: [
              {
                type: 'normal',
                date: '2024-01-10',
                processedDate: '2024-01-10',
                originalAmount: -100,
                originalCurrency: 'ILS',
                chargedAmount: -100,
                description: 'Before end date',
                status: 'completed',
              },
              {
                type: 'normal',
                date: '2024-01-20',
                processedDate: '2024-01-20',
                originalAmount: -200,
                originalCurrency: 'ILS',
                chargedAmount: -200,
                description: 'After end date',
                status: 'completed',
              },
            ],
          },
        ],
      });

      const result = await client.fetchTransactions(
        'visaCal',
        new Date('2024-01-01'),
        new Date('2024-01-15')
      );

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.accounts[0]?.txns).toHaveLength(1);
        expect(result.accounts[0]?.txns[0]?.description).toBe('Before end date');
      }
    });

    it('should handle scraper errors', async () => {
      mockExecFileSync.mockReturnValueOnce('test-user').mockReturnValueOnce('test-pass');

      mockScrape.mockResolvedValue({
        success: false,
        errorType: 'invalidPassword',
        errorMessage: 'Invalid password',
      });

      const result = await client.fetchTransactions('visaCal', new Date('2024-01-01'));

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorType).toBe('invalidPassword');
        expect(result.errorMessage).toBe('Invalid password');
      }
    });

    // What israeli-bank-scrapers 6.7.1 and 6.13.0 really return: SCREAMING_CASE `ScraperErrorTypes`,
    // and CHANGE_PASSWORD with no errorMessage at all.
    it.each([
      ['INVALID_PASSWORD', 'Login failed with INVALID_PASSWORD error', 'invalidPassword'],
      ['CHANGE_PASSWORD', undefined, 'changePassword'],
      ['TIMEOUT', 'waiting for redirect from https://x/login', 'timeout'],
      ['GENERAL_ERROR', 'Login failed with UNKNOWN_ERROR error', 'general'],
      ['ACCOUNT_BLOCKED', 'blocked', 'generic'],
      // Patch hunk 4's mapIdentityError: a saved OneZero token was refused (DECISIONS #94).
      ['TWO_FACTOR_RETRIEVER_MISSING', 'Saved OneZero token expired', 'twoFactorRetrieverMissing'],
    ])(
      "maps the library's %s failure to the declared error type",
      async (libraryType, libraryMessage, expected) => {
        mockExecFileSync.mockReturnValueOnce('test-user').mockReturnValueOnce('test-pass');
        mockScrape.mockResolvedValue({
          success: false,
          errorType: libraryType,
          ...(libraryMessage !== undefined ? { errorMessage: libraryMessage } : {}),
        } as unknown as ScraperResult);

        const result = await client.fetchTransactions('max', new Date('2024-01-01'));

        expect(result).toEqual({
          success: false,
          errorType: expected,
          errorMessage: libraryMessage ?? '',
        });
      }
    );

    it('should handle scraper exceptions', async () => {
      mockExecFileSync.mockReturnValueOnce('test-user').mockReturnValueOnce('test-pass');

      const thrown = new Error('Network error');
      mockScrape.mockRejectedValue(thrown);

      const result = await client.fetchTransactions('visaCal', new Date('2024-01-01'));

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorType).toBe('generic');
        expect(result.errorMessage).toBe('Network error');
        // For the log: its stack says where the library failed.
        expect(result.thrown).toBe(thrown);
      }
    });

    it('should use custom itemName when provided', async () => {
      mockExecFileSync
        .mockReturnValueOnce('sam-id')
        .mockReturnValueOnce('sam-card6')
        .mockReturnValueOnce('sam-password');

      mockScrape.mockResolvedValue({
        success: true,
        accounts: [{ accountNumber: '99999', txns: [] }],
      });

      const result = await client.fetchTransactions(
        'isracard',
        new Date('2024-01-01'),
        undefined,
        'Isracard-Sam'
      );

      expect(result.success).toBe(true);

      // Verify 1Password was called with custom item name
      expect(mockExecFileSync).toHaveBeenCalledWith(
        'op',
        ['read', 'op://Finance/Isracard-Sam/id'],
        OP_OPTS
      );
      expect(mockExecFileSync).toHaveBeenCalledWith(
        'op',
        ['read', 'op://Finance/Isracard-Sam/card6Digits'],
        OP_OPTS
      );
      expect(mockExecFileSync).toHaveBeenCalledWith(
        'op',
        ['read', 'op://Finance/Isracard-Sam/password'],
        OP_OPTS
      );
    });

    it('should use default itemName when not provided', async () => {
      mockExecFileSync
        .mockReturnValueOnce('my-id')
        .mockReturnValueOnce('my-card6')
        .mockReturnValueOnce('my-password');

      mockScrape.mockResolvedValue({
        success: true,
        accounts: [{ accountNumber: '12345', txns: [] }],
      });

      const result = await client.fetchTransactions('isracard', new Date('2024-01-01'));

      expect(result.success).toBe(true);

      // Verify 1Password was called with default item name
      expect(mockExecFileSync).toHaveBeenCalledWith(
        'op',
        ['read', 'op://Finance/Isracard/id'],
        OP_OPTS
      );
    });

    it.each([
      'x"; touch /tmp/pwned; #',
      'Isra`whoami`card',
      '$(id)',
      'Isracard/extra',
      'Isra\ncard',
      '-Isracard',
      '../Isracard',
    ])('rejects the metacharacter item name %j before touching op', async (itemName) => {
      const result = await client.fetchTransactions(
        'isracard',
        new Date('2024-01-01'),
        undefined,
        itemName
      );

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toMatch(/Invalid 1Password item name/);
        expect(result.errorMessage).not.toContain('pwned');
      }
      expect(mockExecFileSync).not.toHaveBeenCalled();
      expect(mockExecSync).not.toHaveBeenCalled();
      expect(mockScrape).not.toHaveBeenCalled();
    });

    it('rejects a metacharacter vault before touching op', async () => {
      const evil = new ScraperClient({ vault: 'Finance; rm -rf ~' });
      const result = await evil.fetchTransactions('max', new Date('2024-01-01'));
      expect(result.success).toBe(false);
      if (!result.success) expect(result.errorMessage).toMatch(/Invalid 1Password vault name/);
      expect(mockExecFileSync).not.toHaveBeenCalled();
    });

    it('accepts a Hebrew / space / paren item name verbatim in the op:// ref', async () => {
      mockExecFileSync.mockReturnValue('v');
      mockScrape.mockResolvedValue({ success: true, accounts: [] });
      await client.fetchTransactions(
        'isracard',
        new Date('2024-01-01'),
        undefined,
        'ישראכרט - סאם (S)'
      );
      expect(mockExecFileSync).toHaveBeenCalledWith(
        'op',
        ['read', 'op://Finance/ישראכרט - סאם (S)/id'],
        OP_OPTS
      );
    });
  });

  describe('injected credentials', () => {
    it('should use injected credentials and never call op/execSync', async () => {
      client = new ScraperClient({
        credentials: {
          Hapoalim: { userCode: 'injected-user', password: 'injected-pass' },
        },
      });

      mockScrape.mockResolvedValue({
        success: true,
        accounts: [{ accountNumber: '12345', txns: [] }],
      });

      const result = await client.fetchTransactions('hapoalim', new Date('2024-01-01'));

      expect(result.success).toBe(true);
      expect(mockExecSync).not.toHaveBeenCalled();
      expect(mockExecFileSync).not.toHaveBeenCalled();
      expect(mockScrape).toHaveBeenCalledWith({
        userCode: 'injected-user',
        password: 'injected-pass',
      });
    });

    it('should look up the item by the resolved custom item name', async () => {
      client = new ScraperClient({
        credentials: {
          'Isracard-Sam': { id: 'sam-id', card6Digits: 'sam-card6', password: 'sam-pass' },
        },
      });
      mockScrape.mockResolvedValue({ success: true, accounts: [] });

      const result = await client.fetchTransactions(
        'isracard',
        new Date('2024-01-01'),
        undefined,
        'Isracard-Sam'
      );

      expect(result.success).toBe(true);
      expect(mockExecSync).not.toHaveBeenCalled();
      expect(mockExecFileSync).not.toHaveBeenCalled();
      expect(mockScrape).toHaveBeenCalledWith({
        id: 'sam-id',
        card6Digits: 'sam-card6',
        password: 'sam-pass',
      });
    });

    it('should error when the item is missing from the loaded bundle', async () => {
      client = new ScraperClient({ credentials: {} });

      const result = await client.fetchTransactions('hapoalim', new Date('2024-01-01'));

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toBe(
          'Credential item "Hapoalim" for provider "hapoalim" was not found in the injected credential bundle.'
        );
      }
      expect(mockExecSync).not.toHaveBeenCalled();
      expect(mockExecFileSync).not.toHaveBeenCalled();
      expect(mockScrape).not.toHaveBeenCalled();
    });

    it('should error when a required field is missing on the item', async () => {
      client = new ScraperClient({
        credentials: { Hapoalim: { userCode: 'injected-user' } },
      });

      const result = await client.fetchTransactions('hapoalim', new Date('2024-01-01'));

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toBe(
          'Credential item "Hapoalim" for provider "hapoalim" is missing field "password" in the injected credential bundle.'
        );
      }
      expect(mockExecSync).not.toHaveBeenCalled();
      expect(mockExecFileSync).not.toHaveBeenCalled();
      expect(mockScrape).not.toHaveBeenCalled();
    });

    it('should error when a required field is an empty string on the item', async () => {
      client = new ScraperClient({
        credentials: { Hapoalim: { userCode: 'injected-user', password: '' } },
      });

      const result = await client.fetchTransactions('hapoalim', new Date('2024-01-01'));

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toBe(
          'Credential item "Hapoalim" for provider "hapoalim" is missing field "password" in the injected credential bundle.'
        );
      }
      expect(mockExecSync).not.toHaveBeenCalled();
      expect(mockExecFileSync).not.toHaveBeenCalled();
      expect(mockScrape).not.toHaveBeenCalled();
    });

    it('should pass only the required fields to scraper.scrape when the injected item carries extra fields', async () => {
      client = new ScraperClient({
        credentials: {
          Hapoalim: {
            userCode: 'injected-user',
            password: 'injected-pass',
            otpCode: '123456',
            notes: 'some note',
          },
        },
      });

      mockScrape.mockResolvedValue({
        success: true,
        accounts: [{ accountNumber: '12345', txns: [] }],
      });

      const result = await client.fetchTransactions('hapoalim', new Date('2024-01-01'));

      expect(result.success).toBe(true);
      expect(mockExecSync).not.toHaveBeenCalled();
      expect(mockExecFileSync).not.toHaveBeenCalled();
      expect(mockScrape).toHaveBeenCalledWith({
        userCode: 'injected-user',
        password: 'injected-pass',
      });
      // Assert the exact object passed to scrape() has no extra keys.
      expect(Object.keys(mockScrape.mock.calls[0]?.[0] as object)).toEqual([
        'userCode',
        'password',
      ]);
    });

    it('should fall back to op read when no credentials config is provided', async () => {
      client = new ScraperClient({ vault: 'Finance' });
      mockExecFileSync.mockReturnValueOnce('op-user-code').mockReturnValueOnce('op-password');
      mockScrape.mockResolvedValue({ success: true, accounts: [] });

      const result = await client.fetchTransactions('hapoalim', new Date('2024-01-01'));

      expect(result.success).toBe(true);
      expect(mockExecFileSync).toHaveBeenCalledTimes(2);
      expect(mockScrape).toHaveBeenCalledWith({
        userCode: 'op-user-code',
        password: 'op-password',
      });
    });
  });

  describe('progress events', () => {
    const hapoalimClient = (): InstanceType<typeof ScraperClient> =>
      new ScraperClient({ credentials: { Hapoalim: { userCode: 'u', password: 'p' } } });

    it('forwards each progress event type to the onProgress callback', async () => {
      let listener: ProgressListener | undefined;
      mockCreateScraper.mockReturnValue({
        scrape: mockScrape,
        onProgress: (l) => {
          listener = l;
        },
      });
      mockScrape.mockImplementation(() => {
        listener?.('hapoalim', { type: 'LOGGING_IN' });
        listener?.('hapoalim', { type: 'LOGIN_SUCCESS' });
        return Promise.resolve({ success: true, accounts: [] });
      });
      const seen: string[] = [];

      await hapoalimClient().fetchTransactions(
        'hapoalim',
        new Date('2024-01-01'),
        undefined,
        undefined,
        (type) => seen.push(type)
      );

      expect(seen).toEqual(['LOGGING_IN', 'LOGIN_SUCCESS']);
    });

    it('does not subscribe to progress events when no callback is given', async () => {
      const onProgress = jest.fn<(listener: ProgressListener) => void>();
      mockCreateScraper.mockReturnValue({ scrape: mockScrape, onProgress });
      mockScrape.mockResolvedValue({ success: true, accounts: [] });

      await hapoalimClient().fetchTransactions('hapoalim', new Date('2024-01-01'));

      expect(onProgress).not.toHaveBeenCalled();
    });
  });

  // DECISIONS #96: a Visa Cal scrape watches its login POST and reports, without values,
  // whether it carried the saved username and password.
  describe('login check', () => {
    const CAL_LOGIN = LOGIN_REQUEST_URLS.visaCal!;
    const calClient = (): InstanceType<typeof ScraperClient> =>
      new ScraperClient({ credentials: { CAL: { username: 'alex7101', password: 'Pa55-w0rd!' } } });

    /** Runs the library's `preparePage` with a fake page and sends one login POST through it. */
    async function sendLogin(body: string, status: number): Promise<void> {
      const options = mockCreateScraper.mock.calls.at(-1)?.[0];
      const page = new EventEmitter();
      await options?.preparePage?.(page as never);
      const request = {
        url: () => CAL_LOGIN,
        method: () => 'POST',
        postData: () => body,
        fetchPostData: () => Promise.resolve(body),
      };
      page.emit('request', request);
      page.emit('response', { status: () => status, request: () => request });
    }

    it('a rejected Visa Cal login reports that the saved values were sent, and the status', async () => {
      mockScrape.mockImplementation(async () => {
        await sendLogin(JSON.stringify({ u: 'alex7101', p: 'Pa55-w0rd!' }), 400);
        return { success: false, errorType: 'invalidPassword', errorMessage: '' };
      });

      const result = await calClient().fetchTransactions('visaCal', new Date('2024-01-01'));

      expect(result).toEqual({
        success: false,
        errorType: 'invalidPassword',
        errorMessage: '',
        loginCheck: { submitted: true, matchesSaved: true, status: 400 },
      });
    });

    it('a successful Visa Cal scrape carries the check too', async () => {
      mockScrape.mockImplementation(async () => {
        await sendLogin(JSON.stringify({ u: 'alex7101', p: 'other' }), 200);
        return { success: true, accounts: [] };
      });

      const result = await calClient().fetchTransactions('visaCal', new Date('2024-01-01'));

      expect(result).toEqual({
        success: true,
        accounts: [],
        loginCheck: { submitted: true, matchesSaved: false, status: 200 },
      });
    });

    it('a scrape that never opened its page reports no check', async () => {
      mockScrape.mockResolvedValue({ success: false, errorType: 'generic', errorMessage: 'x' });

      const result = await calClient().fetchTransactions('visaCal', new Date('2024-01-01'));

      expect(result).toEqual({ success: false, errorType: 'generic', errorMessage: 'x' });
    });

    it('other providers get no preparePage and no check', async () => {
      client = new ScraperClient({ credentials: { Max: { username: 'u', password: 'p' } } });
      mockScrape.mockResolvedValue({ success: true, accounts: [] });

      const result = await client.fetchTransactions('max', new Date('2024-01-01'));

      expect(mockCreateScraper).toHaveBeenCalledWith(
        expect.not.objectContaining({ preparePage: expect.anything() })
      );
      expect(result).toEqual({ success: true, accounts: [] });
    });
  });

  // DECISIONS #85: the sync worker sets `--remote-debugging-pipe`; everyone else sets nothing.
  describe('browser args', () => {
    it("forwards configured args to the library's options, which hands them to puppeteer.launch", async () => {
      client = new ScraperClient({
        credentials: { Hapoalim: { userCode: 'u', password: 'p' } },
        args: ['--remote-debugging-pipe'],
      });
      mockScrape.mockResolvedValue({ success: true, accounts: [] });

      await client.fetchTransactions('hapoalim', new Date('2024-01-01'));

      expect(mockCreateScraper).toHaveBeenCalledWith(
        expect.objectContaining({ args: ['--remote-debugging-pipe'] })
      );
    });

    it("unset args send none, so the library's default launch is kept", async () => {
      client = new ScraperClient({ vault: 'Finance' });
      mockExecFileSync.mockReturnValueOnce('u').mockReturnValueOnce('p');
      mockScrape.mockResolvedValue({ success: true, accounts: [] });

      await client.fetchTransactions('hapoalim', new Date('2024-01-01'));

      expect(mockCreateScraper).toHaveBeenCalledTimes(1);
      expect(mockCreateScraper).toHaveBeenCalledWith(
        expect.not.objectContaining({ args: expect.anything() })
      );
    });
  });

  describe('keepAllRows', () => {
    const laterRow = {
      type: 'normal',
      date: '2024-01-20',
      processedDate: '2024-01-20',
      originalAmount: -200,
      originalCurrency: 'ILS',
      chargedAmount: -200,
      description: 'On the upcoming bill',
      status: 'completed',
    } as const;

    beforeEach(() => {
      client = new ScraperClient({
        credentials: { Isracard: { id: 'i', card6Digits: 'c', password: 'p' } },
      });
      mockScrape.mockResolvedValue({
        success: true,
        accounts: [{ accountNumber: '7101', txns: [{ ...laterRow }] }],
      });
    });

    it("turns off the library's own date filter", async () => {
      await client.fetchTransactions(
        'isracard',
        new Date('2024-01-01'),
        new Date('2024-01-15'),
        undefined,
        undefined,
        {
          keepAllRows: true,
        }
      );

      expect(mockCreateScraper).toHaveBeenCalledWith(
        expect.objectContaining({ outputData: { enableTransactionsFilterByDate: false } })
      );
    });

    it('keeps a row dated after endDate, which the client otherwise drops', async () => {
      const kept = await client.fetchTransactions(
        'isracard',
        new Date('2024-01-01'),
        new Date('2024-01-15'),
        undefined,
        undefined,
        {
          keepAllRows: true,
        }
      );
      expect(kept.success && kept.accounts[0]?.txns).toHaveLength(1);

      mockScrape.mockResolvedValue({
        success: true,
        accounts: [{ accountNumber: '7101', txns: [{ ...laterRow }] }],
      });
      const dropped = await client.fetchTransactions(
        'isracard',
        new Date('2024-01-01'),
        new Date('2024-01-15')
      );
      expect(dropped.success && dropped.accounts[0]?.txns).toHaveLength(0);
      // Said, so a missing row can be told from one the bank never sent.
      expect(dropped.success && dropped.accounts[0]?.rowsAfterEnd).toBe(1);
      expect(kept.success && kept.accounts[0]).not.toHaveProperty('rowsAfterEnd');
    });

    it('sets no outputData without the option, so a sync filters as before', async () => {
      await client.fetchTransactions('isracard', new Date('2024-01-01'), new Date('2024-01-15'));
      await client.fetchTransactions(
        'isracard',
        new Date('2024-01-01'),
        undefined,
        undefined,
        undefined,
        {
          keepAllRows: false,
        }
      );

      expect(mockCreateScraper).toHaveBeenCalledTimes(2);
      for (const call of mockCreateScraper.mock.calls) {
        expect(call[0]).not.toHaveProperty('outputData');
      }
    });
  });

  describe('resolveCredentialItemName', () => {
    it('returns the custom item name when provided', () => {
      expect(resolveCredentialItemName('hapoalim', 'MyCustomItem')).toBe('MyCustomItem');
    });

    it('returns the default item name for hapoalim', () => {
      expect(resolveCredentialItemName('hapoalim')).toBe('Hapoalim');
    });

    it('returns the default item name for visaCal', () => {
      expect(resolveCredentialItemName('visaCal')).toBe('CAL');
    });

    it('returns the default item name for isracard', () => {
      expect(resolveCredentialItemName('isracard')).toBe('Isracard');
    });
  });

  describe('credential field mappings', () => {
    const providers: Array<{ provider: ProviderType; expectedFields: string[] }> = [
      { provider: 'hapoalim', expectedFields: ['userCode', 'password'] },
      { provider: 'leumi', expectedFields: ['username', 'password'] },
      { provider: 'discount', expectedFields: ['id', 'password', 'num'] },
      { provider: 'visaCal', expectedFields: ['username', 'password'] },
      { provider: 'max', expectedFields: ['username', 'password'] },
      { provider: 'isracard', expectedFields: ['id', 'card6Digits', 'password'] },
      { provider: 'oneZero', expectedFields: ['email', 'password', 'otpLongTermToken'] },
    ];

    providers.forEach(({ provider, expectedFields }) => {
      it(`should have correct fields for ${provider}`, () => {
        const fields = ScraperClient.getCredentialFields(provider);
        expect(fields).toEqual(expectedFields);
      });
    });
  });
});
