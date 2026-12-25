import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeAll,
  afterAll,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { ONE_ZERO_CLIENT_PEM_ENV } from '@sync/onezero-client-pem';
import { makeThrowawayClientPem } from '../../../mcp-servers/israeli-banks/src/test-support/throwaway-client-pem';
import { PROJECT_ROOT_ENV } from './project-root';
import {
  __resetOneZeroPemModeWarningsForTests,
  prepareOneZeroClientCert,
} from './onezero-client-cert';
import { configureLogFile, flushLogFile } from '@sync/log-file';
import { readableLog } from '@sync/test-support';
import { LOG_FILE_NAME } from '@sync/log-path';
import { otpFailureResponse } from './onezero-otp-failure';

// DECISIONS #119: this server runs from web/, so the certificate file is found from
// the project root, not the working directory.
const saved = {
  pem: process.env[ONE_ZERO_CLIENT_PEM_ENV],
  root: process.env[PROJECT_ROOT_ENV],
};
let root = '';

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ibs-web-pem-'));
  mkdirSync(path.join(root, 'config'));
  writeFileSync(path.join(root, 'package.json'), '{}');
  writeFileSync(path.join(root, 'config', 'accounts.example.json'), '{}');
});
afterEach(() => {
  for (const [name, value] of [
    [ONE_ZERO_CLIENT_PEM_ENV, saved.pem],
    [PROJECT_ROOT_ENV, saved.root],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(path.join(root, 'config', 'onezero-client.pem'), { force: true });
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('prepareOneZeroClientCert', () => {
  it('pins <project root>/config/onezero-client.pem and loads the pair from it', () => {
    const pair = makeThrowawayClientPem();
    writeFileSync(path.join(root, 'config', 'onezero-client.pem'), pair.cert + pair.keyPkcs1);
    process.env[PROJECT_ROOT_ENV] = root;
    delete process.env[ONE_ZERO_CLIENT_PEM_ENV];

    expect(() => prepareOneZeroClientCert()).not.toThrow();
    expect(process.env[ONE_ZERO_CLIENT_PEM_ENV]).toBe(
      path.join(root, 'config', 'onezero-client.pem')
    );
  });

  it('throws the readable error naming that path when the file is not there', () => {
    process.env[PROJECT_ROOT_ENV] = root;
    delete process.env[ONE_ZERO_CLIENT_PEM_ENV];

    expect(() => prepareOneZeroClientCert()).toThrow(
      expect.objectContaining({
        name: 'OneZeroClientCertError',
        problem: 'the file is missing',
        pemPath: path.join(root, 'config', 'onezero-client.pem'),
      })
    );
  });

  it("keeps the user's own path", () => {
    process.env[PROJECT_ROOT_ENV] = root;
    const own = path.join(root, 'elsewhere.pem');
    process.env[ONE_ZERO_CLIENT_PEM_ENV] = own;

    expect(() => prepareOneZeroClientCert()).toThrow(expect.objectContaining({ pemPath: own }));
    expect(process.env[ONE_ZERO_CLIENT_PEM_ENV]).toBe(own);
  });
});

// DECISIONS #130: the file holds a private key. A mode open to the group or others is
// logged ONCE per process for each path and mode, through the app's log writer, and never
// refused; the setup message the refresh dialog shows carries the same sentence.
describe.skipIf(process.platform === 'win32')(
  'prepareOneZeroClientCert — a file open to others',
  () => {
    const pair = makeThrowawayClientPem();
    let logDir = '';
    const pemPath = (): string => path.join(root, 'config', 'onezero-client.pem');
    const sentence = (mode: string): string =>
      `The OneZero client certificate file ${pemPath()} is open to other users of this computer ` +
      `(mode ${mode}), and it holds a private key. Run: chmod 600 "${pemPath()}"`;

    function placePem(mode: number, text = pair.cert + pair.keyPkcs1): void {
      writeFileSync(pemPath(), text);
      chmodSync(pemPath(), mode);
    }

    beforeAll(() => {
      logDir = mkdtempSync(path.join(tmpdir(), 'ibs-pem-log-'));
    });
    afterAll(() => {
      rmSync(logDir, { recursive: true, force: true });
    });
    afterEach(async () => {
      await flushLogFile();
      configureLogFile(null);
      __resetOneZeroPemModeWarningsForTests();
      vi.restoreAllMocks();
    });

    function setUp(): MockInstance<typeof console.warn> {
      process.env[PROJECT_ROOT_ENV] = root;
      delete process.env[ONE_ZERO_CLIENT_PEM_ENV];
      rmSync(path.join(logDir, LOG_FILE_NAME), { force: true });
      // The tests above load a file at the default 0644: start from a fresh process's state.
      __resetOneZeroPemModeWarningsForTests();
      configureLogFile({ dir: logDir });
      return vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    }

    it('a 0644 file warns once, in the log file too, and loads all the same', async () => {
      const warn = setUp();
      placePem(0o644);

      expect(() => prepareOneZeroClientCert()).not.toThrow();
      expect(() => prepareOneZeroClientCert()).not.toThrow(); // a second sync: no second line
      expect(() => prepareOneZeroClientCert()).not.toThrow();

      expect(warn.mock.calls).toEqual([[`[onezero] ${sentence('0644')}`]]);
      await flushLogFile();
      const lines = readableLog(readFileSync(path.join(logDir, LOG_FILE_NAME), 'utf8'))
        .trim()
        .split('\n');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(
        / server warn config\.file_open \[CONFIG_FILE_OPEN\]: \[onezero\] The OneZero client certificate file /
      );
      // Never anything from the file.
      for (const line of (pair.cert + pair.keyPkcs1).split('\n').filter((l) => l.length > 8)) {
        expect(lines[0]).not.toContain(line);
        expect(String(warn.mock.calls[0]?.[0])).not.toContain(line);
      }
    });

    it('a 0600 file does not warn', () => {
      const warn = setUp();
      placePem(0o600);

      expect(() => prepareOneZeroClientCert()).not.toThrow();
      expect(warn).not.toHaveBeenCalled();
    });

    it('a mode changed to another open one warns again, once', () => {
      const warn = setUp();
      placePem(0o644);
      prepareOneZeroClientCert();
      chmodSync(pemPath(), 0o640);
      prepareOneZeroClientCert();
      prepareOneZeroClientCert();

      expect(warn.mock.calls).toEqual([
        [`[onezero] ${sentence('0644')}`],
        [`[onezero] ${sentence('0640')}`],
      ]);
    });

    it("the refresh dialog's setup message for a file it cannot use carries the sentence", async () => {
      setUp();
      placePem(0o644, pair.cert); // no key block: unusable, and open to others

      let caught: unknown;
      try {
        prepareOneZeroClientCert();
      } catch (error) {
        caught = error;
      }
      const body = (await otpFailureResponse(caught, 'request', 'fallback').json()) as {
        error: string;
      };
      expect(body.error).toMatch(/^OneZero is not set up on this computer: /);
      expect(body.error.endsWith(` Nothing was sent to OneZero. ${sentence('0644')}`)).toBe(true);
    });

    it('a private file that cannot be used: the setup message has no such sentence', async () => {
      setUp();
      placePem(0o600, pair.cert);

      let caught: unknown;
      try {
        prepareOneZeroClientCert();
      } catch (error) {
        caught = error;
      }
      const body = (await otpFailureResponse(caught, 'verify', 'fallback').json()) as {
        error: string;
      };
      expect(body.error.endsWith('Nothing was sent to OneZero.')).toBe(true);
    });
  }
);
