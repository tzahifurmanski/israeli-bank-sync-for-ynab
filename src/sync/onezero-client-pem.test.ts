import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OneZeroClientCertError } from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';
import { makeThrowawayClientPem } from '../../mcp-servers/israeli-banks/src/test-support/throwaway-client-pem.js';
import {
  ONE_ZERO_CLIENT_PEM_ENV,
  isOneZeroClientCertError,
  loadOneZeroClientCertForApp,
  oneZeroClientPemModeSentence,
  oneZeroClientPemModeWarning,
  oneZeroClientPemOpenMode,
  pinOneZeroClientPemPath,
  type PemModeDeps,
} from './onezero-client-pem.js';
import { clearRegisteredSecretValues, redact } from './redact.js';

// DECISIONS #119: the app's side of the OneZero certificate file.
const PAIR = makeThrowawayClientPem();
let pemDir = '';
const savedPemEnv = process.env[ONE_ZERO_CLIENT_PEM_ENV];

beforeAll(() => {
  pemDir = mkdtempSync(join(tmpdir(), 'ibs-client-pem-'));
  writeFileSync(join(pemDir, 'onezero-client.pem'), PAIR.keyPkcs8 + PAIR.cert);
});
afterEach(() => {
  clearRegisteredSecretValues();
  if (savedPemEnv === undefined) delete process.env[ONE_ZERO_CLIENT_PEM_ENV];
  else process.env[ONE_ZERO_CLIENT_PEM_ENV] = savedPemEnv;
});
afterAll(() => {
  rmSync(pemDir, { recursive: true, force: true });
});

describe('loadOneZeroClientCertForApp', () => {
  it('loads the pair from the pinned file and registers every line of the key for redaction', () => {
    process.env[ONE_ZERO_CLIENT_PEM_ENV] = join(pemDir, 'onezero-client.pem');
    const lines = PAIR.keyPkcs8.split('\n').filter((l) => l !== '' && !l.startsWith('-----'));
    expect(lines.length).toBeGreaterThan(20);
    expect(redact(lines.join(' '))).toBe(lines.join(' '));

    const pair = loadOneZeroClientCertForApp();

    expect(pair).toEqual({ cert: PAIR.cert, key: PAIR.keyPkcs8 });
    expect(redact(lines.join(' '))).toBe(lines.map(() => '[redacted]').join(' '));
    expect(redact(`key: ${PAIR.keyPkcs8}`)).toBe('key: [redacted]');
  });

  it('a missing file throws the one error the app recognises, and registers nothing', () => {
    const missing = join(pemDir, 'missing.pem');
    process.env[ONE_ZERO_CLIENT_PEM_ENV] = missing;
    let failure: unknown;
    try {
      loadOneZeroClientCertForApp();
    } catch (error) {
      failure = error;
    }
    expect(isOneZeroClientCertError(failure)).toBe(true);
    expect(failure).toMatchObject({ problem: 'the file is missing', pemPath: missing });
    const firstLine = PAIR.keyPkcs8.split('\n')[1] ?? '';
    expect(redact(firstLine)).toBe(firstLine);
  });
});

describe('isOneZeroClientCertError', () => {
  it("is true for the library's error, by its code", () => {
    expect(isOneZeroClientCertError(new OneZeroClientCertError('the file is missing', '/p'))).toBe(
      true
    );
    // A second copy of the library module (a bundler's) carries the same code.
    const copy = Object.assign(new Error('copy'), { code: 'ONEZERO_CLIENT_CERT' });
    expect(isOneZeroClientCertError(copy)).toBe(true);
  });

  it.each<[string, unknown]>([
    ['a plain Error', new Error('OneZero client certificate is not set up: x')],
    ['an fs error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })],
    ['a non-Error with the code', { code: 'ONEZERO_CLIENT_CERT' }],
    ['undefined', undefined],
  ])('is false for %s', (_name, value) => {
    expect(isOneZeroClientCertError(value)).toBe(false);
  });
});

describe('pinOneZeroClientPemPath (re-exported from the israeli-banks workspace)', () => {
  it('names <root>/config/onezero-client.pem in the given environment', () => {
    const env: Record<string, string | undefined> = {};
    expect(pinOneZeroClientPemPath('/repo', env)).toBe(
      join('/repo', 'config', 'onezero-client.pem')
    );
    expect(env[ONE_ZERO_CLIENT_PEM_ENV]).toBe(join('/repo', 'config', 'onezero-client.pem'));
  });
});

// DECISIONS #130: the file holds a private key, so its mode is checked (never its
// content), and an open one is reported, never refused.
const posixOnly = process.platform === 'win32' ? describe.skip : describe;

posixOnly('oneZeroClientPemOpenMode / oneZeroClientPemModeWarning (real files)', () => {
  let dir = '';
  let n = 0;
  /** A copy of the throwaway pair at the given mode; its path. */
  function pemAt(mode: number): string {
    n += 1;
    const file = join(dir, `client-${n}.pem`);
    writeFileSync(file, PAIR.cert + PAIR.keyPkcs1);
    chmodSync(file, mode);
    return file;
  }
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ibs-pem-mode-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('a 0600 file is private: no warning', () => {
    const file = pemAt(0o600);
    expect(oneZeroClientPemOpenMode(file)).toBeUndefined();
    expect(oneZeroClientPemModeWarning(file)).toBeUndefined();
  });

  it.each([0o644, 0o640, 0o604, 0o660, 0o620, 0o602, 0o610, 0o601])(
    'a file with mode %o is open to its group or others',
    (mode) => {
      const file = pemAt(mode);
      expect(oneZeroClientPemOpenMode(file)).toBe(mode);
    }
  );

  it('a 0400 file (owner read-only) is private too', () => {
    expect(oneZeroClientPemOpenMode(pemAt(0o400))).toBeUndefined();
  });

  it('the sentence names the path, the mode and the fix, and nothing from the file', () => {
    const file = pemAt(0o644);
    const sentence = oneZeroClientPemModeWarning(file);
    expect(sentence).toBe(
      `The OneZero client certificate file ${file} is open to other users of this computer ` +
        `(mode 0644), and it holds a private key. Run: chmod 600 "${file}"`
    );
    for (const line of (PAIR.cert + PAIR.keyPkcs1).split('\n').filter((l) => l.length > 8)) {
      expect(sentence).not.toContain(line);
    }
    expect(sentence).not.toMatch(/-----BEGIN|PRIVATE KEY-----/);
  });

  it('a missing path, a directory, and a link to a private file give no warning', () => {
    expect(oneZeroClientPemOpenMode(join(dir, 'missing.pem'))).toBeUndefined();
    const sub = join(dir, 'a-directory.pem');
    mkdirSync(sub, { mode: 0o755 });
    expect(oneZeroClientPemOpenMode(sub)).toBeUndefined();
    const link = join(dir, 'link.pem');
    symlinkSync(pemAt(0o600), link);
    expect(oneZeroClientPemOpenMode(link)).toBeUndefined(); // judged by the file it points to
  });

  it('a link to an open file is open', () => {
    const link = join(dir, 'link-open.pem');
    symlinkSync(pemAt(0o644), link);
    expect(oneZeroClientPemOpenMode(link)).toBe(0o644);
  });
});

describe('oneZeroClientPemOpenMode (injected)', () => {
  const open: PemModeDeps = {
    stat: () => ({ isFile: () => true, mode: 0o100644 }),
    platform: 'linux',
  };

  it('reads only the permission bits of the mode', () => {
    expect(oneZeroClientPemOpenMode('/any/client.pem', open)).toBe(0o644);
  });

  it('skips the check on Windows, which has no Unix modes', () => {
    expect(
      oneZeroClientPemOpenMode('C:\\client.pem', { ...open, platform: 'win32' })
    ).toBeUndefined();
  });

  it('a file whose metadata cannot be read gives no warning (the loader reports it)', () => {
    const denied: PemModeDeps = {
      stat: () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
      platform: 'darwin',
    };
    expect(oneZeroClientPemModeWarning('/any/client.pem', denied)).toBeUndefined();
  });

  it('pads the mode to four octal digits', () => {
    expect(oneZeroClientPemModeSentence('/p.pem', 0o44)).toContain('(mode 0044)');
  });
});
