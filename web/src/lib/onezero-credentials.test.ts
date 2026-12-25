// @vitest-environment node
/**
 * `resolveOneZeroCredentialItem` reads `loadSyncAccounts()` to find the configured oneZero
 * mapping. `loadSyncAccounts` returns a discriminated `SyncAccountsResult`
 * (`{ ok: true, mappings } | { ok: false, reason, message }`) instead of falling back to
 * `config/accounts.example.json` — this pins that an `{ ok: false }` load surfaces as the
 * existing 400 shape, carrying the loader's own message, without ever calling
 * `getBankCredentialsMap` (there is nothing to look up).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CredentialsNotLoadedError } from '@credentials/types';

const mocks = vi.hoisted(() => ({
  loadSyncAccounts: vi.fn(),
  getBankCredentialsMap: vi.fn(),
  unchangedLogin: vi.fn(),
}));
vi.mock('./accounts-config', () => ({ loadSyncAccounts: mocks.loadSyncAccounts }));
vi.mock('./credentials', () => ({ getBankCredentialsMap: mocks.getBankCredentialsMap }));
vi.mock('./login-source', () => ({ unchangedLogin: mocks.unchangedLogin }));

import { resolveOneZeroCredentialItem } from './onezero-credentials';

beforeEach(() => {
  mocks.loadSyncAccounts.mockReset();
  mocks.getBankCredentialsMap.mockReset();
  mocks.unchangedLogin.mockReset().mockResolvedValue({ itemName: 'OneZero', provider: 'oneZero' });
});

describe('resolveOneZeroCredentialItem', () => {
  it("a { ok: false } accounts config is a 400 carrying the loader's message", async () => {
    mocks.loadSyncAccounts.mockResolvedValue({
      ok: false,
      reason: 'missing',
      message:
        'config/accounts.json is missing — copy config/accounts.example.json and fill in your YNAB account ids',
    });

    expect(await resolveOneZeroCredentialItem()).toEqual({
      ok: false,
      status: 400,
      error:
        'config/accounts.json is missing — copy config/accounts.example.json and fill in your YNAB account ids',
    });
    expect(mocks.getBankCredentialsMap).not.toHaveBeenCalled();
  });

  it('no oneZero mapping is the existing 400', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({
      ok: true,
      mappings: [{ ynabAccountId: 'a', ynabAccountName: 'Max', provider: 'max' }],
    });

    expect(await resolveOneZeroCredentialItem()).toEqual({
      ok: false,
      status: 400,
      error: 'No oneZero account is configured in config/accounts.json',
    });
  });

  it('resolves the item name and fields for a configured oneZero account', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({
      ok: true,
      mappings: [
        {
          ynabAccountId: 'oz',
          ynabAccountName: 'One Zero',
          provider: 'oneZero',
          itemName: 'OneZero',
        },
      ],
    });
    mocks.getBankCredentialsMap.mockReturnValue({
      OneZero: { email: 'E', password: 'P', otpLongTermToken: 'T' },
    });

    expect(await resolveOneZeroCredentialItem()).toEqual({
      ok: true,
      itemName: 'OneZero',
      login: { itemName: 'OneZero', provider: 'oneZero' },
      fields: { email: 'E', password: 'P', otpLongTermToken: 'T' },
    });
  });

  it('an unloaded credential store (the not-loaded branch) is a 503', async () => {
    mocks.loadSyncAccounts.mockResolvedValue({
      ok: true,
      mappings: [
        {
          ynabAccountId: 'oz',
          ynabAccountName: 'One Zero',
          provider: 'oneZero',
          itemName: 'OneZero',
        },
      ],
    });
    mocks.getBankCredentialsMap.mockImplementation(() => {
      throw new CredentialsNotLoadedError();
    });

    expect(await resolveOneZeroCredentialItem()).toEqual({
      ok: false,
      status: 503,
      error: 'Credentials are not loaded — unlock 1Password from the gate and retry',
    });
  });
});
