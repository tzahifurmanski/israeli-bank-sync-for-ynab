'use client';

/* ============================================================
   Blocking gate for the ONE 1Password credential load the server does at
   startup (`instrumentation.ts` -> `loadCredentials()`, see `lib/credentials.ts`).
   This component talks to the credential state ONLY through the
   `/api/credentials/*` routes — the only thing it imports directly from
   `lib/credentials.ts` is its projection TYPE (`import type`, erased at
   compile time, so it never pulls the server-only module's runtime code
   into the client bundle).

   While the load is unloaded/loading/error: a lightweight overlay, polled
   every ~1.5s. On error: a blocking overlay with a friendly headline per
   errorKind + the redacted error message + an "Unlock 1Password & Retry"
   button ("Try again" when the config file is what needs a fix). Setup is available
   from that error without mounting the gated pages. On ready: renders `children` untouched, plus (non-blocking) a
   slim "unsaved credential change" banner when the loaded bundle is
   `dirty` — kept fresh via a slow 45s background poll PLUS a refetch on
   window `focus`, so a later server-side persist failure doesn't go
   unnoticed just because polling stopped.
   ============================================================ */

import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, Lock, AlertTriangle } from 'lucide-react';
import { cn } from '@/lib/utils';
import { apiFetch } from '@/lib/api-fetch';
import type { CredentialStatusProjection } from '@/lib/credentials';
import { Setup } from './dashboard/setup';
import { DemoModeProvider } from '@/lib/demo-context';

type CredentialErrorKind = NonNullable<CredentialStatusProjection['errorKind']>;

const POLL_MS = 1500;
const READY_POLL_MS = 45_000;

/** Matches `ui/button`'s focus-visible ring treatment, for the hand-rolled buttons here. */
const RING_CLASSES =
  'outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]';

const ERROR_HEADLINES: Record<CredentialErrorKind, string> = {
  read: '1Password is locked, or a login could not be read',
  parse: 'The saved OneZero token could not be read',
  config: 'config/accounts.json needs a fix',
  unknown: 'Something went wrong loading credentials',
};

async function fetchStatus(): Promise<CredentialStatusProjection> {
  const res = await apiFetch('/api/credentials/status');
  return (await res.json()) as CredentialStatusProjection;
}

export function CredentialsGate({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<CredentialStatusProjection>({ status: 'unloaded' });
  const [showSetup, setShowSetup] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [persisting, setPersisting] = useState(false);
  // Coalesces overlapping refresh() calls instead of dropping them: while a /status fetch is
  // in flight, a call arriving mid-flight (e.g. window focus firing during a background poll)
  // sets `pending` and shares the SAME in-flight promise rather than being ignored. Once the
  // running fetch settles, it checks `pending` and — if set — clears it and fetches once more
  // before resolving, so every caller sees state at least as fresh as the moment it called.
  // However many calls land during one fetch, there is still at most one extra fetch, it
  // starts only after the last of those calls, and there is still never more than one fetch
  // in flight at a time.
  const inFlightRef = useRef<Promise<void> | null>(null);
  const pendingRef = useRef(false);

  const refresh = useCallback((): Promise<void> => {
    if (inFlightRef.current) {
      pendingRef.current = true;
      return inFlightRef.current;
    }

    const run = async (): Promise<void> => {
      for (;;) {
        try {
          setState(await fetchStatus());
        } catch {
          // silent-ok: transient network hiccup while polling — keep showing the previous state and
          // try again on the next tick rather than flashing an error the server never reported.
        }
        if (!pendingRef.current) {
          // Clear the ref HERE — synchronously, in the same microtask that decided to stop —
          // not in the `.finally` below, which only runs a tick or two later. A caller whose
          // own continuation (e.g. handleRetry/handlePersist resuming after their POST) lands
          // in that gap would otherwise see a stale-but-still-truthy `inFlightRef`, set
          // `pending` (which nothing will ever check again, since we've already decided to
          // stop looping) and be handed a promise that resolves on a read that started BEFORE
          // its own call — the exact drop this refactor exists to fix, just moved one layer
          // down — and leave `pending` permanently stuck `true`, so the NEXT unrelated
          // refresh() wastefully fetches twice.
          inFlightRef.current = null;
          return;
        }
        pendingRef.current = false;
      }
    };

    const promise = run().finally(() => {
      // Safety net only — the normal exit path above already cleared the ref (and `pending`,
      // when set) synchronously. Guards against clearing a NEWER in-flight promise that may
      // have replaced this one, AND against leaking `pending` as stuck `true` forever (which
      // would make the next unrelated refresh() wastefully fetch twice) if run() ever
      // rejected outside its own try/catch while a caller was pending — unreachable today,
      // since that try/catch already swallows every fetch error, but cheap to guard.
      if (inFlightRef.current === promise) {
        inFlightRef.current = null;
        pendingRef.current = false;
      }
    });
    inFlightRef.current = promise;
    return promise;
  }, []);

  // Initial fetch on mount.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Fast-poll while not ready (unloaded/loading/error). Once ready, fall back to a slow
  // background poll PLUS a refetch on window focus — a later server-side persist failure
  // (e.g. `updateBankField`'s write-back failing while this tab is backgrounded) must still
  // surface as the dirty banner, not go unnoticed forever just because we stopped polling.
  useEffect(() => {
    const ready = state.status === 'ready';
    // The periodic tick SKIPS entirely while a read is already in flight, rather than calling
    // refresh() (which would coalesce and queue an immediate follow-up read the moment the
    // in-flight one settles) — the next tick is coming anyway, so a slow read piling an
    // immediate second read on top of itself would just be back-to-back reads for no reason.
    // Focus and Retry/Persist below still call refresh() directly and DO want to coalesce:
    // those are one-off user-triggered events with no "next tick" to fall back on instead.
    const pollTick = () => {
      if (!inFlightRef.current) void refresh();
    };
    const timer = setInterval(pollTick, ready ? READY_POLL_MS : POLL_MS);

    if (!ready) {
      return () => clearInterval(timer);
    }

    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [state.status, refresh]);

  const handleRetry = useCallback(async () => {
    setRetrying(true);
    try {
      await apiFetch('/api/credentials/reload', { method: 'POST' });
    } finally {
      await refresh();
      setRetrying(false);
    }
  }, [refresh]);

  const handlePersist = useCallback(async () => {
    setPersisting(true);
    try {
      await apiFetch('/api/credentials/persist', { method: 'POST' });
    } finally {
      await refresh();
      setPersisting(false);
    }
  }, [refresh]);

  // A fresh checkout can fail its startup read before the dashboard ever mounts.
  if (state.status === 'error' && showSetup) {
    return <Setup onBack={() => setShowSetup(false)} backLabel="Back to sign-in" />;
  }

  if (state.status !== 'ready') {
    const isError = state.status === 'error';
    return (
      <div className="fixed inset-0 z-50 grid place-items-center bg-background/80 backdrop-blur-sm">
        <div
          role="status"
          aria-live="polite"
          className="mx-4 flex max-w-md flex-col items-center gap-4 rounded-2xl border border-border bg-surface p-8 text-center shadow-[var(--sh-1)]"
        >
          <div
            className={cn(
              'grid size-14 shrink-0 place-items-center rounded-2xl text-white',
              isError ? 'bg-destructive' : 'bg-primary'
            )}
          >
            {isError ? (
              <Lock className="size-7" strokeWidth={2.2} />
            ) : (
              <RefreshCw className="size-7 animate-spin" strokeWidth={2.2} />
            )}
          </div>
          {isError ? (
            <>
              <h2 role="alert" className="text-lg font-bold tracking-tight">
                {ERROR_HEADLINES[state.errorKind ?? 'unknown']}
              </h2>
              {state.errorMessage && (
                <p className="text-xs text-text-muted">{state.errorMessage}</p>
              )}
              {state.logFile && (
                <p className="text-xs text-text-muted">
                  Details are in <code className="font-mono">{state.logFile}</code> in the
                  app&apos;s folder.
                </p>
              )}
              <button
                type="button"
                autoFocus
                onClick={() => void handleRetry()}
                disabled={retrying}
                className={cn(
                  'mt-2 inline-flex h-11 items-center gap-2 rounded-xl bg-primary px-5 text-sm font-semibold text-primary-foreground shadow-[var(--sh-brand)] transition hover:brightness-105 disabled:opacity-60',
                  RING_CLASSES
                )}
              >
                <RefreshCw className={cn('size-4', retrying && 'animate-spin')} />
                {state.errorKind === 'config' ? 'Try again' : 'Unlock 1Password & Retry'}
              </button>
              <button
                type="button"
                className="text-sm font-semibold text-primary hover:underline"
                onClick={() => setShowSetup(true)}
              >
                Open setup
              </button>
            </>
          ) : (
            <h2 className="text-lg font-bold tracking-tight">Connecting to 1Password…</h2>
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      {state.dirty && (
        <div className="sticky top-0 z-40 flex flex-wrap items-center justify-center gap-3 border-b border-warning/30 bg-warning/12 px-4 py-2 text-sm text-[color:var(--warn-ink)]">
          <AlertTriangle className="size-4 shrink-0" />
          <span>A credential change is not yet saved to 1Password.</span>
          <button
            type="button"
            onClick={() => void handlePersist()}
            disabled={persisting}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full border border-warning/40 bg-surface px-3 py-1 text-xs font-semibold transition hover:brightness-105 disabled:opacity-60',
              RING_CLASSES
            )}
          >
            <RefreshCw className={cn('size-3', persisting && 'animate-spin')} />
            Retry save
          </button>
        </div>
      )}
      <DemoModeProvider value={state.demo === true}>{children}</DemoModeProvider>
    </>
  );
}
