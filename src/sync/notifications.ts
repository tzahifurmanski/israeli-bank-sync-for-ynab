/**
 * Pure notification model and text builders for sync events.
 *
 * Notification text carries ONLY counts and provider names — never a payee,
 * amount, account number, account name, or memo (DECISIONS #125).
 */

import { toProviderKey, type ProviderKey } from './dashboard-view.js';
import { INTERACTIVE_PROVIDERS, type JobState } from './sync-events.js';

export type SyncNotificationKind = 'review-waiting' | 'sync-failed' | 'sign-in-waiting';

export interface SyncNotification {
  /** Deduplication id (`tag` in browser Notifications API). */
  id: string;
  kind: SyncNotificationKind;
  title: string;
  body: string;
  /** App-relative path opened on click: `/review...` or `/sync`. */
  href: string;
}

const PROVIDER_LABELS: Readonly<Record<ProviderKey, string>> = {
  hapoalim: 'Bank Hapoalim',
  onezero: 'One Zero',
  max: 'Max',
  cal: 'Visa Cal',
  isracard: 'Isracard',
  amex: 'Amex',
};

/** Human-readable provider name for a raw config provider string. */
export function providerLabel(raw: string | undefined): string {
  if (!raw) return 'a bank';
  const key = toProviderKey(raw);
  return key ? PROVIDER_LABELS[key] : 'a bank';
}

/** Unique, comma-separated provider labels in order of first appearance. */
export function formatProviderNames(providers: readonly (string | undefined)[]): string {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const p of providers) {
    if (!p) continue;
    const key = toProviderKey(p);
    if (!key) continue;
    const label = PROVIDER_LABELS[key];
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels.join(', ');
}

function plural(count: number, singular: string, pluralWord = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

/** Whether some of the account's dates failed and the rows of the others are in a session. */
function isPartlySynced(a: JobState['accounts'][number]): boolean {
  return a.phase === 'error' && a.sessionId !== undefined && Boolean(a.missingWindows?.length);
}

/**
 * Derive any notifications triggered by a `JobState` transition (`previous` → `next`).
 */
export function collectSyncNotifications(
  previous: JobState | null,
  next: JobState
): SyncNotification[] {
  const notifications: SyncNotification[] = [];
  const encodedJob = encodeURIComponent(next.jobId);
  const syncHref =
    next.kind === 'check' ? `/sync?kind=check&job=${encodedJob}` : `/sync?job=${encodedJob}`;

  // 1. A sign-in is waiting for a person (interactive provider stalled in login past threshold).
  if (next.status === 'running') {
    const prevWaiting = new Map(
      previous?.accounts.map((a) => [a.accountId, a.signInWaiting === true])
    );
    for (const [index, account] of next.accounts.entries()) {
      if (account.signInWaiting !== true || prevWaiting.get(account.accountId) === true) continue;
      if (!account.provider || !INTERACTIVE_PROVIDERS.has(account.provider)) continue;
      notifications.push({
        // The browser passes this tag to the OS. Use the account's position within this job.
        id: `${next.jobId}:sign-in:${index}`,
        kind: 'sign-in-waiting',
        title: 'Sign-in waiting',
        body: `${providerLabel(account.provider)} is waiting for you in the browser window.`,
        href: syncHref,
      });
    }
    return notifications;
  }

  // Only fire terminal notifications on the transition out of `running` (never for user cancels).
  if (previous !== null && previous.status !== 'running') return notifications;
  if (next.status === 'cancelled') return notifications;

  // 2. A sync failed (job-level error or one or more accounts errored).
  // A partly synced one (DECISIONS #1088) ends in `error` too, but its fetched rows are saved.
  const erroredAccounts = next.accounts.filter((a) => a.phase === 'error');
  const partlySynced = erroredAccounts.filter(isPartlySynced);
  if (next.status === 'error' || erroredAccounts.length > 0) {
    const isCheck = next.kind === 'check';
    const counted = (accounts: JobState['accounts'], outcome: string): string[] => {
      if (accounts.length === 0) return [];
      const names = formatProviderNames(accounts.map((a) => a.provider));
      return [`${plural(accounts.length, 'account')} ${outcome}${names ? ` (${names})` : ''}`];
    };
    const failedAccounts = erroredAccounts.filter((a) => !isPartlySynced(a));
    const body =
      erroredAccounts.length === 0
        ? isCheck
          ? 'Balance check could not finish.'
          : 'Sync could not finish.'
        : `${[...counted(failedAccounts, 'failed'), ...counted(partlySynced, 'partly synced')].join(', ')}.`;
    const onlyPartly = partlySynced.length > 0 && failedAccounts.length === 0;
    notifications.push({
      id: `${next.jobId}:failed`,
      kind: 'sync-failed',
      title: isCheck ? 'Balance check failed' : onlyPartly ? 'Partly synced' : 'Sync failed',
      body,
      href: syncHref,
    });
  }

  // 3. A sync finished with N rows to review (both new rows and pending updates).
  if (next.kind !== 'check') {
    const reviewCount = (a: (typeof next.accounts)[number]): number =>
      (a.neu ?? 0) + (a.pending ?? 0);
    const withReview = next.accounts.filter(
      (a) => (a.phase === 'done' || isPartlySynced(a)) && reviewCount(a) > 0
    );
    const reviewTotal = withReview.reduce((sum, a) => sum + reviewCount(a), 0);
    if (reviewTotal > 0) {
      const providersText = formatProviderNames(withReview.map((a) => a.provider));
      notifications.push({
        id: `${next.jobId}:review`,
        kind: 'review-waiting',
        title: 'Sync finished',
        body: `${plural(reviewTotal, 'transaction')} waiting to review${providersText ? ` (${providersText})` : ''}.`,
        href: `/review?accounts=${withReview.map((a) => encodeURIComponent(a.accountId)).join(',')}`,
      });
    }
  }

  return notifications;
}
