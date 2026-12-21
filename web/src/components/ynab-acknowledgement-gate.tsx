'use client';

/* ============================================================
   YNAB's third-party notice, acknowledged once (DECISIONS #158).

   YNAB's Terms of Service ask every program that uses its API to show a fixed notice at least
   once and to have the user acknowledge it before the program works. This gate sits inside
   `CredentialsGate` in the root layout: once 1Password is unlocked, it asks
   `GET /api/acknowledgement` and, until the notice is acknowledged, shows it over the page
   with one "I understand" button instead of the app. The button POSTs the hash the GET gave,
   so a tab can only acknowledge the text the server holds now.

   The server holds the rule on its own too (`getYnabToken`, `startSyncJob`): this screen is
   how a person meets it, not the only thing that keeps YNAB unreached.

   Demo mode renders its children at once and fetches nothing: the demo never talks to YNAB's
   API, and the server says "acknowledged" there anyway.

   Each request is bounded (`ACKNOWLEDGEMENT_REQUEST_TIMEOUT_MS`): one that never answers ends
   on the fixed failure text and its "Try again", never on a blank page or a button left
   disabled.
   ============================================================ */

import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useDemoMode } from '@/lib/demo-context';
import { isPlainObject } from '@/lib/sanitize-row-update';
import {
  YNAB_ACKNOWLEDGEMENT_CONTEXT,
  YNAB_TERMS_URL,
  YNAB_THIRD_PARTY_ACKNOWLEDGEMENT,
} from '@sync/product';

/** Matches `credentials-gate.tsx`'s focus ring for its hand-rolled buttons. */
const RING_CLASSES =
  'outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]';

type GateState =
  | { kind: 'checking' }
  | { kind: 'acknowledged' }
  | { kind: 'needed'; textSha256: string }
  | { kind: 'failed' };

/** Fixed texts: an error screen never shows a server's message. */
const FAILED_TEXT = 'Could not reach the app to check this. Try again.';

/** How long one request to `/api/acknowledgement` may take before the gate shows the failure. */
export const ACKNOWLEDGEMENT_REQUEST_TIMEOUT_MS = 15_000;

/**
 * One request under the deadline. At the deadline the request's `AbortSignal` fires (a real
 * `fetch` is cut off) and the result rejects, so even a fetch that ignores the signal cannot
 * hang the gate. The timer is always cleared. The same shape as `sync-runner.ts`'s.
 */
async function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('request timed out'));
    }, ACKNOWLEDGEMENT_REQUEST_TIMEOUT_MS);
  });
  try {
    return await Promise.race([run(controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAcknowledgement(): Promise<GateState> {
  // The body is read inside the deadline too: a reply whose body never arrives is no answer.
  const body = await withTimeout(async (signal): Promise<unknown> => {
    const res = await fetch('/api/acknowledgement', { signal });
    return res.ok ? await res.json() : undefined;
  });
  if (!isPlainObject(body)) return { kind: 'failed' };
  if (body.acknowledged === true) return { kind: 'acknowledged' };
  if (body.acknowledged === false && typeof body.textSha256 === 'string') {
    return { kind: 'needed', textSha256: body.textSha256 };
  }
  return { kind: 'failed' };
}

export function YnabAcknowledgementGate({ children }: { children: React.ReactNode }) {
  const demo = useDemoMode();
  const [state, setState] = useState<GateState>({ kind: 'checking' });
  const [sending, setSending] = useState(false);

  const check = useCallback(async () => {
    try {
      setState(await fetchAcknowledgement());
    } catch {
      setState({ kind: 'failed' });
    }
  }, []);

  useEffect(() => {
    if (!demo) void check();
  }, [demo, check]);

  const acknowledge = useCallback(
    async (textSha256: string) => {
      setSending(true);
      try {
        const res = await withTimeout((signal) =>
          fetch('/api/acknowledgement', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ textSha256 }),
            signal,
          })
        );
        if (res.ok) {
          setState({ kind: 'acknowledged' });
        } else {
          // A 409 (the notice changed under this tab) or any other refusal: ask the server
          // again, which shows the notice it holds now, or the failure text.
          await check();
        }
      } catch {
        setState({ kind: 'failed' });
      } finally {
        setSending(false);
      }
    },
    [check]
  );

  if (demo || state.kind === 'acknowledged') return <>{children}</>;
  // A moment at most, and never past ACKNOWLEDGEMENT_REQUEST_TIMEOUT_MS: the credentials gate
  // has just shown its own overlay.
  if (state.kind === 'checking') return null;

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-background/80 backdrop-blur-sm">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="ynab-acknowledgement-title"
        data-testid="ynab-acknowledgement-gate"
        className="mx-4 flex max-w-lg flex-col gap-4 rounded-2xl border border-border bg-surface p-8 shadow-[var(--sh-1)]"
      >
        <h2 id="ynab-acknowledgement-title" className="text-lg font-bold tracking-tight">
          Not officially supported by YNAB
        </h2>
        {state.kind === 'failed' ? (
          <>
            <p role="alert" className="text-sm text-text-secondary">
              {FAILED_TEXT}
            </p>
            <button
              type="button"
              autoFocus
              onClick={() => void check()}
              className={cn(
                'inline-flex h-11 items-center justify-center gap-2 self-start rounded-xl bg-primary px-5 text-sm font-semibold text-primary-foreground shadow-[var(--sh-brand)] transition hover:brightness-105',
                RING_CLASSES
              )}
            >
              <RefreshCw className="size-4" />
              Try again
            </button>
          </>
        ) : (
          <>
            <p className="text-sm text-text-secondary">{YNAB_ACKNOWLEDGEMENT_CONTEXT}</p>
            <blockquote className="border-s-4 border-border ps-4 text-sm leading-relaxed">
              {YNAB_THIRD_PARTY_ACKNOWLEDGEMENT}
            </blockquote>
            <a
              href={YNAB_TERMS_URL}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-1 self-start text-xs text-text-muted underline underline-offset-2 hover:text-text-secondary"
            >
              YNAB&apos;s Terms of Service
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
            <button
              type="button"
              autoFocus
              disabled={sending}
              onClick={() => void acknowledge(state.textSha256)}
              className={cn(
                'inline-flex h-11 items-center justify-center gap-2 self-start rounded-xl bg-primary px-5 text-sm font-semibold text-primary-foreground shadow-[var(--sh-brand)] transition hover:brightness-105 disabled:opacity-60',
                RING_CLASSES
              )}
            >
              I understand
            </button>
          </>
        )}
      </div>
    </div>
  );
}
