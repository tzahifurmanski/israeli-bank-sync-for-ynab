import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CredentialBundle } from '@credentials/types';
import {
  CredentialReadError,
  CredentialBundleParseError,
  CredentialsNotLoadedError,
} from '@credentials/types';

// Mock the I/O boundaries `lib/credentials.ts` talks to — `loadCredentialBundle` (the note's
// `op read`), `readTokenItem` and `writeTokenItem` (the token item, DECISIONS #162) — so these
// tests exercise the REAL in-memory state machine (globalThis-backed) without touching
// 1Password. `writeNote` is mocked too, only so a test can prove the app never calls it.
const mocks = vi.hoisted(() => ({
  loadCredentialBundle: vi.fn(),
  readTokenItem: vi.fn(),
  writeTokenItem: vi.fn(),
  writeNote: vi.fn(),
  requireYnabAcknowledged: vi.fn(),
}));

vi.mock('@credentials/credential-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@credentials/credential-store')>()),
  loadCredentialBundle: mocks.loadCredentialBundle,
}));
vi.mock('@credentials/op-note', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@credentials/op-note')>()),
  writeNote: mocks.writeNote,
}));
vi.mock('@credentials/op-token-item', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@credentials/op-token-item')>()),
  readTokenItem: mocks.readTokenItem,
  writeTokenItem: mocks.writeTokenItem,
}));
// YNAB's third-party notice (DECISIONS #158) reads a file under the project root; its own test
// covers that. Here it is acknowledged unless a test says otherwise.
vi.mock('./ynab-acknowledgement', () => ({
  requireYnabAcknowledged: mocks.requireYnabAcknowledged,
}));

import { redact, clearRegisteredSecretValues } from '@sync/redact';
import { ApiError } from './api-errors';
import {
  loadCredentials,
  getCredentialStatus,
  getYnabToken,
  getBankCredentialsMap,
  updateBankField,
  persistPendingChanges,
  __resetCredentialStateForTests,
} from './credentials';
import { logCapture } from './test-support/log-capture';

function makeBundle(overrides: Partial<CredentialBundle> = {}): CredentialBundle {
  return {
    schemaVersion: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ynab: { accessToken: 'SENTINEL_YNAB_TOKEN' },
    banks: {
      BankHapoalim: {
        provider: 'hapoalim',
        fields: { userCode: 'SENTINEL_USER_CODE', password: 'SENTINEL_PASSWORD' },
      },
    },
    ...overrides,
  };
}

/** The default bundle plus a OneZero login, the only kind whose fields the app saves. */
function withOneZero(overrides: Partial<CredentialBundle> = {}): CredentialBundle {
  const bundle = makeBundle(overrides);
  bundle.banks['OneZero-Alex'] = {
    provider: 'oneZero',
    fields: {
      email: 'SENTINEL_EMAIL',
      password: 'SENTINEL_ONEZERO_PASSWORD',
      otpLongTermToken: 'SENTINEL_NOTE_TOKEN',
    },
  };
  return bundle;
}

beforeEach(() => {
  __resetCredentialStateForTests();
  mocks.loadCredentialBundle.mockReset();
  mocks.readTokenItem.mockReset().mockReturnValue(null);
  mocks.writeTokenItem.mockReset();
  mocks.writeNote.mockReset();
  mocks.requireYnabAcknowledged.mockReset();
});

afterEach(() => {
  clearRegisteredSecretValues();
});

describe('getCredentialStatus — the log file (DECISIONS #125)', () => {
  it('names the log file while the server writes one, so the gate can point at it', async () => {
    const { configureLogFile } = await import('@sync/log-file');
    mocks.loadCredentialBundle.mockImplementation(() => {
      throw new Error('locked');
    });
    await loadCredentials();
    configureLogFile({ dir: '/nonexistent-dir-for-this-test' }); // nothing is written here
    try {
      expect(getCredentialStatus().logFile).toBe('data/logs/events.jsonl');
    } finally {
      configureLogFile(null);
    }
    expect(getCredentialStatus()).not.toHaveProperty('logFile');
  });
});

describe('loadCredentials', () => {
  it('success -> ready, and accessors work', async () => {
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());

    const result = await loadCredentials();

    expect(result).toEqual({ status: 'ready' });
    expect(getCredentialStatus().status).toBe('ready');
    expect(getCredentialStatus()).not.toHaveProperty('logFile'); // no log configured here
    expect(getYnabToken()).toBe('SENTINEL_YNAB_TOKEN');
    expect(getBankCredentialsMap()).toEqual({
      BankHapoalim: { userCode: 'SENTINEL_USER_CODE', password: 'SENTINEL_PASSWORD' },
    });
  });

  it('CredentialReadError -> status error, errorKind read', async () => {
    mocks.loadCredentialBundle.mockImplementation(() => {
      throw new CredentialReadError('1Password is locked');
    });

    const result = await loadCredentials();

    expect(result.status).toBe('error');
    expect(result.errorMessage).toBe('1Password is locked');
    expect(getCredentialStatus()).toMatchObject({
      status: 'error',
      errorKind: 'read',
      errorMessage: '1Password is locked',
    });
  });

  it('CredentialBundleParseError -> status error, errorKind parse', async () => {
    mocks.loadCredentialBundle.mockImplementation(() => {
      throw new CredentialBundleParseError('"banks" is not a JSON object');
    });

    await loadCredentials();

    expect(getCredentialStatus()).toMatchObject({
      status: 'error',
      errorKind: 'parse',
      errorMessage: 'Invalid credential bundle: "banks" is not a JSON object',
    });
  });

  it('an unexpected error -> status error, errorKind unknown', async () => {
    mocks.loadCredentialBundle.mockImplementation(() => {
      throw new Error('something else broke');
    });

    await loadCredentials();

    expect(getCredentialStatus()).toMatchObject({ status: 'error', errorKind: 'unknown' });
  });

  it('is safe to call repeatedly: reload after an error succeeds', async () => {
    mocks.loadCredentialBundle.mockImplementationOnce(() => {
      throw new CredentialReadError('locked');
    });
    const first = await loadCredentials();
    expect(first.status).toBe('error');

    mocks.loadCredentialBundle.mockImplementationOnce(() => makeBundle());
    const second = await loadCredentials();

    expect(second.status).toBe('ready');
    expect(getCredentialStatus().errorKind).toBeUndefined();
    expect(getCredentialStatus().errorMessage).toBeUndefined();
  });

  // DECISIONS #130: a 1Password that never answers reaches the gate as a retryable read error.
  // A REAL hanging child, through the real store and the real bounded runner (the test seam's
  // short bound); the stub is called by its absolute path, never by the bare name `op`.
  it.skipIf(process.platform === 'win32')(
    'an op that never answers: errorKind read with the timeout text, and Retry loads afresh',
    async () => {
      const { loadCredentialBundle } = await vi.importActual<
        typeof import('@credentials/credential-store')
      >('@credentials/credential-store');
      const { __opExecWithTimeoutForTests } =
        await vi.importActual<typeof import('@credentials/op-exec')>('@credentials/op-exec');
      const dir = mkdtempSync(path.join(tmpdir(), 'ibs-gate-op-'));
      try {
        const hang = path.join(dir, 'op-hang');
        writeFileSync(
          hang,
          '#!/bin/sh\nif [ "$1" = warm ]; then exit 0; fi\ntrap \'\' TERM\nexec sleep 30\n',
          { mode: 0o755 }
        );
        // Run once first: macOS checks a new executable on its first run, slower than the bound.
        __opExecWithTimeoutForTests(10_000)(hang, ['warm']);
        const bounded = __opExecWithTimeoutForTests(300);
        mocks.loadCredentialBundle.mockImplementationOnce(() =>
          loadCredentialBundle({
            vault: 'V',
            item: 'I',
            exec: (_cmd, args, input) => bounded(hang, args, input),
          })
        );

        const began = performance.now();
        const result = await loadCredentials();
        expect(performance.now() - began).toBeLessThan(2000);

        expect(result.status).toBe('error');
        expect(getCredentialStatus()).toMatchObject({ status: 'error', errorKind: 'read' });
        expect(getCredentialStatus().errorMessage).toBe(
          '1Password did not answer within 0.3 seconds, so the app stopped waiting. If ' +
            '1Password asked you to approve access, approve it (or unlock the 1Password app), ' +
            'then retry. (The app was reading the "I" note in vault "V".)'
        );

        // Retry (the gate's button posts /api/credentials/reload → loadCredentials again).
        mocks.loadCredentialBundle.mockImplementationOnce(() => makeBundle());
        expect((await loadCredentials()).status).toBe('ready');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  describe('dirty guard', () => {
    it('aborts the reload when a pending edit is dirty and the persist retry also fails, keeping state intact', async () => {
      mocks.loadCredentialBundle.mockReturnValue(withOneZero());
      await loadCredentials();
      mocks.writeTokenItem.mockImplementation(() => {
        throw new Error('op write failed');
      });
      updateBankField('OneZero-Alex', 'otpLongTermToken', 'NEW_SENTINEL_TOKEN');
      expect(getCredentialStatus().dirty).toBe(true);

      mocks.loadCredentialBundle.mockClear();
      mocks.writeTokenItem.mockImplementation(() => {
        throw new Error('still locked');
      });

      const result = await loadCredentials();

      // Reload never even ran — persistPendingChanges's retry failed first, so the whole
      // reload is aborted rather than discarding the unpersisted edit.
      expect(mocks.loadCredentialBundle).not.toHaveBeenCalled();
      expect(result.status).toBe('ready');
      expect(result.errorMessage).toBe(
        'unsaved credential changes could not be written to 1Password — retry save before reloading'
      );
      expect(getCredentialStatus()).toMatchObject({ status: 'ready', dirty: true });
      // The in-memory edit (and the rest of the bundle) survives untouched.
      expect(getBankCredentialsMap()['OneZero-Alex']?.otpLongTermToken).toBe('NEW_SENTINEL_TOKEN');
      expect(mocks.writeNote).not.toHaveBeenCalled();
    });

    it('lets the reload proceed when a pending edit is dirty but the persist retry succeeds', async () => {
      mocks.loadCredentialBundle.mockReturnValue(withOneZero());
      await loadCredentials();
      mocks.writeTokenItem.mockImplementationOnce(() => {
        throw new Error('op write failed');
      });
      updateBankField('OneZero-Alex', 'otpLongTermToken', 'NEW_SENTINEL_TOKEN');
      expect(getCredentialStatus().dirty).toBe(true);

      // The retry inside loadCredentials succeeds this time, so the reload actually runs.
      mocks.writeTokenItem.mockImplementation(() => undefined);
      mocks.loadCredentialBundle.mockReturnValue(
        withOneZero({ updatedAt: '2026-03-03T00:00:00.000Z' })
      );

      const result = await loadCredentials();

      expect(result).toEqual({ status: 'ready' });
      expect(mocks.loadCredentialBundle).toHaveBeenCalled();
      expect(getCredentialStatus().dirty).toBeFalsy();
      expect(getCredentialStatus().pendingPersistError).toBeUndefined();
      // The reload replaced the bundle wholesale — the edited token is gone, replaced by the
      // freshly loaded value (here the note's, since the token item read returns nothing).
      expect(getBankCredentialsMap()['OneZero-Alex']?.otpLongTermToken).toBe('SENTINEL_NOTE_TOKEN');
    });
  });
});

describe('fake-credentials mode (YNAB_SYNC_FAKE_CREDENTIALS)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is a no-op when the env var is unset — normal loadCredentials still calls loadCredentialBundle', async () => {
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());

    await loadCredentials();

    expect(mocks.loadCredentialBundle).toHaveBeenCalledTimes(1);
    expect(getYnabToken()).toBe('SENTINEL_YNAB_TOKEN');
  });

  it('short-circuits to a ready fake bundle, never touching op', async () => {
    vi.stubEnv('YNAB_SYNC_FAKE_CREDENTIALS', '1');

    const result = await loadCredentials();

    expect(result).toEqual({ status: 'ready' });
    expect(mocks.loadCredentialBundle).not.toHaveBeenCalled();
    expect(getCredentialStatus()).toMatchObject({ status: 'ready', bankItemNames: ['Fake-Item'] });
    expect(getYnabToken()).toBe('fake-test-token');
    expect(getBankCredentialsMap()).toEqual({
      'Fake-Item': { username: 'fake', password: 'fake-password' },
    });
  });

  it('reload re-installs the fake bundle (idempotent, still never touches op)', async () => {
    vi.stubEnv('YNAB_SYNC_FAKE_CREDENTIALS', '1');
    await loadCredentials();

    const second = await loadCredentials();

    expect(second).toEqual({ status: 'ready' });
    expect(mocks.loadCredentialBundle).not.toHaveBeenCalled();
    expect(getCredentialStatus().status).toBe('ready');
  });

  it('updateBankField refuses a field that is not a OneZero token, as it does with op', async () => {
    vi.stubEnv('YNAB_SYNC_FAKE_CREDENTIALS', '1');
    await loadCredentials();

    expect(() => updateBankField('Fake-Item', 'password', 'new-fake-password')).toThrow(
      /only a OneZero login's otpLongTermToken or phone/
    );
    expect(getBankCredentialsMap()['Fake-Item']?.password).toBe('fake-password');
  });

  it('persistPendingChanges is a no-op success and never writes', async () => {
    vi.stubEnv('YNAB_SYNC_FAKE_CREDENTIALS', '1');
    await loadCredentials();

    const result = persistPendingChanges();

    expect(result).toEqual({ persisted: true });
    expect(mocks.writeTokenItem).not.toHaveBeenCalled();
    expect(mocks.writeNote).not.toHaveBeenCalled();
  });

  it('is read fresh per call, not cached at import time — flipping mid-run takes effect immediately', async () => {
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());
    await loadCredentials();
    expect(getYnabToken()).toBe('SENTINEL_YNAB_TOKEN');

    vi.stubEnv('YNAB_SYNC_FAKE_CREDENTIALS', '1');
    await loadCredentials();
    expect(getYnabToken()).toBe('fake-test-token');

    vi.unstubAllEnvs();
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());
    await loadCredentials();
    expect(getYnabToken()).toBe('SENTINEL_YNAB_TOKEN');
  });
});

describe('demo mode (YNAB_SYNC_DEMO, DECISIONS #129)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('installs the demo bundle and never touches op, and the status says demo', async () => {
    vi.stubEnv('YNAB_SYNC_DEMO', '1');

    expect(await loadCredentials()).toEqual({ status: 'ready' });

    expect(mocks.loadCredentialBundle).not.toHaveBeenCalled();
    expect(getYnabToken()).toBe('ynab-sync-demo-token-not-a-real-secret');
    expect(getCredentialStatus()).toEqual({
      status: 'ready',
      bankItemNames: ['Demo-OneZero', 'Demo-VisaCal', 'Demo-Max-Alex', 'Demo-Max-Sam', 'Demo-Amex'],
      demo: true,
    });
  });

  it('wins over YNAB_SYNC_FAKE_CREDENTIALS, and never writes the note', async () => {
    vi.stubEnv('YNAB_SYNC_DEMO', '1');
    vi.stubEnv('YNAB_SYNC_FAKE_CREDENTIALS', '1');
    await loadCredentials();

    expect(getCredentialStatus().bankItemNames).toContain('Demo-VisaCal');
    expect(updateBankField('Demo-OneZero', 'otpLongTermToken', 'x')).toEqual({ persisted: true });
    expect(mocks.writeTokenItem).not.toHaveBeenCalled();
    expect(mocks.writeNote).not.toHaveBeenCalled();
    expect(mocks.readTokenItem).not.toHaveBeenCalled();
  });

  it('is off for any value but 1: the real load runs and the status carries no demo flag', async () => {
    vi.stubEnv('YNAB_SYNC_DEMO', 'true');
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());

    await loadCredentials();

    expect(mocks.loadCredentialBundle).toHaveBeenCalledTimes(1);
    expect(getYnabToken()).toBe('SENTINEL_YNAB_TOKEN');
    expect(getCredentialStatus().demo).toBeUndefined();
  });
});

describe("getYnabToken and YNAB's third-party notice (DECISIONS #158)", () => {
  it('refuses with the 428 until the notice is acknowledged, after the credentials check', async () => {
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());
    await loadCredentials();
    mocks.requireYnabAcknowledged.mockImplementation(() => {
      throw new ApiError(428, "Acknowledge the notice about YNAB's terms first");
    });

    expect(() => getYnabToken()).toThrow(ApiError);
    expect(mocks.requireYnabAcknowledged).toHaveBeenCalledTimes(1);
    // The other accessors do not reach YNAB and are not held by it.
    expect(() => getBankCredentialsMap()).not.toThrow();
  });

  it('reports credentials not loaded first: the notice is never asked before 1Password', () => {
    mocks.requireYnabAcknowledged.mockImplementation(() => {
      throw new ApiError(428, 'not acknowledged');
    });
    expect(() => getYnabToken()).toThrow(CredentialsNotLoadedError);
    expect(mocks.requireYnabAcknowledged).not.toHaveBeenCalled();
  });
});

describe('accessors before load', () => {
  it('getYnabToken throws CredentialsNotLoadedError', () => {
    expect(() => getYnabToken()).toThrow(CredentialsNotLoadedError);
  });

  it('getBankCredentialsMap throws CredentialsNotLoadedError', () => {
    expect(() => getBankCredentialsMap()).toThrow(CredentialsNotLoadedError);
  });

  it('updateBankField throws CredentialsNotLoadedError', () => {
    expect(() => updateBankField('OneZero-Alex', 'otpLongTermToken', 'x')).toThrow(
      CredentialsNotLoadedError
    );
  });
});

describe('updateBankField', () => {
  it('registers the new value with redact() — a rotated token is scrubbed from then on', async () => {
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());
    await loadCredentials();
    mocks.writeTokenItem.mockImplementation(() => {});
    expect(redact('login with ROTATED_TOKEN_VALUE failed')).toBe(
      'login with ROTATED_TOKEN_VALUE failed'
    );

    updateBankField('OneZero-Alex', 'otpLongTermToken', 'ROTATED_TOKEN_VALUE');

    expect(redact('login with ROTATED_TOKEN_VALUE failed')).toBe('login with [redacted] failed');
  });

  it('updates the in-memory bundle immediately and clears dirty on a successful write-back', async () => {
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());
    await loadCredentials();
    mocks.writeTokenItem.mockImplementation(() => undefined);

    const result = updateBankField('OneZero-Alex', 'otpLongTermToken', 'NEW_SENTINEL_TOKEN');

    expect(result).toEqual({ persisted: true });
    expect(getBankCredentialsMap()['OneZero-Alex']?.otpLongTermToken).toBe('NEW_SENTINEL_TOKEN');
    expect(getCredentialStatus().dirty).toBeFalsy();
  });

  // DECISIONS #162: the app never writes the note that holds the bank passwords.
  it('a OneZero save writes the token item alone, with only the OneZero fields, and never the note', async () => {
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());
    await loadCredentials();
    mocks.writeTokenItem.mockImplementation(() => undefined);

    updateBankField('OneZero-Alex', 'otpLongTermToken', 'NEW_SENTINEL_TOKEN');
    updateBankField('OneZero-Alex', 'phone', '+15550001111');

    expect(mocks.writeNote).not.toHaveBeenCalled();
    expect(mocks.writeTokenItem).toHaveBeenCalledTimes(2);
    const written = mocks.writeTokenItem.mock.calls.at(-1)?.[0] as unknown;
    expect(written).toMatchObject({
      schemaVersion: 1,
      oneZero: {
        'OneZero-Alex': { otpLongTermToken: 'NEW_SENTINEL_TOKEN', phone: '+15550001111' },
      },
    });
    // Nothing from the note travels with it: no password, no other login, no YNAB token.
    const json = JSON.stringify(written);
    for (const secret of [
      'SENTINEL_PASSWORD',
      'SENTINEL_ONEZERO_PASSWORD',
      'SENTINEL_EMAIL',
      'SENTINEL_USER_CODE',
      'SENTINEL_YNAB_TOKEN',
    ]) {
      expect(json).not.toContain(secret);
    }
  });

  it('keeps the other OneZero logins the token item already holds', async () => {
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());
    mocks.readTokenItem.mockReturnValue({
      schemaVersion: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      oneZero: { 'OneZero-Sam': { otpLongTermToken: 'SAM_TOKEN' } },
    });
    await loadCredentials();
    mocks.writeTokenItem.mockImplementation(() => undefined);

    updateBankField('OneZero-Alex', 'otpLongTermToken', 'NEW_SENTINEL_TOKEN');

    expect(mocks.writeTokenItem.mock.calls.at(-1)?.[0]).toMatchObject({
      oneZero: {
        'OneZero-Sam': { otpLongTermToken: 'SAM_TOKEN' },
        'OneZero-Alex': { otpLongTermToken: 'NEW_SENTINEL_TOKEN' },
      },
    });
  });

  it.each([
    ['a bank login', 'BankHapoalim', 'password'],
    ['a OneZero field the app never obtains', 'OneZero-Alex', 'password'],
    ['a OneZero field it does not know', 'OneZero-Alex', 'email'],
  ])('refuses %s, and writes nothing', async (_what, itemName, field) => {
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());
    await loadCredentials();
    const before = getBankCredentialsMap();

    expect(() => updateBankField(itemName, field, 'x')).toThrow(
      /only a OneZero login's otpLongTermToken or phone/
    );

    expect(getBankCredentialsMap()).toEqual(before);
    expect(mocks.writeTokenItem).not.toHaveBeenCalled();
    expect(mocks.writeNote).not.toHaveBeenCalled();
  });

  it('a persist failure sets dirty + pendingPersistError but keeps the in-memory update', async () => {
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());
    await loadCredentials();
    mocks.writeTokenItem.mockImplementation(() => {
      throw new Error('op write failed');
    });

    const result = updateBankField('OneZero-Alex', 'otpLongTermToken', 'NEW_SENTINEL_TOKEN');

    expect(result).toEqual({ persisted: false, error: 'op write failed' });
    expect(getCredentialStatus().dirty).toBe(true);
    expect(getCredentialStatus().pendingPersistError).toBe('op write failed');
    // In-memory update survives the persist failure.
    expect(getBankCredentialsMap()['OneZero-Alex']?.otpLongTermToken).toBe('NEW_SENTINEL_TOKEN');
  });

  it('throws, naming the item, for an unknown bank item', async () => {
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());
    await loadCredentials();

    expect(() => updateBankField('DoesNotExist', 'otpLongTermToken', 'x')).toThrow(/DoesNotExist/);
  });
});

describe('loading the token item (DECISIONS #162)', () => {
  it('lays the saved token and phone over the note, for OneZero logins only', async () => {
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());
    mocks.readTokenItem.mockReturnValue({
      schemaVersion: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      oneZero: {
        'OneZero-Alex': { otpLongTermToken: 'SAVED_TOKEN', phone: '+15550001111' },
        // Not a OneZero login in the note, and a login the note no longer has: both ignored.
        BankHapoalim: { otpLongTermToken: 'NOT_FOR_A_BANK' },
        'OneZero-Gone': { otpLongTermToken: 'ORPHAN' },
      },
    });

    expect(await loadCredentials()).toEqual({ status: 'ready' });

    const map = getBankCredentialsMap();
    expect(map['OneZero-Alex']).toEqual({
      email: 'SENTINEL_EMAIL',
      password: 'SENTINEL_ONEZERO_PASSWORD',
      otpLongTermToken: 'SAVED_TOKEN',
      phone: '+15550001111',
    });
    expect(map.BankHapoalim).toEqual({
      userCode: 'SENTINEL_USER_CODE',
      password: 'SENTINEL_PASSWORD',
    });
    expect(map).not.toHaveProperty('OneZero-Gone');
    // The saved token is registered with redact() like every loaded value.
    expect(redact('token SAVED_TOKEN')).toBe('token [redacted]');
  });

  it("with no token item, keeps the note's own OneZero token (an install from before it)", async () => {
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());

    await loadCredentials();

    expect(mocks.readTokenItem).toHaveBeenCalledTimes(1);
    expect(getBankCredentialsMap()['OneZero-Alex']?.otpLongTermToken).toBe('SENTINEL_NOTE_TOKEN');
  });

  it('does not read the token item when the note has no OneZero login', async () => {
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());

    await loadCredentials();

    expect(mocks.readTokenItem).not.toHaveBeenCalled();
  });

  it.each([
    ['CredentialReadError', () => new CredentialReadError('token item locked'), 'read'],
    [
      'CredentialBundleParseError',
      () => new CredentialBundleParseError('the token item is not JSON'),
      'parse',
    ],
  ])('a %s from the token item fails the load like the note', async (_k, make, kind) => {
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());
    mocks.readTokenItem.mockImplementation(() => {
      throw make();
    });

    expect((await loadCredentials()).status).toBe('error');
    expect(getCredentialStatus()).toMatchObject({ status: 'error', errorKind: kind });
    expect(() => getBankCredentialsMap()).toThrow(CredentialsNotLoadedError);
  });
});

describe('persistPendingChanges', () => {
  it('is a no-op when nothing is pending', () => {
    expect(persistPendingChanges()).toEqual({ persisted: true });
  });

  it('retries the token item and clears dirty on success, never the note', async () => {
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());
    await loadCredentials();
    mocks.writeTokenItem.mockImplementationOnce(() => {
      throw new Error('op write failed');
    });
    updateBankField('OneZero-Alex', 'otpLongTermToken', 'NEW_SENTINEL_TOKEN');
    expect(getCredentialStatus().dirty).toBe(true);

    mocks.writeTokenItem.mockImplementationOnce(() => undefined);
    const result = persistPendingChanges();

    expect(result).toEqual({ persisted: true });
    expect(mocks.writeTokenItem).toHaveBeenCalledTimes(2);
    expect(mocks.writeTokenItem.mock.calls.at(-1)?.[0]).toMatchObject({
      oneZero: { 'OneZero-Alex': { otpLongTermToken: 'NEW_SENTINEL_TOKEN' } },
    });
    expect(mocks.writeNote).not.toHaveBeenCalled();
    expect(getCredentialStatus().dirty).toBeFalsy();
    expect(getCredentialStatus().pendingPersistError).toBeUndefined();
  });

  it('reports the new error when the retry still fails', async () => {
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());
    await loadCredentials();
    mocks.writeTokenItem.mockImplementation(() => {
      throw new Error('still locked');
    });
    updateBankField('OneZero-Alex', 'otpLongTermToken', 'NEW_SENTINEL_TOKEN');

    const result = persistPendingChanges();

    expect(result).toEqual({ persisted: false, error: 'still locked' });
  });
});

describe('getCredentialStatus', () => {
  it('never includes secret values, only status/bank-item-names', async () => {
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());
    await loadCredentials();

    const projection = getCredentialStatus();
    const json = JSON.stringify(projection);

    expect(json).not.toContain('SENTINEL_YNAB_TOKEN');
    expect(json).not.toContain('SENTINEL_USER_CODE');
    expect(json).not.toContain('SENTINEL_PASSWORD');
    expect(projection.bankItemNames).toEqual(['BankHapoalim']);
  });
});

describe('error text is redacted before it can reach the status projection', () => {
  const RAW =
    'Failed to read credentials from 1Password at op://YNAB-Automation/YNAB-Sync-Credentials/credentials. op error: password=hunter22';
  const SAFE =
    'Failed to read credentials from 1Password at op://[redacted]. op error: password=[redacted]';
  // CredentialBundleParseError's own constructor prepends this prefix to whatever detail
  // string it's given (see src/credentials/types.ts) — that prefix carries no secret, so
  // redact() correctly leaves it untouched; only the SAFE suffix differs from the other rows.
  const SAFE_PARSE = `Invalid credential bundle: ${SAFE}`;

  it.each([
    ['CredentialReadError', () => new CredentialReadError(RAW), SAFE],
    ['CredentialBundleParseError', () => new CredentialBundleParseError(RAW), SAFE_PARSE],
    ['an unexpected Error', () => new Error(RAW), SAFE],
  ])('%s → errorMessage carries no op:// ref and no secret value', async (_kind, make, safe) => {
    mocks.loadCredentialBundle.mockImplementation(() => {
      throw make();
    });

    const result = await loadCredentials();

    expect(result.errorMessage).toBe(safe);
    expect(getCredentialStatus().errorMessage).toBe(safe);
  });

  it('a failed write-back is redacted in pendingPersistError AND in the returned error', async () => {
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());
    await loadCredentials();
    mocks.writeTokenItem.mockImplementation(() => {
      throw new Error('op item edit failed: otpLongTermToken=abcd1234');
    });

    const result = updateBankField('OneZero-Alex', 'otpLongTermToken', 'NEW');

    expect(result).toEqual({
      persisted: false,
      error: 'op item edit failed: otpLongTermToken=[redacted]',
    });
    expect(getCredentialStatus().pendingPersistError).toBe(
      'op item edit failed: otpLongTermToken=[redacted]'
    );

    const retry = persistPendingChanges();
    expect(retry.error).toBe('op item edit failed: otpLongTermToken=[redacted]');
  });

  it('a successful load registers the bundle values with redact(), so a raw value with no key= prefix is scrubbed from then on', async () => {
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());
    expect(redact('login failed for SENTINEL_PASSWORD')).toBe('login failed for SENTINEL_PASSWORD'); // nothing registered yet

    await loadCredentials();

    expect(redact('login failed for SENTINEL_PASSWORD')).toBe('login failed for [redacted]');
    expect(redact('unexpected value SENTINEL_YNAB_TOKEN')).toBe('unexpected value [redacted]');
  });
});

describe('concurrent loads share ONE op read', () => {
  it('two concurrent loadCredentials() calls run loadCredentialBundle once and both resolve ready', async () => {
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());

    const [a, b] = await Promise.all([loadCredentials(), loadCredentials()]);

    expect(mocks.loadCredentialBundle).toHaveBeenCalledTimes(1);
    expect(a).toEqual({ status: 'ready' });
    expect(b).toEqual({ status: 'ready' });
  });

  it('a call made after the in-flight load settled runs a fresh load — single-flight, not a cache', async () => {
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());

    await loadCredentials();
    await loadCredentials();

    expect(mocks.loadCredentialBundle).toHaveBeenCalledTimes(2);
  });

  it('the in-flight promise never leaks into the status projection', async () => {
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());

    await Promise.all([loadCredentials(), loadCredentials()]);

    expect(Object.keys(getCredentialStatus()).sort()).toEqual(['bankItemNames', 'status']);
  });
});

describe('what the log keeps of a load and a save (DECISIONS #174)', () => {
  const log = logCapture();
  beforeEach(() => log.start());
  afterEach(() => log.stop());
  const logged = async () =>
    (await log.records()).map((r) => [r.event, r.attrs, r.error?.code, r.error?.message]);

  it('records each load, the one a person retries from the gate included', async () => {
    mocks.loadCredentialBundle.mockImplementationOnce(() => {
      throw new CredentialReadError('1Password is locked');
    });
    await loadCredentials();
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());
    await loadCredentials();

    expect(await logged()).toEqual([
      [
        'credentials.load_failed',
        { kind: 'read' },
        'CREDENTIALS_LOAD_FAILED',
        '1Password is locked',
      ],
      ['credentials.loaded', { bankItems: 2 }, undefined, undefined],
    ]);
  });

  it('records two loads in flight at once as the one load they share', async () => {
    mocks.loadCredentialBundle.mockReturnValue(makeBundle());
    await Promise.all([loadCredentials(), loadCredentials()]);
    expect(await logged()).toHaveLength(1);
  });

  it('records a save that 1Password did not take, and the retry that worked', async () => {
    mocks.loadCredentialBundle.mockReturnValue(withOneZero());
    await loadCredentials();
    mocks.writeTokenItem.mockImplementationOnce(() => {
      throw new Error('op refused NEW_SENTINEL_TOKEN');
    });
    updateBankField('OneZero-Alex', 'otpLongTermToken', 'NEW_SENTINEL_TOKEN');
    persistPendingChanges();

    expect((await logged()).slice(1)).toEqual([
      ['credentials.save_failed', undefined, 'CREDENTIALS_SAVE_FAILED', 'op refused [redacted]'],
      ['credentials.saved', undefined, undefined, undefined],
    ]);
  });
});
