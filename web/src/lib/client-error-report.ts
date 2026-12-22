/**
 * What a page may tell the server about an error nothing caught (DECISIONS #170), and the one
 * check of it, used on both sides: `browser-errors.ts` builds a report and
 * `POST /api/client-errors` reads one.
 *
 * NEVER THE MESSAGE. An error's message can quote a payee, an amount or a memo, so a report is
 * built only from what cannot hold one: the error's class name, places in the app's own code, and
 * the page's pattern without the id in its address. The server rebuilds the report from the same
 * patterns, so nothing else reaches the log whatever a caller sends. Pure.
 */

export type ClientErrorKind = 'uncaught' | 'rejection' | 'render';

export interface ClientErrorReport {
  /** `uncaught` error, unhandled promise `rejection`, or a page that could not `render`. */
  kind: ClientErrorKind;
  /** The error's class: `TypeError`. `NonError` for a thrown value that is no error. */
  name: string;
  page: string;
  /** `file:line:column` in the app's own code, the innermost first. */
  frames: string[];
}

/** A report's largest request body. */
export const MAX_REPORT_BYTES = 8 * 1024;

const MAX_FRAMES = 10;

const KINDS: readonly unknown[] = ['uncaught', 'rejection', 'render'] satisfies ClientErrorKind[];
const NAME = /^[A-Z][A-Za-z]{0,40}(?:Error|Exception)$|^Error$/;

/** A place in a built chunk, or, under `next dev`, in a source file. No spaces, so no prose. */
const PLACE = String.raw`(?:/_next/static/[\w./%~@()[\]-]{1,200}\.js|webpack-internal:///\([\w-]{1,40}\)/\./[\w./@()[\]-]{1,200}):\d{1,7}:\d{1,7}`;
const FRAME = new RegExp(`^${PLACE}$`);

/** Every page of the app; a dynamic segment stands for any id. */
export const PAGES = [
  '/',
  '/sync',
  '/review',
  '/sessions',
  '/session/[id]',
  '/reconcile/[accountId]',
] as const;

/** The page an address belongs to, without the id in it; `other` for an address with no page. */
export function pageOf(pathname: string): string {
  const parts = pathname.split('/');
  return (
    PAGES.find((page) => {
      const pattern = page.split('/');
      return (
        pattern.length === parts.length &&
        pattern.every((part, i) => part.startsWith('[') || part === parts[i])
      );
    }) ?? 'other'
  );
}

/**
 * The report of `thrown`, or null for one that is not this app's: a request the page itself gave
 * up on, or an error whose places are all in someone else's code (a browser extension).
 */
export function reportOf(
  kind: ClientErrorKind,
  thrown: unknown,
  pathname: string
): ClientErrorReport | null {
  const isError = thrown instanceof Error;
  if (isError && thrown.name === 'AbortError') return null;
  const stack = isError ? (thrown.stack ?? '') : '';
  const frames = (stack.match(new RegExp(PLACE, 'g')) ?? []).slice(0, MAX_FRAMES);
  if (frames.length === 0 && /\w:\/\//.test(stack)) return null;
  const name = isError ? (NAME.test(thrown.name) ? thrown.name : 'Error') : 'NonError';
  return { kind, name, page: pageOf(pathname), frames };
}

/** A request body read back as a report, or null when any part of it is not one. */
export function parseClientErrorReport(body: Record<string, unknown>): ClientErrorReport | null {
  const { kind, name, page, frames } = body;
  if (!KINDS.includes(kind)) return null;
  if (typeof name !== 'string' || !NAME.test(name)) return null;
  if (page !== 'other' && !PAGES.some((known) => known === page)) return null;
  if (!Array.isArray(frames) || frames.length > MAX_FRAMES) return null;
  if (!frames.every((frame) => typeof frame === 'string' && FRAME.test(frame))) return null;
  return {
    kind: kind as ClientErrorKind,
    name,
    page: page as string,
    frames: frames as string[],
  };
}
