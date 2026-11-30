/**
 * A throwaway mTLS client certificate and key, made at test time (DECISIONS #119).
 *
 * The OneZero app's own certificate and key never enter this repository: the patched library
 * reads them from a local PEM file the user supplies. Tests that need a file the loader accepts
 * (or a pair Node's TLS stack accepts) build one here instead, with the builder demo mode shares
 * (`../self-signed-client-pem.ts`). Nothing is written to disk here; a test writes the text it
 * needs into its own temp directory.
 *
 * Shared by this workspace's `patches.test.ts` and the root suite's OneZero tests (the root
 * imports this file by relative path, as it imports `../types.js`).
 */
import { makeSelfSignedClientPem, type SelfSignedClientPem } from '../self-signed-client-pem.js';

export type ThrowawayClientPem = SelfSignedClientPem;

/** A fresh RSA-2048 key and a self-signed certificate for it. Never written anywhere by itself. */
export function makeThrowawayClientPem(cn = 'throwaway test client'): ThrowawayClientPem {
  return makeSelfSignedClientPem(cn);
}
