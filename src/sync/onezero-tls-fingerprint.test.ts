/**
 * The TLS fingerprint OneZero's Cloudflare edge checks (DECISIONS #87).
 *
 * Since ~2026-10-21 `identity.tfd-bank.com` and `mobile.tfd-bank.com` answer `403 text/html`
 * unless the client presents the app's mTLS certificate AND opens TLS the way the OneZero
 * Android app does (Conscrypt/BoringSSL). The fingerprint is the JA4 hash of the ClientHello
 * (FoxIO's JA4 spec, TLS client). Node's defaults produce `t13d5211…` (52 ciphers, no ALPN);
 * the Android profile in the patched library produces the value below, measured 2026-11-14
 * on Node 26.4.0 / OpenSSL 3.6.2 and matching upstream PR #1209.
 *
 * REAL sockets: a loopback TCP server reads the ClientHello Node actually sends, then hangs
 * up, so nothing leaves this machine. A Node/OpenSSL upgrade that changes the hello, or a
 * patch regeneration that drops the profile, turns this red before OneZero does.
 *
 * Both senders are covered: the in-app token refresh (`createOneZeroMtlsFetch`) and the
 * worker's login and graphql calls (the patched library's `fetchPost` with a client cert).
 *
 * The client certificate is a THROWAWAY self-signed pair (DECISIONS #119: the repository holds
 * no real key). The JA4 is a hash of the ClientHello alone, and a TLS client sends its
 * certificate only later, when the server asks for it, so the value below is the one measured
 * with the OneZero app's own certificate. Node still checks that the key matches the
 * certificate before it says hello, which is why the pair must be a real matching one.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchPost } from 'israeli-bank-scrapers/lib/helpers/fetch.js';
import {
  ONE_ZERO_CLIENT_PEM_ENV,
  loadOneZeroClientCert,
} from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';
import { makeThrowawayClientPem } from '../../mcp-servers/israeli-banks/src/test-support/throwaway-client-pem.js';
import { createOneZeroMtlsFetch } from './onezero-mtls-fetch.js';

let pemDir = '';
const savedPemEnv = process.env[ONE_ZERO_CLIENT_PEM_ENV];
beforeAll(() => {
  const pair = makeThrowawayClientPem();
  pemDir = mkdtempSync(join(tmpdir(), 'ibs-ja4-'));
  const pemPath = join(pemDir, 'onezero-client.pem');
  writeFileSync(pemPath, pair.cert + pair.keyPkcs1);
  process.env[ONE_ZERO_CLIENT_PEM_ENV] = pemPath;
});
afterAll(() => {
  if (savedPemEnv === undefined) delete process.env[ONE_ZERO_CLIENT_PEM_ENV];
  else process.env[ONE_ZERO_CLIENT_PEM_ENV] = savedPemEnv;
  rmSync(pemDir, { recursive: true, force: true });
});

const ANDROID_CONSCRYPT_JA4 = 't13d1513h1_8daaf6152771_eca864cca44a';

const isGrease = (value: number): boolean =>
  (value & 0x0f0f) === 0x0a0a && value >> 8 === (value & 0xff);
const hex4 = (value: number): string => value.toString(16).padStart(4, '0');
const sha12 = (text: string): string =>
  createHash('sha256').update(text).digest('hex').slice(0, 12);
const TLS_VERSION: Record<number, string> = { 0x0304: '13', 0x0303: '12', 0x0302: '11' };

/** A captured ClientHello: its JA4 plus the parts a reader needs when the JA4 changes. */
interface ClientHelloReport {
  ja4: string;
  cipherCount: number;
  extensions: string;
  alpn: string;
}

/** JA4 (TLS client, over TCP) of a ClientHello handshake message. */
function ja4(hello: Buffer): ClientHelloReport {
  let at = 4; // handshake type (1 byte) + length (3 bytes)
  const legacyVersion = hello.readUInt16BE(at);
  at += 2 + 32; // version + random
  at += 1 + hello.readUInt8(at); // session id
  const cipherBytes = hello.readUInt16BE(at);
  at += 2;
  const ciphers: number[] = [];
  for (let i = 0; i < cipherBytes; i += 2) ciphers.push(hello.readUInt16BE(at + i));
  at += cipherBytes;
  at += 1 + hello.readUInt8(at); // compression methods
  const extensionsEnd = at + 2 + hello.readUInt16BE(at);
  at += 2;

  const extensions: number[] = [];
  const signatureAlgorithms: number[] = [];
  const supportedVersions: number[] = [];
  let alpn = '';
  let sni = false;
  while (at < extensionsEnd) {
    const type = hello.readUInt16BE(at);
    const body = hello.subarray(at + 4, at + 4 + hello.readUInt16BE(at + 2));
    extensions.push(type);
    if (type === 0x0000) sni = true;
    if (type === 0x000d) {
      for (let i = 2; i < 2 + body.readUInt16BE(0); i += 2) {
        signatureAlgorithms.push(body.readUInt16BE(i));
      }
    }
    if (type === 0x0010) alpn = body.subarray(3, 3 + body.readUInt8(2)).toString('latin1');
    if (type === 0x002b) {
      for (let i = 1; i < 1 + body.readUInt8(0); i += 2)
        supportedVersions.push(body.readUInt16BE(i));
    }
    at += 4 + body.length;
  }

  const realCiphers = ciphers.filter((c) => !isGrease(c));
  const realExtensions = extensions.filter((e) => !isGrease(e));
  const versions = supportedVersions.filter((v) => !isGrease(v));
  const version = TLS_VERSION[Math.max(...(versions.length > 0 ? versions : [legacyVersion]))];
  const count = (n: number): string => String(Math.min(n, 99)).padStart(2, '0');
  const alpnPart = alpn === '' ? '00' : `${alpn[0]}${alpn[alpn.length - 1]}`;
  const a = `t${version}${sni ? 'd' : 'i'}${count(realCiphers.length)}${count(realExtensions.length)}${alpnPart}`;
  const b = sha12(realCiphers.map(hex4).sort().join(','));
  const sortedExtensions = realExtensions
    .filter((e) => e !== 0x0000 && e !== 0x0010)
    .map(hex4)
    .sort()
    .join(',');
  const c = sha12(
    signatureAlgorithms.length > 0
      ? `${sortedExtensions}_${signatureAlgorithms.map(hex4).join(',')}`
      : sortedExtensions
  );
  return {
    ja4: `${a}_${b}_${c}`,
    cipherCount: realCiphers.length,
    extensions: realExtensions.map(hex4).join(','),
    alpn: alpn === '' ? '(none)' : alpn,
  };
}

/**
 * Fails with a message that says what changed and what to do, not just two hashes: a Node or
 * OpenSSL upgrade can move the hello even though our options did not change.
 */
async function expectAndroidHello(capture: Promise<ClientHelloReport>): Promise<void> {
  const hello = await capture;
  if (hello.ja4 !== ANDROID_CONSCRYPT_JA4) {
    throw new Error(
      [
        "The ClientHello no longer fingerprints as OneZero's Android app, so OneZero's",
        'Cloudflare edge will answer 403 (DECISIONS #87).',
        `  expected JA4 ${ANDROID_CONSCRYPT_JA4}`,
        `  received JA4 ${hello.ja4}`,
        `  ${hello.cipherCount} ciphers, ALPN ${hello.alpn}, extensions [${hello.extensions}]`,
        `  on Node ${process.versions.node} / OpenSSL ${process.versions.openssl}`,
        'If Node or OpenSSL changed, adjust ANDROID_CONSCRYPT_TLS_OPTIONS in the scrapers patch',
        '(lib/helpers/android-tls.js) until this matches again; the expected value itself only',
        "changes if OneZero's app does (check upstream eshaham/israeli-bank-scrapers).",
      ].join('\n')
    );
  }
  expect(hello.ja4).toBe(ANDROID_CONSCRYPT_JA4);
}

/**
 * Start a loopback server, let `send` open TLS to it, and resolve with the JA4 of the first
 * ClientHello it receives. The handshake is cut short on purpose, so `send`'s own rejection
 * (a reset socket) is expected and ignored.
 */
function captureJa4(send: (url: string) => Promise<unknown>): Promise<ClientHelloReport> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      let received = Buffer.alloc(0);
      socket.on('error', () => undefined);
      socket.on('data', (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
        if (received.length < 5) return;
        const recordLength = received.readUInt16BE(3);
        if (received.length < 5 + recordLength) return;
        socket.destroy();
        server.close();
        try {
          resolve(ja4(received.subarray(5, 5 + recordLength)));
        } catch (error) {
          reject(error instanceof Error ? error : new Error('unparseable ClientHello'));
        }
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      // `localhost`, not an IP, so the hello carries SNI as it does for the real host.
      // The reset after the hello lands once the promise has resolved, so this reject is a
      // no-op then; a failure BEFORE any hello (a rejected option) surfaces at once.
      send(`https://localhost:${port}/v1/devices/token`).catch((error: unknown) => {
        server.close();
        reject(error instanceof Error ? error : new Error('send failed'));
      });
    });
  });
}

describe('OneZero TLS fingerprint (real ClientHello, loopback only)', () => {
  it('the in-app token refresh opens TLS like the OneZero Android app', async () => {
    const send = createOneZeroMtlsFetch();
    await expectAndroidHello(
      captureJa4((url) =>
        send(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      )
    );
  });

  it("the worker's patched fetchPost opens TLS like the OneZero Android app", async () => {
    await expectAndroidHello(captureJa4((url) => fetchPost(url, {}, {}, loadOneZeroClientCert())));
  });
});
