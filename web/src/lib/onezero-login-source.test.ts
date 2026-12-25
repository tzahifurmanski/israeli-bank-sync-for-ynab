// @vitest-environment node
/**
 * A OneZero token is saved and restored by its login's name alone, so it must never be saved for a
 * login that `POST /api/accounts` has pointed somewhere else (DECISIONS #1082). The real account
 * store, credential state, flow store and code routes, over a real file; only OneZero, `op` and
 * the token item's write are fakes.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serializeTokenItem, type OneZeroTokens } from '@credentials/op-token-item';
import { routeRequest } from './test-support/route-request';

const mocks = vi.hoisted(() => ({
  root: '',
  /** The token item's content, or null when 1Password has none. */
  tokenItem: null as string | null,
  writeTokenItem: vi.fn(),
  requestOneZeroOtp: vi.fn(),
  verifyOneZeroOtp: vi.fn(),
  getOneZeroIdToken: vi.fn(),
  /** Awaited before `config/accounts.json` is written. */
  beforeWrite: () => Promise.resolve(),
}));

vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => mocks.root }));
vi.mock('./project-root', () => ({ getProjectRoot: () => mocks.root }));
vi.mock('./sync-jobs', () => ({ runningJobKind: () => null }));
vi.mock('@/lib/onezero-client-cert', () => ({ prepareOneZeroClientCert: () => {} }));
vi.mock('@credentials/op-token-item', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@credentials/op-token-item')>()),
  writeTokenItem: mocks.writeTokenItem,
}));
vi.mock('@sync/write-json-atomic', async (importOriginal) => {
  const real = await importOriginal<typeof import('@sync/write-json-atomic')>();
  return {
    writeJsonAtomic: async (file: string, value: unknown) => {
      await mocks.beforeWrite();
      await real.writeJsonAtomic(file, value);
    },
  };
});
vi.mock('@credentials/credential-load', async (importOriginal) => {
  const real = await importOriginal<typeof import('@credentials/credential-load')>();
  return {
    ...real,
    loadConfiguredCredentials: (dir: string, opts: object = {}) =>
      real.loadConfiguredCredentials(dir, {
        ...opts,
        exec: (_file, _args, input) => {
          if (String(input).includes('/Typo-Item/')) {
            throw new Error('could not find item Typo-Item');
          }
          if (mocks.tokenItem === null && String(input).includes('-tokens/tokens')) {
            throw new Error(`could not find item YNAB-Sync-Credentials-tokens`);
          }
          return String(input).replace(/\{\{ (op:[^}]*) \}\}/g, (_all, ref: string) =>
            ref.endsWith('-tokens/tokens') ? String(mocks.tokenItem) : `value of ${ref}`
          );
        },
      }),
  };
});
vi.mock('@sync/onezero-otp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sync/onezero-otp')>()),
  requestOneZeroOtp: mocks.requestOneZeroOtp,
  verifyOneZeroOtp: mocks.verifyOneZeroOtp,
  getOneZeroIdToken: mocks.getOneZeroIdToken,
}));

import { POST as requestCode } from '@/app/api/onezero/otp/request/route';
import { POST as verifyCode } from '@/app/api/onezero/otp/verify/route';
import { mutateAccountsConfig, parseAccountsMutation } from './accounts-store';
import { __resetCredentialStateForTests, loadCredentials } from './credentials';
import { __resetOtpFlowsForTests } from './onezero-otp-flows';

const ID_1 = 'aa000001-0000-4000-8000-000000007101';
const ID_2 = 'aa000002-0000-4000-8000-000000007102';
const MAX = { ynabAccountId: ID_1, ynabAccountName: 'Max Alex', provider: 'max' };
const ONEZERO = { ynabAccountId: ID_2, ynabAccountName: 'OneZero Sam', provider: 'oneZero' };

let accountsFile: string;
const write = (doc: unknown): void => writeFileSync(accountsFile, JSON.stringify(doc, null, 2));
const text = (): string => readFileSync(accountsFile, 'utf8');
const saveTokens = (oneZero: Record<string, OneZeroTokens>): void => {
  mocks.tokenItem = serializeTokenItem({
    schemaVersion: 1,
    updatedAt: '2026-12-25T10:00:00.000Z',
    oneZero,
  });
};

const mutate = (body: Record<string, unknown>) => mutateAccountsConfig(parseAccountsMutation(body));
const repoint = () =>
  mutate({ action: 'setLogin', itemName: 'OneZero', login: { item: 'Another-Item' } });

const post = (route: typeof requestCode, url: string, body: unknown) =>
  route(
    routeRequest(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
const request = () => post(requestCode, '/api/onezero/otp/request', { phone: '+972500000000' });
const verify = (flowId: string) =>
  post(verifyCode, '/api/onezero/otp/verify', { flowId, otpCode: '123456' });
const startFlow = async (): Promise<string> => {
  const res = await request();
  expect(res.status).toBe(200);
  return ((await res.json()) as { flowId: string }).flowId;
};

beforeEach(async () => {
  mocks.root = mkdtempSync(path.join(tmpdir(), 'ibs-onezero-source-'));
  mkdirSync(path.join(mocks.root, 'config'));
  accountsFile = path.join(mocks.root, 'config', 'accounts.json');
  mocks.tokenItem = null;
  mocks.beforeWrite = () => Promise.resolve();
  mocks.writeTokenItem.mockReset();
  mocks.requestOneZeroOtp.mockReset().mockResolvedValue({ otpContext: 'CTX' });
  mocks.verifyOneZeroOtp.mockReset().mockResolvedValue({ otpToken: 'OTP-TOKEN' });
  mocks.getOneZeroIdToken.mockReset().mockResolvedValue({ idToken: 'ID-TOKEN' });
  __resetCredentialStateForTests();
  __resetOtpFlowsForTests();
  write({ mappings: [ONEZERO] });
  expect(await loadCredentials()).toEqual({ status: 'ready' });
});

afterEach(() => {
  rmSync(mocks.root, { recursive: true, force: true });
});

describe('a OneZero sign-in and a change of its login source', () => {
  it('saves the token while the login still reads from the same place', async () => {
    const res = await verify(await startFlow());

    expect(res.status).toBe(200);
    expect(mocks.writeTokenItem).toHaveBeenLastCalledWith(
      expect.objectContaining({
        oneZero: { OneZero: { otpLongTermToken: 'ID-TOKEN', phone: '+972500000000' } },
      })
    );
    await expect(repoint()).rejects.toThrow(/new "itemName"/);
  });

  it('asks for no code while the loaded login is not the one the file names', async () => {
    await repoint();

    const res = await request();

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/changed since.*restart/);
    expect(mocks.requestOneZeroOtp).not.toHaveBeenCalled();
  });

  it('spends no code after the source changed under a pending one', async () => {
    const flowId = await startFlow();
    await repoint();

    expect((await verify(flowId)).status).toBe(400);
    expect(mocks.verifyOneZeroOtp).not.toHaveBeenCalled();
    expect(mocks.writeTokenItem).not.toHaveBeenCalled();
  });

  it('saves nothing when the source changes while the code is being verified', async () => {
    const flowId = await startFlow();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const exchanging = new Promise<void>((resolve) => {
      mocks.getOneZeroIdToken.mockImplementation(async () => {
        resolve();
        await held;
        return { idToken: 'ID-TOKEN' };
      });
    });
    const answer = verify(flowId);
    await exchanging;
    await repoint();
    release();

    const res = await answer;
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toMatch(/reload credentials/);
    expect(mocks.writeTokenItem).not.toHaveBeenCalled();
  });

  it('says that the file changed when its logins no longer make a plan', async () => {
    write({ mappings: [ONEZERO], logins: { 'Gone-Login': { vault: 'Finance' } } });

    const res = await request();

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/changed since.*restart/);
  });

  it('waits for a change that is being written, then saves nothing', async () => {
    const flowId = await startFlow();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let change: Promise<unknown> = Promise.resolve();
    mocks.getOneZeroIdToken.mockImplementation(async () => {
      // The change has passed its token check and is about to replace the file.
      await new Promise<void>((writing) => {
        mocks.beforeWrite = () => {
          writing();
          return held;
        };
        change = repoint();
      });
      return { idToken: 'ID-TOKEN' };
    });

    const answer = verify(flowId);
    // Long enough for a save that does not wait to read the old file and finish.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(mocks.writeTokenItem).not.toHaveBeenCalled();
    release();
    await change;

    expect((await answer).status).toBe(503);
    expect(mocks.writeTokenItem).not.toHaveBeenCalled();
  });

  it('saves nothing when the new source is also loaded while the code is being verified', async () => {
    const flowId = await startFlow();
    mocks.getOneZeroIdToken.mockImplementation(async () => {
      await repoint();
      await loadCredentials();
      return { idToken: 'ID-TOKEN' };
    });

    expect((await verify(flowId)).status).toBe(503);
    expect(mocks.writeTokenItem).not.toHaveBeenCalled();
  });

  it('refuses a code asked for before the new source was loaded', async () => {
    const flowId = await startFlow();
    await repoint();
    await loadCredentials();

    const res = await verify(flowId);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ errorKind: 'flowExpired' });
    expect(mocks.verifyOneZeroOtp).not.toHaveBeenCalled();
  });

  it('saves nothing once the file cannot be read as a configuration', async () => {
    const flowId = await startFlow();
    mocks.getOneZeroIdToken.mockImplementation(() => {
      writeFileSync(accountsFile, '{');
      return Promise.resolve({ idToken: 'ID-TOKEN' });
    });

    expect((await verify(flowId)).status).toBe(503);
    expect(mocks.writeTokenItem).not.toHaveBeenCalled();
  });
});

describe('a OneZero source that cannot be loaded', () => {
  const pointAt = (item: string) =>
    mutate({ action: 'setLogin', itemName: 'OneZero', login: { item } });

  it('can be corrected while the app runs, because it knows no token is saved', async () => {
    await pointAt('Typo-Item');
    expect(await loadCredentials()).toMatchObject({ status: 'error' });

    await expect(pointAt('Another-Item')).resolves.toEqual({ ok: true, reloadNeeded: true });
    expect(await loadCredentials()).toEqual({ status: 'ready' });
  });

  it('still keeps a token saved in this run from a new source after a failed load', async () => {
    await verify(await startFlow());
    write({ mappings: [ONEZERO], logins: { OneZero: { item: 'Typo-Item' } } });
    await loadCredentials();

    await expect(pointAt('Another-Item')).rejects.toThrow(/new "itemName"/);
  });

  it('is corrected by hand after a restart, and the refusal says so', async () => {
    await pointAt('Typo-Item');
    __resetCredentialStateForTests();
    await loadCredentials();

    await expect(pointAt('Another-Item')).rejects.toThrow(/cannot load.*by hand/);
  });
});

describe('the first OneZero account', () => {
  const add = () => mutate({ action: 'add', mapping: ONEZERO });

  beforeEach(async () => {
    write({ mappings: [MAX] });
    __resetCredentialStateForTests();
    await loadCredentials();
  });

  it('is added after the reload its refusal asks for, which reads the saved tokens', async () => {
    const before = text();
    await expect(add()).rejects.toThrow(/Reload the credentials and retry/);
    expect(text()).toBe(before);

    expect(await loadCredentials()).toEqual({ status: 'ready' });

    await expect(add()).resolves.toEqual({ ok: true, reloadNeeded: true });
  });

  it('costs one failed reload, not a restart, when the saved tokens cannot be read', async () => {
    mocks.tokenItem = 'not JSON';
    await expect(add()).rejects.toThrow(/Reload the credentials and retry/);
    expect(await loadCredentials()).toMatchObject({ status: 'error' });

    expect(await loadCredentials()).toEqual({ status: 'ready' });
  });

  it("is still refused when an earlier login's token is saved under its name", async () => {
    saveTokens({ OneZero: { otpLongTermToken: 'EARLIER' } });
    await expect(add()).rejects.toThrow(/Reload the credentials and retry/);
    await loadCredentials();
    const before = text();

    await expect(add()).rejects.toThrow(/new "itemName"/);
    expect(text()).toBe(before);
    await expect(
      mutate({ action: 'add', mapping: { ...ONEZERO, itemName: 'OneZero-Sam' } })
    ).resolves.toEqual({ ok: true, reloadNeeded: true });
  });
});
