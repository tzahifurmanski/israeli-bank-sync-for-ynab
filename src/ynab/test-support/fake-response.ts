/**
 * REAL `Response` objects, not `{ ok, json }` look-alikes: the client reads `ok`, `status`,
 * `headers.get('Retry-After')`, `json()` and `text()`, and a real Response is the only
 * fixture that cannot drift from that contract. A Response body is consumable ONCE —
 * build a fresh one per fetch call (`mockResolvedValueOnce`, or `mockImplementation`
 * for a mock that serves several calls).
 *
 * TEST-ONLY: excluded from coverage (`src/jest.config.js`'s `collectCoverageFrom` skips
 * `test-support/`), and never imported by production code. Shared by `ynab-client.test.ts` and `ynab-client.op.test.ts`.
 */
export function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

export function textResponse(text: string, init: ResponseInit = {}): Response {
  return new Response(text, init);
}
