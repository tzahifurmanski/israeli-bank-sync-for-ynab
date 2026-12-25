/**
 * The record of a request turned away before its route did anything, by `proxy.ts` or by
 * `requireSameOrigin` (DECISIONS #170).
 *
 * Such a request can come from any page the person has open, as often as that page likes. So the
 * record holds nothing the caller chose, not the address, the path or a header, only which check
 * refused it and a method from a fixed list: a few different records at most, which the log then
 * counts instead of writing (`REPEAT_LIMIT` in `src/sync/log-file.ts`), and no line on the
 * terminal.
 */
import { logEvent } from '@sync/log-file';

/** The checks, in the order they are made: see `./host-guard` and `./origin-guard`. */
export type RejectReason = 'host' | 'another-site' | 'another-origin';

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

export function logRejectedRequest(
  by: 'proxy' | 'route',
  reason: RejectReason,
  method: string
): void {
  logEvent('request.rejected', {
    msg: `[request] turned away before its route did anything (${reason})`,
    code: 'REQUEST_FORBIDDEN',
    attrs: { by, reason, method: METHODS.has(method) ? method : 'other' },
  });
}
