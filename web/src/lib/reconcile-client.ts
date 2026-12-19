/**
 * The browser's one reader of `GET /api/reconcile`, shared by the dashboard (chips) and the
 * reconcile page. It fetches, tells a refusal (the route's 409 carries a configuration message)
 * from a failure, and checks the shape of every view before a screen reads it. Client-safe:
 * `reconcile-status.ts` reaches Node fs, so only its TYPES are imported here.
 */
import type { ReconcileAccountView } from '@/lib/reconcile-status';

export type ReconcileLoad =
  | { ok: true; accounts: ReconcileAccountView[] }
  /** `message` is the route's own text for a 409; any other failure has none to show. */
  | { ok: false; status: number; message: string | null };

const STATES: ReadonlySet<string> = new Set([
  'matches',
  'mismatch',
  'noBalance',
  'stale',
  'notChecked',
  'reconciled',
]);
const BASES: ReadonlySet<string> = new Set(['bankBalance', 'nextCharge', 'creditUsed', 'cardList']);
const LISTS = [
  'atSourceNotInYnab',
  'clearedInYnabNotAtSource',
  'pendingAtSource',
  'completedAtSourceUnclearedInYnab',
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isRows = (v: unknown): boolean =>
  Array.isArray(v) &&
  (v as unknown[]).every(
    (r) =>
      isRecord(r) &&
      typeof r.date === 'string' &&
      typeof r.amountMilli === 'number' &&
      typeof r.payee === 'string'
  );

/** A stored check the page can render: its fields have the types the page reads them as. */
function isCheck(v: unknown): boolean {
  if (!isRecord(v)) return false;
  const window = v.window;
  return (
    typeof v.checkedAt === 'string' &&
    typeof v.basis === 'string' &&
    BASES.has(v.basis) &&
    (v.providerBalanceMilli === null || typeof v.providerBalanceMilli === 'number') &&
    typeof v.transfersNotChecked === 'number' &&
    isRecord(window) &&
    typeof window.start === 'string' &&
    typeof window.end === 'string' &&
    LISTS.every((list) => isRows(v[list]))
  );
}

function isView(v: unknown): v is ReconcileAccountView {
  return (
    isRecord(v) &&
    typeof v.ynabAccountId === 'string' &&
    typeof v.ynabAccountName === 'string' &&
    typeof v.provider === 'string' &&
    typeof v.state === 'string' &&
    STATES.has(v.state) &&
    (v.differenceMilli === null || typeof v.differenceMilli === 'number') &&
    typeof v.liveClearedMilli === 'number' &&
    (v.reconciledAt === undefined ||
      v.reconciledAt === null ||
      typeof v.reconciledAt === 'string') &&
    (v.check === null || isCheck(v.check))
  );
}

/** The views in a `GET /api/reconcile` body; an entry of any other shape is dropped. */
export function parseReconcileViews(body: unknown): ReconcileAccountView[] {
  if (!isRecord(body) || !Array.isArray(body.accounts)) return [];
  return (body.accounts as unknown[]).filter(isView);
}

/** Read `GET /api/reconcile`. Never throws: a network failure is `{ ok: false, status: 0 }`. */
export async function loadReconcile(): Promise<ReconcileLoad> {
  try {
    const res = await fetch('/api/reconcile');
    const body: unknown = await res.json().catch(() => null);
    if (res.ok) return { ok: true, accounts: parseReconcileViews(body) };
    const message =
      res.status === 409 && isRecord(body) && typeof body.error === 'string' && body.error !== ''
        ? body.error
        : null;
    return { ok: false, status: res.status, message };
  } catch {
    return { ok: false, status: 0, message: null };
  }
}
