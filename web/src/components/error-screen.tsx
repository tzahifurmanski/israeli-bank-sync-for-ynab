/* ============================================================
   The app's own error and not-found screens: what `app/error.tsx`,
   `app/global-error.tsx` and `app/not-found.tsx` render instead of Next's defaults.

   FIXED TEXT ONLY. A thrown error can quote bank text, a payee, an amount or a file
   path, so no screen here ever shows an error's message, stack or any other field of
   it. The one thing taken from the error is Next's `digest`, the reference of a server
   error, and only when it has a digest's shape (`errorReference`). The server writes
   the same reference to the log file through `logServer` (`instrumentation.ts` →
   `logRequestError`); an error thrown in the browser has no digest and is not logged
   by the app (a client component cannot reach `logServer`, and no route takes logs).

   No hooks and no `'use client'` here: the error files that render it are client
   components, and the not-found page renders it as a server component.
   ============================================================ */

import type { ReactNode } from 'react';
import Link from 'next/link';
import { AlertTriangle, Compass, RefreshCw, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { LOG_FILE_RELATIVE_PATH } from '@sync/log-path';

/** A digest Next made: a short run of letters and digits (`stringHash`'s decimal, today). */
const REFERENCE_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Next's reference for a thrown value, or `null`. Anything that is not a short token is not a
 * reference Next made, so it is not shown: a "digest" carrying words could be text from the error.
 */
export function errorReference(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('digest' in error)) return null;
  const { digest } = error;
  return typeof digest === 'string' && REFERENCE_SHAPE.test(digest) ? digest : null;
}

interface StatusScreenProps {
  icon: LucideIcon;
  tone: 'error' | 'neutral';
  title: string;
  children: ReactNode;
  actions: ReactNode;
}

/** The centred card both screens share: the credentials gate's look, on the page itself. */
function StatusScreen({ icon: Icon, tone, title, children, actions }: StatusScreenProps) {
  return (
    <main className="grid min-h-[70vh] place-items-center px-4 py-16">
      <div
        role={tone === 'error' ? 'alert' : undefined}
        className="flex w-full max-w-md flex-col items-center gap-4 rounded-2xl border border-border bg-surface p-8 text-center shadow-[var(--sh-1)]"
      >
        <div
          className={cn(
            'grid size-14 shrink-0 place-items-center rounded-2xl text-white',
            tone === 'error' ? 'bg-destructive' : 'bg-primary'
          )}
        >
          <Icon aria-hidden="true" className="size-7" strokeWidth={2.2} />
        </div>
        <h1 className="text-lg font-bold tracking-tight">{title}</h1>
        <div className="flex flex-col gap-2 text-sm text-text-secondary">{children}</div>
        <div className="mt-2 flex flex-wrap items-center justify-center gap-2">{actions}</div>
      </div>
    </main>
  );
}

/** What Next passes an `error.tsx` or `global-error.tsx` (its `ErrorInfo`, Next 16.3+). */
export interface NextErrorProps {
  /** The thrown value, which need not be an Error. */
  error: unknown;
  /** Clear the error and render the segment again, without asking the server. */
  reset: () => void;
  /** Refresh the route from the server, then render the segment again. */
  retry: () => void;
}

/** The words of the way back, on every screen here. */
export const DASHBOARD_LINK_TEXT = 'Back to dashboard';

/** The usual way back: a client-side navigation to the dashboard. */
const dashboardLink = <Link href="/">{DASHBOARD_LINK_TEXT}</Link>;

interface ErrorScreenProps {
  /** The thrown value. Read for its digest only (`errorReference`), never shown. */
  error: unknown;
  /** Next's `retry`: fetch and render the failed part again. */
  onRetry: () => void;
  /**
   * The way back to the dashboard, an element that takes the button's styles. A client-side
   * `Link` by default; the global error passes a plain anchor (a full page load).
   */
  homeLink?: ReactNode;
  /** The global error says "the app"; a page error says "this page". */
  scope?: 'page' | 'app';
}

/** A render error: fixed words, Try again, the way back, and Next's reference when there is one. */
export function ErrorScreen({
  error,
  onRetry,
  homeLink = dashboardLink,
  scope = 'page',
}: ErrorScreenProps) {
  const reference = errorReference(error);
  return (
    <StatusScreen
      icon={AlertTriangle}
      tone="error"
      title="Something went wrong"
      actions={
        <>
          <Button type="button" onClick={onRetry} className="shadow-[var(--sh-brand)]">
            <RefreshCw />
            Try again
          </Button>
          <Button asChild variant="outline">
            {homeLink}
          </Button>
        </>
      }
    >
      <p>
        {scope === 'app'
          ? 'The app ran into an unexpected problem and could not show this page.'
          : 'This page ran into an unexpected problem and could not be shown.'}{' '}
        Try again, or go back to the dashboard.
      </p>
      {reference && (
        <p className="text-xs text-text-muted">
          Reference <code className="font-mono">{reference}</code>. The app&apos;s log,{' '}
          <code className="font-mono">{LOG_FILE_RELATIVE_PATH}</code> in its folder, has the details
          under it.
        </p>
      )}
    </StatusScreen>
  );
}

/** An address with no page. */
export function NotFoundScreen() {
  return (
    <StatusScreen
      icon={Compass}
      tone="neutral"
      title="Page not found"
      actions={<Button asChild>{dashboardLink}</Button>}
    >
      <p>There is no page at this address.</p>
    </StatusScreen>
  );
}
