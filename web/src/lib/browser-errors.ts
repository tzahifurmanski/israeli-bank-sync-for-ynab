/**
 * Tells the server about an error nothing caught in the page, so it is in the log and not only in
 * a console nobody reads (DECISIONS #170). What is sent is in `./client-error-report.ts`: never
 * the error's message. Browser only.
 */
import { apiFetch, referenceOf } from './api-fetch';
import { reportOf, type ClientErrorKind } from './client-error-report';

/** Different errors one page load reports; a page that fails in a loop says so only this often. */
const MAX_REPORTS = 10;

const sent = new Map<string, Promise<string | null>>();

/** Tests only: forget what this page load has reported. */
export function __resetBrowserErrorsForTests(): void {
  sent.clear();
}

/**
 * Report `thrown` once per page load. Resolves with the reference to look it up by, or null when
 * the log does not have it. Never rejects: a rejection here would be reported in turn.
 */
export function reportBrowserError(kind: ClientErrorKind, thrown: unknown): Promise<string | null> {
  const report = reportOf(kind, thrown, window.location.pathname);
  if (!report) return Promise.resolve(null);
  const body = JSON.stringify(report);
  const known = sent.get(body);
  if (known) return known;
  if (sent.size >= MAX_REPORTS) return Promise.resolve(null);
  const reference = apiFetch('/api/client-errors', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    keepalive: true, // the page may be on its way out
  }).then(
    (response) => (response.ok ? referenceOf(response) : null),
    () => null // silent-ok: the app is not running; the browser's console still has the error
  );
  sent.set(body, reference);
  return reference;
}
