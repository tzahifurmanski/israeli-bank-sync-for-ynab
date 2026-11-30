/**
 * A JWT-shaped OneZero token: header, payload and a fake signature, each base64url.
 * Nothing in this project verifies a OneZero signature (only OneZero can), so a fixture
 * needs only the shape. The default payload is the long-lived `idToken` `/getIdToken`
 * returns (issued 2025-11-13, expiring ten years later); pass `{ tokenType: 'otpToken' }`
 * or any other claims to override.
 */
export const oneZeroJwt = (payload: Record<string, unknown> = {}): string => {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  return [
    part({ alg: 'RS256', typ: 'JWT' }),
    part({ tokenType: 'idToken', iat: 1_763_000_000, exp: 2_078_360_000, ...payload }),
    'ZmFrZS1zaWduYXR1cmU',
  ].join('.');
};
