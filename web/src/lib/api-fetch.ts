/**
 * The one way a page calls the app's own API (DECISIONS #170; `client-fetch-coverage.test.ts`
 * refuses a bare `fetch`). Each call starts a trace and sends it as `traceparent`, so every
 * record the server writes for it carries that id, and a failure can show the person a short
 * reference to it: `npm run logs -- trace <reference>` lists those records.
 *
 * Browser only, and it imports nothing: `src/sync/trace-context.ts` is the server's half.
 */

/** How much of a trace id a person is shown. `npm run logs` takes an id cut to this length. */
const REFERENCE_LENGTH = 8;

const references = new WeakMap<Response, string>();

/** `bytes` random bytes in hex, never all zero (not a valid W3C id). */
function randomHex(bytes: number): string {
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  if (values.every((value) => value === 0)) values[0] = 1;
  return Array.from(values, (value) => value.toString(16).padStart(2, '0')).join('');
}

type ApiInit = Omit<RequestInit, 'headers'> & { headers?: Record<string, string> };

/** `fetch` for a path of this app, with a trace of its own. It rejects exactly when `fetch` does. */
export async function apiFetch(path: string, init: ApiInit = {}): Promise<Response> {
  const traceId = randomHex(16);
  const response = await fetch(path, {
    ...init,
    headers: { ...init.headers, traceparent: `00-${traceId}-${randomHex(8)}-01` },
  });
  references.set(response, traceId.slice(0, REFERENCE_LENGTH));
  return response;
}

/** The reference of an answer `apiFetch` returned, or null for any other. */
export const referenceOf = (response: Response): string | null => references.get(response) ?? null;

/** `text` with the reference of `response` after it, when it has one. */
export function withReference(text: string, response: Response): string {
  const reference = referenceOf(response);
  if (reference === null) return text;
  return /[.!?]$/.test(text)
    ? `${text} Reference ${reference}.`
    : `${text}, reference ${reference}`;
}

/**
 * What to tell the person about an answer that was not a success: the server's own words, or
 * `fallback` with the status. A refusal the server worded (a 4xx) explains itself; anything else
 * carries the reference to look up.
 */
export function failureText(response: Response, serverText: unknown, fallback: string): string {
  const worded = typeof serverText === 'string' && serverText !== '';
  if (worded && response.status < 500) return serverText;
  return withReference(worded ? serverText : `${fallback}: ${response.status}`, response);
}
