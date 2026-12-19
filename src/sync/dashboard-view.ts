/**
 * Pure view-model for the dashboard.
 *
 * Framework-free and dependency-free (no fs / fetch / Date.now) so the existing
 * Jest runner tests it (`npm run test:sync`) and the web app imports it via the
 * `@sync/*` alias. The clock is INJECTED (`now`) everywhere — never read the
 * wall clock in here — which keeps every derivation deterministic under test.
 *
 * This module owns the canonical `DashAccount` / `ProviderKey` shapes; the web
 * `<Dashboard>` component and the shared provider-tile import them from here so
 * the model and its presentation can never drift.
 *
 * Note: the dashboard's normalized `ProviderKey` (with a UI label, in
 * `web/src/components/shared/provider-tile.tsx`) is intentionally distinct from
 * the raw-provider-string `providerTile()` in `session-card-view.ts`. They sit
 * at different layers — see that file for the boundary rationale.
 */

import { BALANCE_BASIS } from './provider-balance.js';
import { SYNC_PROVIDERS, type SyncProvider } from './sync-providers.js';
import type { SyncSessionStatus } from './types.js';
import {
  latestSession,
  waitingCountsOf,
  waitingSession,
  type WaitingCounts,
} from './waiting-session.js';

export interface DashAccount {
  id: string;
  name: string;
  provider: ProviderKey;
  kind: 'bank' | 'card';
  owner: string; // "Shared", or an owner name from config/accounts.json
  lastSync: string; // "just now" | "N hour(s) ago" | "N day(s) ago" | "never"
  state: 'review' | 'stale' | 'fresh';
  pending: number; // rows still waiting in the account's latest session, if it is open
}

/** Minimal shape the model needs from a `config/accounts.json` mapping. */
export interface DashMappingInput {
  ynabAccountId: string;
  ynabAccountName: string;
  provider: string;
  owner?: string;
  kind?: 'bank' | 'card';
}

/** Minimal shape the model needs from a session summary (subset of `SyncSessionSummary`). */
export interface DashSessionInput {
  ynabAccountId: string;
  ynabAccountName: string;
  provider: string;
  status: SyncSessionStatus;
  createdAt: string;
  stats: { new: number; pendingMatches: number };
  /** Rows still waiting now (`listSyncSessions` computes it); absent → the sync-time `stats`. */
  waiting?: WaitingCounts;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_STALE_THRESHOLD_MS = 2 * DAY_MS;

/**
 * Each provider the app syncs (`SYNC_PROVIDERS`, spelled as `config/accounts.json` spells it)
 * → its dashboard key. One entry per provider, no more and no fewer: `satisfies` makes a
 * provider added to `SYNC_PROVIDERS` without a key a type error, and every `ProviderKey` record
 * (the tiles in `web/src/components/shared/provider-tile.tsx`) follows from it. Exported for
 * the registry-agreement tests; not a public API.
 */
export const PROVIDER_KEYS = {
  hapoalim: 'hapoalim',
  oneZero: 'onezero',
  max: 'max',
  visaCal: 'cal',
  isracard: 'isracard',
  amex: 'amex',
} as const satisfies Record<SyncProvider, string>;

/** The dashboard's provider tile: one per provider the app syncs. */
export type ProviderKey = (typeof PROVIDER_KEYS)[SyncProvider];

/**
 * Whether a balance check can read this provider's balance: false for a provider whose basis is
 * `cardList` (`BALANCE_BASIS`), which the check refuses before any sign-in. Derived from the
 * basis map, so giving that provider a balance lifts it there and here.
 */
export function canCheckBalance(key: ProviderKey): boolean {
  return SYNC_PROVIDERS.every(
    (provider) => PROVIDER_KEYS[provider] !== key || BALANCE_BASIS[provider] !== 'cardList'
  );
}

/** The same keys, looked up case-insensitively (session files keep the provider as written). */
const KEY_BY_LOWERCASE: ReadonlyMap<string, ProviderKey> = new Map(
  Object.entries(PROVIDER_KEYS).map(([provider, key]) => [provider.toLowerCase(), key])
);

/**
 * Normalize a raw provider id to a dashboard `ProviderKey` (case-insensitive).
 * A provider the app does not sync returns `null`, so the caller can skip it (it has no
 * tile). `config/accounts.schema.json` refuses such a mapping before it gets here; the skip
 * stays as a structural guard.
 */
export function toProviderKey(provider: string | null | undefined): ProviderKey | null {
  if (!provider) return null;
  return KEY_BY_LOWERCASE.get(provider.toLowerCase()) ?? null;
}

/** Explicit `kind` wins; otherwise bank for hapoalim/oneZero, else card. */
export function deriveKind(mapping: DashMappingInput): 'bank' | 'card' {
  if (mapping.kind) return mapping.kind;
  const key = toProviderKey(mapping.provider);
  return key === 'hapoalim' || key === 'onezero' ? 'bank' : 'card';
}

/**
 * Explicit `owner` wins; a missing, blank or non-text one is "Shared". Nothing checks
 * accounts.json against its schema at run time, so a hand-edited number must not throw here.
 */
export function deriveOwner(mapping: DashMappingInput): string {
  const owner: unknown = mapping.owner;
  const name = typeof owner === 'string' ? owner.trim() : '';
  return name === '' ? 'Shared' : name;
}

/**
 * Human "time ago" string from an ISO timestamp, relative to the injected `now`
 * (ms epoch). Buckets: never (no input, or an unparseable date) · "just now"
 * (<1h, incl. future) · "N hour(s) ago" (<1d) · "N day(s) ago".
 */
export function timeAgo(fromIso: string | null | undefined, now: number): string {
  if (!fromIso) return 'never';
  const parsed = Date.parse(fromIso);
  if (Number.isNaN(parsed)) return 'never'; // a corrupt date is treated as "never synced"
  const delta = now - parsed;
  if (delta < HOUR_MS) return 'just now'; // also clamps future timestamps
  if (delta < DAY_MS) {
    const h = Math.floor(delta / HOUR_MS);
    return `${h} hour${h === 1 ? '' : 's'} ago`;
  }
  const d = Math.floor(delta / DAY_MS);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}

/**
 * Build the dashboard's `DashAccount[]` by joining account mappings with session
 * summaries. Output preserves config (mapping) order. Mappings whose provider
 * does not normalize are dropped (no renderable tile).
 *
 * Per account:
 *  - `pending` = the rows still waiting in the account's LATEST session, when that session
 *    is not done (`waitingSession`: the one rule `/review` and the sync plan share; an older
 *    open session is superseded by any newer one). Imported/skipped rows no longer count, so a
 *    partially_imported session reads what is left, not its sync-time total.
 *  - `state` = review if pending>0; else stale if no session OR the latest
 *    session is older than `now − staleThresholdMs`; else fresh.
 *  - `lastSync` = timeAgo(latest session createdAt) or "never".
 *
 * Sessions join by `ynabAccountId`; sessions lacking an id fall back to matching
 * by `ynabAccountName` (for summaries written before the id field existed).
 */
export function buildDashboardAccounts(args: {
  mappings: DashMappingInput[];
  sessions: DashSessionInput[];
  now: number;
  staleThresholdMs?: number;
}): DashAccount[] {
  const { mappings, sessions, now, staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS } = args;

  const accounts: DashAccount[] = [];
  for (const mapping of mappings) {
    const provider = toProviderKey(mapping.provider);
    if (provider === null) continue; // unsupported provider → cannot render

    // `latest` (any status) drives lastSync and staleness; `waitingSession` decides `pending`.
    // Sessions join by id, falling back to name for summaries written before the id field.
    const account = { id: mapping.ynabAccountId, name: mapping.ynabAccountName };
    const latest = latestSession(sessions, account);
    const waiting = waitingSession(sessions, account);
    const counts = waiting ? waitingCountsOf(waiting) : null;
    const pending = counts ? counts.new + counts.pendingUpdates : 0;

    // A corrupt/unparseable createdAt is treated as "never synced" (stale), not "fresh".
    const created = latest ? Date.parse(latest.createdAt) : NaN;
    let state: DashAccount['state'];
    if (pending > 0) state = 'review';
    else if (!latest || Number.isNaN(created) || created < now - staleThresholdMs) state = 'stale';
    else state = 'fresh';

    accounts.push({
      id: mapping.ynabAccountId,
      name: mapping.ynabAccountName,
      provider,
      kind: deriveKind(mapping),
      owner: deriveOwner(mapping),
      lastSync: latest ? timeAgo(latest.createdAt, now) : 'never',
      state,
      pending,
    });
  }
  return accounts;
}
