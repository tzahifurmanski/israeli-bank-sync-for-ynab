/**
 * The import's captures (DECISIONS #135): what a finished import records into the
 * learned payee aliases and the decisions ledger. The route calls this strictly AFTER
 * `mutateSession` resolves, i.e. after the durable session-file write: an alias or a
 * reconciled decision recorded for a session whose save then failed would describe an import the
 * file does not show.
 *
 * Each capture stays best effort on its own failure: a capture problem must not turn an
 * otherwise-successful, already-saved import into an error response. What the person must know
 * about them (a failure, a store file kept aside) comes back as `StoreNotice`s for the answer
 * (DECISIONS #134).
 */
import { captureAliases } from '@/lib/payee-aliases-store';
import { captureDecisions, captureIgnores } from '@/lib/sync-decisions-store';
import { captureWithNotices } from '@/lib/store-notices';
import type { StoreNotice } from '@sync/types';
import type { ImportOutcome } from './fold-results';

/**
 * Record the outcome's aliases, then its reconciliations, then its ignores, all stamped `now`.
 * `ledgerCaptured` says whether both ledger captures went through (the aliases do not count: a
 * later close never retries them).
 */
export async function captureImportOutcome(
  outcome: Pick<ImportOutcome, 'session' | 'aliasPairs' | 'drafts' | 'ignoreDrafts'>,
  now: number
): Promise<{ notices: StoreNotice[]; ledgerCaptured: boolean }> {
  const notices: StoreNotice[] = [];
  const { id: sessionId } = outcome.session;
  await captureWithNotices(
    'aliases',
    notices,
    { msg: '[import] payee-alias capture failed (non-fatal)', sessionId },
    (onKept) => captureAliases(outcome.aliasPairs, now, onKept)
  );
  const decisions = await captureWithNotices(
    'ledger',
    notices,
    { msg: '[import] sync-decision capture failed (non-fatal)', sessionId },
    (onKept) => captureDecisions(outcome.drafts, now, onKept)
  );
  const ignores = await captureWithNotices(
    'ledger',
    notices,
    { msg: '[import] ignored-row capture failed (non-fatal)', sessionId },
    (onKept) => captureIgnores(outcome.ignoreDrafts, now, onKept)
  );
  return { notices, ledgerCaptured: decisions !== undefined && ignores !== undefined };
}
