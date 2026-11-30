/**
 * The {@link FetchLike} that {@link requestOneZeroOtp}/{@link verifyOneZeroOtp}
 * use by default: a POST over `node:https` that presents itself as the OneZero
 * Android app (DECISIONS #87).
 *
 * Cloudflare in front of `identity.tfd-bank.com` answers any other client with a
 * `403 text/html` page. Since ~2026-08-16 it wants the app's mTLS client certificate;
 * since ~2026-10-21 it also wants the app's ROTATED certificate (issued 2026-10-05),
 * its User-Agent, and a ClientHello that fingerprints as Android's Conscrypt stack
 * (JA4 pinned in onezero-tls-fingerprint.test.ts). None of that is copied here: the
 * User-Agent and the TLS options are imported from the patched `israeli-bank-scrapers`
 * (the hunk ported from upstream PRs #1172 and #1209), and the certificate and key come
 * from the same loader the worker's login uses, which reads them from the user's local PEM
 * file (`config/onezero-client.pem`; the repository carries no key, DECISIONS #119). A
 * missing or broken file rejects with the loader's own error BEFORE a socket is opened.
 * When that hunk is dropped for a release containing #1209, re-point these imports at
 * upstream's own modules (the build fails loudly until then).
 *
 * Server/CLI-only (`node:https`). Like the `FetchLike` contract it satisfies, it
 * never puts a response body into an error: `json()` rejects with the parse
 * error, which `postJson` replaces with a value-free `invalid-json`, and a
 * transport error is rethrown naming only the host and the error code.
 */
import { request as httpsRequest } from 'node:https';
import { ANDROID_CONSCRYPT_TLS_OPTIONS } from 'israeli-bank-scrapers/lib/helpers/android-tls.js';
import { ONE_ZERO_USER_AGENT } from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';
import { loadOneZeroClientCertForApp } from './onezero-client-pem.js';
import type { FetchLike } from './onezero-otp.js';

/** The slice of `https.request` this adapter uses — injectable for tests. */
export type HttpsRequestLike = typeof httpsRequest;

/**
 * Whole-request deadline (connect + headers + body). The identity calls place a real phone
 * call and the routes await them, so a stalled connection must end, as the YNAB client's
 * 30 s `AbortSignal.timeout` does for its requests.
 */
export const ONEZERO_REQUEST_TIMEOUT_MS = 30_000;

/** A response body larger than this is abandoned (the identity API answers in a few hundred bytes). */
export const ONEZERO_MAX_RESPONSE_BYTES = 1024 * 1024;

export interface OneZeroMtlsFetchOptions {
  /** Whole-request deadline; default {@link ONEZERO_REQUEST_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Largest response body read before the request is abandoned; default {@link ONEZERO_MAX_RESPONSE_BYTES}. */
  maxResponseBytes?: number;
}

export function createOneZeroMtlsFetch(
  requestImpl: HttpsRequestLike = httpsRequest,
  options: OneZeroMtlsFetchOptions = {}
): FetchLike {
  const timeoutMs = options.timeoutMs ?? ONEZERO_REQUEST_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? ONEZERO_MAX_RESPONSE_BYTES;
  return (url, init) =>
    new Promise((resolve, reject) => {
      // The certificate file first. A missing or broken one throws the loader's own readable,
      // value-free error here, which rejects this promise before any socket exists.
      const clientCert = loadOneZeroClientCertForApp();
      const host = new URL(url).host;
      const guard: { settled: boolean; timer?: NodeJS.Timeout } = { settled: false };
      // The first outcome wins; later ones (the 'error' a destroy() provokes, a late 'end')
      // are ignored, and the timer never outlives the request.
      const settle = (outcome: () => void): void => {
        if (guard.settled) return;
        guard.settled = true;
        if (guard.timer) clearTimeout(guard.timer);
        outcome();
      };
      const fail = (error: unknown): void => {
        const code =
          typeof error === 'object' && error !== null && 'code' in error
            ? String(error.code)
            : 'unknown error';
        settle(() => reject(new Error(`POST to ${host} failed: ${code}`)));
      };
      const req = requestImpl(
        url,
        {
          method: init.method,
          headers: {
            'User-Agent': ONE_ZERO_USER_AGENT,
            ...init.headers,
            'Content-Length': Buffer.byteLength(init.body),
          },
          ...ANDROID_CONSCRYPT_TLS_OPTIONS,
          cert: clientCert.cert,
          key: clientCert.key,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let received = 0;
          res.on('data', (chunk: Buffer) => {
            if (guard.settled) return;
            received += chunk.length;
            if (received > maxResponseBytes) {
              settle(() => reject(new Error(`POST to ${host} failed: response too large`)));
              res.destroy();
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', fail);
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            const text = Buffer.concat(chunks).toString('utf8');
            settle(() =>
              resolve({
                ok: status >= 200 && status < 300,
                status,
                json: () => Promise.resolve().then(() => JSON.parse(text) as unknown),
              })
            );
          });
        }
      );
      req.on('error', fail);
      // Reads as a timeout to the shared classifier (`NETWORK_FAILURE` in sync-events.ts), so
      // it lands on `network` — never on `tokenExpired` or `blocked`. Value-free like the rest.
      guard.timer = setTimeout(() => {
        settle(() => reject(new Error(`POST to ${host} timed out after ${timeoutMs}ms`)));
        req.destroy();
      }, timeoutMs);
      req.end(init.body);
    });
}

export const oneZeroMtlsFetch: FetchLike = createOneZeroMtlsFetch();
