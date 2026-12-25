import { NextResponse } from 'next/server';
import { mutateSession, scheduleSessionPrune } from '@/lib/session-store';
import { captureDecisions, captureIgnores } from '@/lib/sync-decisions-store';
import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { errorResponse } from '@/lib/api-errors';
import { captureWithNotices, storeNoticesField } from '@/lib/store-notices';
import { decisionsForSession, ignoresForSession } from '@sync/sync-decisions';
import { providerKey, toMilliunits } from '@sync/matcher';
import { isSessionDone, type CloseRouteResponse, type StoreNotice } from '@sync/types';

/**
 * POST /api/sessions/[id]/close — finish a review without importing anything.
 *
 * Before this existed, a session whose rows were all skipped had no way out of
 * `pending_review`: only the import route wrote `status`, and the import button is
 * disabled at zero approved rows. The dashboard therefore kept flagging the account and
 * `/review` kept re-loading the session forever.
 *
 * Closing finishes the review. Every row the user Skipped becomes an IGNORE in the ledger
 * (`ignoresForSession`) — Skip means "I don't want this row, ever", and the next sync holds it in
 * the session's "Ignored" group instead of offering it. A row left UNTRIAGED records nothing and
 * is offered again ("not now"). The session itself stops being the account's open review, so
 * the dashboard goes calm.
 *
 * The reconciliation capture below does nothing in the common case, and it is NOT the
 * authoritative recording — the import route is (`decisionsForSession` there records every
 * reconciliation as it imports). This is a **retry** for the one gap that leaves: a
 * `partially_imported` session (errors → not `isSessionDone`, so it can still be closed)
 * whose import-time capture threw. That capture is best-effort and swallowed, so without a
 * second attempt those rows would be re-offered as pending updates forever.
 *
 * Being a retry, a failure here is best-effort too. Blocking "Finish review" over a record
 * the import route has almost certainly already written would recreate the very stuck-review
 * symptom this route exists to cure.
 *
 * Idempotent: closing an already-done session is a no-op success, so a multi-account
 * "Finish review" that partly ran before an error can safely be retried. `captureFailed` in
 * the response distinguishes "nothing to record" from "could not record it" — without it a
 * `recorded: 0` reads as success in both cases.
 *
 * Whether the capture went through is recorded on the session (`ledgerCaptured`, DECISIONS
 * #134). A repeat close of a finished session re-runs it only when it is not known to have gone
 * through: re-running a capture that did would put back an ignore the person has since released
 * from a newer session (Un-ignore drops it from the ledger; this session still lists the row as
 * skipped).
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'POST /api/sessions/[id]/close', async () => {
    try {
      const { id } = await params;
      const result = await mutateSession(id, async (session, ctx) => {
        // A finished session whose capture went through has nothing left to do (see the header).
        if (isSessionDone(session.status) && session.ledgerCaptured === true) {
          ctx.skipWrite();
          const body: CloseRouteResponse = {
            status: session.status,
            recorded: 0,
            captureFailed: false,
            alreadyDone: true,
          };
          return body;
        }

        // Capture BEFORE the already-done short-circuit, so a repeat POST is a real retry. If
        // this ran after it, the first attempt would flip the status, every later attempt would
        // return early, and one transient disk error would lose the reconciliation for good.
        // Idempotent per slot, so re-running it on an already-closed session costs nothing.
        // What the person must know (a failure, a ledger kept aside) is `storeNotices` in the
        // answer (DECISIONS #134).
        const notices: StoreNotice[] = [];
        const now = Date.now();
        const decisions = await captureWithNotices(
          'ledger',
          notices,
          {
            msg: '[close] re-recording reconciliations failed (non-fatal)',
            sessionId: session.id,
          },
          (onKept) =>
            captureDecisions(decisionsForSession(session, providerKey, toMilliunits), now, onKept)
        );
        // A superseded session was never reviewed, so its skipped rows must NOT become ignores
        // (DECISIONS #1084). `captureDecisions` above still retries any uncaptured reconciliations.
        const ignores = session.superseded
          ? 0
          : await captureWithNotices(
              'ledger',
              notices,
              { msg: '[close] recording ignored rows failed (non-fatal)', sessionId: session.id },
              (onKept) =>
                captureIgnores(ignoresForSession(session, providerKey, toMilliunits), now, onKept)
            );
        const recorded = (decisions ?? 0) + (ignores ?? 0);
        const captureFailed = decisions === undefined || ignores === undefined;
        const said = storeNoticesField(notices);

        if (isSessionDone(session.status)) {
          // A retry that went through is recorded, so the next repeat close does not run it again.
          // One that failed again changes nothing on the session.
          if (captureFailed) ctx.skipWrite();
          else session.ledgerCaptured = true;
          const body: CloseRouteResponse = {
            status: session.status,
            recorded,
            captureFailed,
            ...said,
            alreadyDone: true,
          };
          return body;
        }

        session.status = 'closed';
        // When it finished: the retention rule's clock (DECISIONS #125).
        session.finishedAt = new Date(now).toISOString();
        session.ledgerCaptured = !captureFailed;
        const body: CloseRouteResponse = {
          status: session.status,
          recorded,
          captureFailed,
          ...said,
        };
        return body;
      });

      // Housekeeping in the background: never delays or fails this response (DECISIONS #125).
      scheduleSessionPrune('close');
      return NextResponse.json(result);
    } catch (error) {
      return errorResponse(error, 'Failed to close session', { notFound: 'Session not found' });
    }
  });
}
