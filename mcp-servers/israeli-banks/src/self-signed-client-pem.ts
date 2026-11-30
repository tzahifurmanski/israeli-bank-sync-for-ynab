/**
 * A fresh, self-signed mTLS client certificate and key, made at run time (DECISIONS #119, #129).
 *
 * The OneZero app's own certificate and key never enter this repository: the patched library
 * reads them from a local PEM file the user supplies. Two places need a file the loader accepts
 * without the real one: tests (through `test-support/throwaway-client-pem.ts`), and demo mode,
 * whose OneZero account signs in to the demo bank and never to OneZero, but must still pass the
 * server's certificate check before a sync (`startSyncJob`). Both get a fresh RSA key from
 * `generateKeyPairSync` and a self-signed X.509 v3 certificate for it, encoded by hand as DER and
 * signed with `crypto.sign` (Node has no API that issues a certificate). Nothing is written to
 * disk here; the caller writes the text where it needs it.
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

/** One DER TLV: a tag byte, a definite length, the content. */
function tlv(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  const length: number[] = [];
  for (let n = body.length; n > 0; n = Math.floor(n / 256)) length.unshift(n % 256);
  const lengthBytes = body.length < 0x80 ? [body.length] : [0x80 | length.length, ...length];
  return Buffer.concat([Buffer.from([tag, ...lengthBytes]), body]);
}

const sequence = (...content: Buffer[]): Buffer => tlv(0x30, ...content);
const objectId = (...bytes: number[]): Buffer => tlv(0x06, Buffer.from(bytes));
/** A positive INTEGER whose first byte is below 0x80, so it needs no padding byte. */
const smallInteger = (...bytes: number[]): Buffer => tlv(0x02, Buffer.from(bytes));

// 1.2.840.113549.1.1.11 sha256WithRSAEncryption, with its NULL parameters.
const SHA256_WITH_RSA = sequence(
  objectId(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b),
  Buffer.from([0x05, 0x00])
);
// 2.5.4.3 commonName.
const COMMON_NAME = objectId(0x55, 0x04, 0x03);

/** A Name with one commonName, as a UTF8String. */
const nameOf = (cn: string): Buffer =>
  sequence(tlv(0x31, sequence(COMMON_NAME, tlv(0x0c, Buffer.from(cn, 'utf8')))));

/** UTCTime `YYMMDDHHMMSSZ` (valid for 1950–2049). */
function utcTime(at: Date): Buffer {
  const two = (n: number): string => String(n).padStart(2, '0');
  const text =
    two(at.getUTCFullYear() % 100) +
    two(at.getUTCMonth() + 1) +
    two(at.getUTCDate()) +
    two(at.getUTCHours()) +
    two(at.getUTCMinutes()) +
    two(at.getUTCSeconds()) +
    'Z';
  return tlv(0x17, Buffer.from(text, 'latin1'));
}

/** DER bytes as a PEM block with the given label, 64 base64 characters a line. */
function pemBlock(label: string, der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
  return [`-----BEGIN ${label}-----`, ...lines, `-----END ${label}-----`, ''].join('\n');
}

/** A self-signed certificate for `privateKey`'s public half, valid from yesterday for 30 days. */
function selfSignedCertificate(publicKey: KeyObject, privateKey: KeyObject, cn: string): string {
  const now = Date.now();
  const tbs = sequence(
    tlv(0xa0, smallInteger(0x02)), // [0] EXPLICIT version: v3
    smallInteger(0x12, 0x34, 0x56, 0x78), // serial number
    SHA256_WITH_RSA,
    nameOf(cn), // issuer
    sequence(utcTime(new Date(now - 86_400_000)), utcTime(new Date(now + 30 * 86_400_000))),
    nameOf(cn), // subject
    publicKey.export({ type: 'spki', format: 'der' })
  );
  const signature = sign('sha256', tbs, privateKey);
  return pemBlock(
    'CERTIFICATE',
    sequence(tbs, SHA256_WITH_RSA, tlv(0x03, Buffer.from([0x00]), signature))
  );
}

export interface SelfSignedClientPem {
  /** The certificate, one PEM block. */
  cert: string;
  /** Its private key as PKCS#1, the `RSA PRIVATE KEY` block the OneZero app ships. */
  keyPkcs1: string;
  /** The same key as PKCS#8, a `PRIVATE KEY` block. */
  keyPkcs8: string;
}

/** A fresh RSA-2048 key and a self-signed certificate for it. Never written anywhere by itself. */
export function makeSelfSignedClientPem(cn: string): SelfSignedClientPem {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    cert: selfSignedCertificate(publicKey, privateKey, cn),
    keyPkcs1: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    keyPkcs8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}
