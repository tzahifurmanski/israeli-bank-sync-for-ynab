/**
 * No key material in the repository (DECISIONS #119).
 *
 *  1. The file that holds OneZero's mTLS client certificate and private key on a user's machine
 *     (the patched library's default, `config/onezero-client.pem`) is ignored by git, so it
 *     cannot be committed by accident.
 *  2. No tracked file under `patches/` carries a PEM private-key block. The scrapers patch once
 *     embedded the OneZero app's key (DECISIONS #46, #87); a patch regenerated from a
 *     `node_modules` that still holds a pasted key must fail here, not reach the public tree.
 *  3. Nor a long encoded constant: upstream PR #1209 stores the same pair deflate-compressed and
 *     base64-encoded, with no PEM header for rule 2 or gitleaks to see.
 *
 * gitleaks (DECISIONS #108) scans the whole tree in CI too; these two are the specific promises,
 * checked on every test run, with negative controls so neither can pass by checking nothing.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { deflateSync } from 'node:zlib';
import path from 'node:path';
import { ONE_ZERO_CLIENT_PEM_DEFAULT_PATH } from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';
import { makeThrowawayClientPem } from '../../mcp-servers/israeli-banks/src/test-support/throwaway-client-pem.js';

const ROOT = process.cwd();

/** True when git would ignore `relative` (exit 0 of `git check-ignore`), false when not (exit 1). */
function gitIgnores(relative: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '--quiet', '--no-index', relative], {
      cwd: ROOT,
      stdio: 'ignore',
    });
    return true;
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return false;
    throw error;
  }
}

/**
 * A PEM private-key header in `text`, raw or inside a JS string (`"-----BEGIN RSA PRIVATE
 * KEY-----\nMII…"`, the shape the patch once had). Matches the header, so a short label in code
 * (`'RSA PRIVATE KEY'`) or a pattern built from pieces is not a hit.
 */
const PRIVATE_KEY_HEADER = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;

/**
 * The lengths of the long encoded constants in `text`: runs of 100 or more base64 characters,
 * counted after a constant split up for the source is put back together (`\n` escapes inside a
 * string, `'…' +` pieces on following lines, a wrapped block of bare lines). The longest run in
 * the scrapers patch today is 35 characters, an identifier. Not counted: a checksum, as hex of
 * up to 128 digits (SHA-512), and an SRI hash (`sha512-…`, 88 characters, under the bar anyway).
 */
function longEncodedConstants(text: string): number[] {
  const joined = text
    .replace(/\\[nr]/g, '')
    .replace(/['"`]\s*\+\s*\n\+?\s*['"`]/g, '')
    .replace(/([A-Za-z0-9+/]{40,})\n\+?\s*(?=[A-Za-z0-9+/]{40,})/g, '$1');
  return [...joined.matchAll(/(sha(?:256|384|512)-)?([A-Za-z0-9+/]{100,}={0,2})/g)]
    .filter(([, sri, run = '']) => sri === undefined && !/^[0-9a-fA-F]{1,128}$/.test(run))
    .map(([, , run = '']) => run.length);
}

/** The tracked files under `patches/`. */
function trackedPatches(): string[] {
  return execFileSync('git', ['ls-files', '-z', 'patches/'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((file) => file !== '');
}

/** The tracked files under `patches/` that carry a private-key block. */
function patchFilesWithKeys(read: (file: string) => string = readTracked): string[] {
  return trackedPatches().filter((file) => PRIVATE_KEY_HEADER.test(read(file)));
}

/** Each long encoded constant in a tracked patch, by its LENGTH only (never its text). */
function patchFilesWithEncodedConstants(read: (file: string) => string = readTracked): string[] {
  return trackedPatches().flatMap((file) =>
    longEncodedConstants(read(file)).map((length) => `${file}: ${length} encoded characters`)
  );
}

function readTracked(file: string): string {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

describe('the OneZero client certificate file stays out of git', () => {
  it('config/onezero-client.pem, the default the library reads, is ignored', () => {
    expect(ONE_ZERO_CLIENT_PEM_DEFAULT_PATH).toBe('config/onezero-client.pem');
    expect(gitIgnores(ONE_ZERO_CLIENT_PEM_DEFAULT_PATH)).toBe(true);
  });

  it('negative control: a tracked config template is not ignored, so the check can fail', () => {
    expect(gitIgnores('config/accounts.example.json')).toBe(false);
  });
});

describe('no tracked patch carries a private key', () => {
  it('patches/ has files to check (the test is not vacuous)', () => {
    const tracked = execFileSync('git', ['ls-files', 'patches/'], { cwd: ROOT, encoding: 'utf8' });
    expect(tracked).toContain('patches/israeli-bank-scrapers+6.13.0.patch');
  });

  it('no file under patches/ holds a PEM private-key block', () => {
    expect(patchFilesWithKeys()).toEqual([]);
  });

  // A freshly made key in each shape the guard must catch, put in place of the real patch text.
  it.each<[string, (key: string) => string]>([
    ['a raw PEM block', (key) => key],
    ['a JS string literal, as the patch once embedded it', (key) => JSON.stringify(key)],
    ['a diff line adding it', (key) => key.replace(/^/gm, '+')],
  ])('negative control: flags %s', (_name, shape) => {
    const pair = makeThrowawayClientPem();
    for (const key of [pair.keyPkcs1, pair.keyPkcs8]) {
      const planted = (file: string): string =>
        file.endsWith('israeli-bank-scrapers+6.13.0.patch') ? shape(key) : '';
      expect(patchFilesWithKeys(planted)).toEqual(['patches/israeli-bank-scrapers+6.13.0.patch']);
    }
  });

  it('does not flag the label alone or a certificate', () => {
    const pair = makeThrowawayClientPem();
    const text = `const KEY_LABELS = new Set(['RSA PRIVATE KEY', 'PRIVATE KEY']);\n${pair.cert}`;
    expect(PRIVATE_KEY_HEADER.test(text)).toBe(false);
  });
});

describe('no tracked patch carries a long encoded constant', () => {
  it('no file under patches/ holds one', () => {
    expect(patchFilesWithEncodedConstants()).toEqual([]);
  });

  /** A throwaway key, deflated and base64-encoded the way upstream PR #1209 stores the pair. */
  const deflatedKey = (): string =>
    deflateSync(Buffer.from(makeThrowawayClientPem().keyPkcs1)).toString('base64');
  const pieces = (text: string, size: number): string[] =>
    text.match(new RegExp(`.{1,${size}}`, 'g')) ?? [];
  /** A PEM key's base64 lines, joined by `\n` escapes inside one string, header dropped. */
  const escapedBody = (): string =>
    makeThrowawayClientPem()
      .keyPkcs8.split('\n')
      .filter((line) => line !== '' && !line.startsWith('-----'))
      .join('\\n');

  it.each<[string, () => string]>([
    ['one string constant', () => `+const C = '${deflatedKey()}';\n`],
    [
      'pieces joined with +',
      () =>
        `+const C =\n${pieces(deflatedKey(), 60)
          .map((p) => `+  '${p}'`)
          .join(' +\n')};\n`,
    ],
    [
      'a template literal wrapped over lines',
      () =>
        `+const C = \`\n${pieces(deflatedKey(), 64)
          .map((p) => `+${p}`)
          .join('\n')}\n+\`;\n`,
    ],
    ['a PEM body inside one string, header removed', () => `+const K = "${escapedBody()}";\n`],
  ])('negative control: flags %s', (_name, shape) => {
    const text = shape();
    const planted = (file: string): string =>
      file.endsWith('israeli-bank-scrapers+6.13.0.patch') ? text : '';
    expect(patchFilesWithEncodedConstants(planted)).toEqual([
      expect.stringMatching(
        /^patches\/israeli-bank-scrapers\+6\.13\.0\.patch: \d+ encoded characters$/
      ),
    ]);
  });

  it('does not flag a checksum or an SRI hash', () => {
    const digest = createHash('sha512').update('throwaway').digest();
    const sri384 = createHash('sha384').update('throwaway').digest('base64');
    const text = [
      `+const SHA512 = '${digest.toString('hex')}';`,
      `+integrity="sha512-${digest.toString('base64')} sha384-${sri384}"`,
    ].join('\n');
    expect(longEncodedConstants(text)).toEqual([]);
  });
});
