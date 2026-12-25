'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { ReconcileAccount } from '@/components/reconcile/reconcile-account';
import { useShowRunning } from '@/components/running-sync-bar';
import { loadReconcile } from '@/lib/reconcile-client';
import type { ReconcileAccountView } from '@/lib/reconcile-status';
import { useJourneyStore } from '@/stores/journey-store';
import { toProviderKey } from '@sync/dashboard-view';
import { planItemFor } from '@sync/sync-plan';

type Loaded =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; accounts: ReconcileAccountView[] };

/**
 * /reconcile/<accountId>: one account's balance check. Loaded client-side from
 * `GET /api/reconcile?accountId=…`, this account alone; Reconcile and the row actions post to the
 * two reconcile routes and read it again, and only the latest read's answer is shown. Check again
 * starts a check of this account. A broken `config/accounts.json` answers 409 with its message,
 * which is shown in place of the account.
 */
export default function ReconcilePage() {
  const { accountId } = useParams<{ accountId: string }>();
  const router = useRouter();
  const setSyncPlan = useJourneyStore((s) => s.setSyncPlan);
  const showRunning = useShowRunning();
  const [loaded, setLoaded] = useState<Loaded>({ kind: 'loading' });

  // Reads can be answered out of order: an answer that is not the latest read's is null, so a
  // slow older one never lands over a newer one.
  const latestRead = useRef(0);
  const read = useCallback(async () => {
    const request = ++latestRead.current;
    const result = await loadReconcile(accountId);
    return request === latestRead.current ? result : null;
  }, [accountId]);

  useEffect(() => {
    void read().then((result) => {
      if (result === null) return;
      setLoaded(
        result.ok
          ? { kind: 'ready', accounts: result.accounts }
          : {
              kind: 'error',
              message: result.message ?? 'Failed to load balance checks',
            }
      );
    });
  }, [read]);

  // After a change the view is read again in place: the account stays mounted, so the rows it
  // changed during this visit are kept. A failed refetch leaves the screen as it was.
  const refetch = useCallback(() => {
    void read().then((result) => {
      if (result?.ok) {
        setLoaded({ kind: 'ready', accounts: result.accounts });
      }
    });
  }, [read]);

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

  // A new check of this account alone, through the same /sync screen as the dashboard's.
  const checkAgain = () => {
    const provider = toProviderKey(account.provider);
    if (provider === null) return;
    const item = planItemFor(
      [],
      [{ id: accountId, name: account.ynabAccountName, provider }],
      accountId
    );
    if (item === null || showRunning()) return;
    setSyncPlan([item], [accountId]);
    router.push('/sync?kind=check');
  };
  return <ReconcileAccount account={account} onChanged={refetch} onCheckAgain={checkAgain} />;
}
