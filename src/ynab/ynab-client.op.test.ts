/**
 * Tests for YnabClient's 1Password-backed access-token lookup (`getAccessToken`).
 *
 * `getAccessToken` is private, so it's exercised indirectly through a public
 * method (`getBudgets`). It shells out via `child_process.execFileSync`
 * (argv, never a shell string), so — same as scraper-client.test.ts /
 * provider-registry.test.ts in the israeli-banks MCP server — `child_process` is
 * mocked BEFORE `ynab-client.ts` is imported (a plain static `import` at the
 * top of this file would run before `jest.unstable_mockModule` takes effect
 * and shell out for real). This is kept in a separate file from
 * ynab-client.test.ts so that file's plain static import of `YnabClient`
 * stays untouched — the `accessToken` config used there bypasses
 * `getAccessToken`/1Password entirely.
 *
 * `global.fetch` is also mocked so no test here ever hits the network.
 */

import { jest, describe, it, expect, beforeAll, beforeEach } from '@jest/globals';
import { OP_NAME_PATTERN as ISRAELI_BANKS_OP_NAME_PATTERN } from '../../mcp-servers/israeli-banks/src/op-name.js';
import { jsonResponse } from './test-support/fake-response.js';

const mockExecSync = jest.fn<(cmd: string, options: unknown) => string>();
const mockExecFileSync = jest.fn<(file: string, args: string[], options: unknown) => string>();

jest.unstable_mockModule('child_process', () => ({
  execSync: mockExecSync,
  execFileSync: mockExecFileSync,
}));

// Import after mocking, in a hook: the root package is not ESM to the type checker, so this file
// cannot use a top-level `await` (same pattern as src/sync/demo-net-guard.process.test.ts).
type ClientModule = typeof import('./ynab-client.js');
let YnabClient: ClientModule['YnabClient'];
let OP_NAME_PATTERN: ClientModule['OP_NAME_PATTERN'];
let OP_REF: ClientModule['OP_REF'];
beforeAll(async () => {
  ({ YnabClient, OP_NAME_PATTERN, OP_REF } = await import('./ynab-client.js'));
});

const mockFetch = jest.fn<typeof fetch>();
global.fetch = mockFetch;

function mockBudgetsFetchOk(): void {
  mockFetch.mockResolvedValueOnce(jsonResponse({ data: { budgets: [] } }));
}

// Bounded (DECISIONS #130): 120 s for a person to answer the 1Password prompt, SIGKILL at the bound.
const OP_OPTS = {
  encoding: 'utf-8',
  stdio: ['pipe', 'pipe', 'pipe'],
  timeout: 120_000,
  killSignal: 'SIGKILL',
};

describe('YnabClient — getAccessToken (1Password)', () => {
  beforeEach(() => {
    mockExecSync.mockReset();
    mockExecFileSync.mockReset();
    mockFetch.mockReset();
  });

  it('shells `op read` for the default token ref when no config is provided', async () => {
    mockExecFileSync.mockReturnValueOnce('token-from-op\n');
    mockBudgetsFetchOk();

    const client = new YnabClient();
    await client.getBudgets();

    expect(mockExecFileSync).toHaveBeenCalledWith(
      'op',
      ['read', 'op://YNAB-Automation/ynab_api_token/password'],
      OP_OPTS
    );
    expect(mockExecSync).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.ynab.com/v1/budgets',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer token-from-op' }),
      })
    );
  });

  it('shells `op read` for a custom accessTokenRef when configured', async () => {
    mockExecFileSync.mockReturnValueOnce('custom-token\n');
    mockBudgetsFetchOk();

    const client = new YnabClient({ accessTokenRef: 'op://Finance/YNAB/api_token' });
    await client.getBudgets();

    expect(mockExecFileSync).toHaveBeenCalledWith(
      'op',
      ['read', 'op://Finance/YNAB/api_token'],
      OP_OPTS
    );
  });

  it('accepts a ref whose vault/item names contain spaces (OP_NAME_PATTERN explicitly allows them)', async () => {
    mockExecFileSync.mockReturnValueOnce('space-token\n');
    mockBudgetsFetchOk();

    const client = new YnabClient({ accessTokenRef: 'op://My Vault/YNAB Token/api_token' });
    await client.getBudgets();

    expect(mockExecFileSync).toHaveBeenCalledWith(
      'op',
      ['read', 'op://My Vault/YNAB Token/api_token'],
      OP_OPTS
    );
  });

  it('an op that ran out of time reads as a timeout, without what op wrote', async () => {
    mockExecFileSync.mockImplementationOnce(() => {
      throw Object.assign(new Error('spawnSync op ETIMEDOUT'), {
        code: 'ETIMEDOUT',
        stdout: 'concealed-token-value',
      });
    });

    const client = new YnabClient();
    const error = await client.getBudgets().then(
      () => undefined,
      (e: unknown) => e
    );

    expect((error as Error).message).toBe(
      '1Password did not answer within 120 seconds while reading the YNAB access token from ' +
        'op://YNAB-Automation/ynab_api_token/password, so the server stopped waiting. If ' +
        '1Password asked you to approve access, approve it (or unlock the 1Password app), then ' +
        'retry.'
    );
    expect((error as Error).message).not.toContain('concealed-token-value');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('memoizes the token: op is invoked exactly once across two API calls', async () => {
    mockExecFileSync.mockReturnValueOnce('token-from-op\n');
    mockBudgetsFetchOk();
    mockBudgetsFetchOk();

    const client = new YnabClient();
    await client.getBudgets();
    await client.getBudgets();

    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    expect(mockExecSync).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('never calls op (execFileSync or execSync) when config.accessToken is set', async () => {
    mockBudgetsFetchOk();

    const client = new YnabClient({ accessToken: 'direct-token' });
    await client.getBudgets();

    expect(mockExecFileSync).not.toHaveBeenCalled();
    expect(mockExecSync).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.ynab.com/v1/budgets',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer direct-token' }),
      })
    );
  });

  it('wraps an execFileSync failure in an error whose message names `op signin`', async () => {
    mockExecFileSync.mockImplementationOnce(() => {
      throw new Error('exit status 1');
    });

    const client = new YnabClient();

    await expect(client.getBudgets()).rejects.toThrow(
      "Failed to fetch YNAB access token from 1Password. Make sure you're signed in (run 'op signin') and the secret exists at op://YNAB-Automation/ynab_api_token/password. Original error: exit status 1"
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    'op://V/I/F"; echo pwned; "',
    'not-an-op-ref',
    'op://V/I',
    'op://V/I/F/extra',
    'op://-V/I/F',
    'op://V/I/f`whoami`',
  ])('rejects the malformed accessTokenRef %j before calling op or fetch', async (ref) => {
    const client = new YnabClient({ accessTokenRef: ref });
    await expect(client.getBudgets()).rejects.toThrow(/Invalid 1Password reference/);
    expect(mockExecFileSync).not.toHaveBeenCalled();
    expect(mockExecSync).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not echo a malformed ref in the error message', async () => {
    const client = new YnabClient({ accessTokenRef: 'op://V/I/F"; echo pwned-marker; "' });
    const error = await client.getBudgets().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Invalid 1Password reference/);
    expect((error as Error).message).not.toContain('pwned-marker');
  });

  it('duplicates the israeli-banks OP_NAME_PATTERN exactly (pins the two charsets equal)', () => {
    expect(OP_NAME_PATTERN.source).toBe(ISRAELI_BANKS_OP_NAME_PATTERN.source);
    expect(OP_NAME_PATTERN.flags).toBe(ISRAELI_BANKS_OP_NAME_PATTERN.flags);
  });

  it("pins OP_REF to the shared op:// ref literal (mirrored independently in src/credentials/op-location.ts, which this module does not import to avoid dragging child_process into this file's Jest ESM mock setup)", () => {
    expect(OP_REF.source).toBe(/^op:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.source);
  });
});
