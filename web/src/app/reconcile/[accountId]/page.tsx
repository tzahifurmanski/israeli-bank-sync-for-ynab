'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { ReconcileAccount } from '@/components/reconcile/reconcile-account';
import type { ReconcileAccountView } from '@/lib/reconcile-status';

type Loaded =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; accounts: ReconcileAccountView[] };

/** The message in an error body (`{ error }`), or a fixed fallback; never anything else. */
function messageOf(body: unknown, status: number): string {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const { error } = body;
    if (typeof error === 'string' && error !== '') return error;
  }
  return `Failed to load balance checks (HTTP ${status})`;
}

/**
 * /reconcile/<accountId>: one account's balance check. Loaded client-side from
 * `GET /api/reconcile`, the way the dashboard loads its own data. A broken `config/accounts.json`
 * answers 409 with its message, which is shown in place of the account.
 */
export default function ReconcilePage() {
  const { accountId } = useParams<{ accountId: string }>();
  const [loaded, setLoaded] = useState<Loaded>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/reconcile');
        const body: unknown = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok) {
          setLoaded({ kind: 'error', message: messageOf(body, res.status) });
          return;
        }
        const accounts =
          typeof body === 'object' && body !== null && 'accounts' in body
            ? (body as { accounts: ReconcileAccountView[] }).accounts
            : [];
        setLoaded({ kind: 'ready', accounts: Array.isArray(accounts) ? accounts : [] });
      } catch {
        if (!cancelled) setLoaded({ kind: 'error', message: 'Failed to load balance checks' });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (loaded.kind === 'loading') {
    return (
      <div className="flex items-center justify-center py-32">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  if (loaded.kind === 'error') {
    return (
      <div className="mx-auto max-w-[720px] px-7 py-24 text-center">
        <h1 className="text-lg font-semibold">Couldn’t load the balance check</h1>
        <p role="alert" className="mt-2 break-words text-sm text-text-secondary">
          {loaded.message}
        </p>
        <p className="mt-4 text-sm">
          <Link href="/" className="font-semibold text-primary hover:underline">
            Dashboard
          </Link>
        </p>
      </div>
    );
  }

  const account = loaded.accounts.find((a) => a.ynabAccountId === accountId);
  if (!account) {
    return (
      <div className="mx-auto max-w-[720px] px-7 py-24 text-center">
        <h1 className="text-lg font-semibold">Account not found</h1>
        <p className="mt-1 text-sm text-text-secondary">No configured account has this id.</p>
        <p className="mt-4 text-sm">
          <Link href="/" className="font-semibold text-primary hover:underline">
            Dashboard
          </Link>
        </p>
      </div>
    );
  }
  return <ReconcileAccount account={account} />;
}
