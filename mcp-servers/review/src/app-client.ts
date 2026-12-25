/**
 * app-client.ts — the review server's ONLY way to the app: four HTTP requests to the running
 * app's own routes on loopback (DECISIONS #131).
 *
 *   GET   /api/sessions?waiting=1                      the waiting sessions (the app's own rule)
 *   GET   /api/sessions/<id>                           one session
 *   GET   /api/reconcile                               each account's balance check (read only)
 *   PATCH /api/sessions/<id>/transaction/<rowId>       one proposal, marked `agentProposal`
 *
 * Nothing else: no import, close, sync, check, credentials, bulk or un-ignore route, and no file access.
 * `src/guards.test.ts` holds that by reading this workspace's source. Because the writes go
 * through the app's row PATCH, every rule it enforces applies: the same-origin guard,
 * `mutateSession`'s lock, `applyRowPatch` and its agent branch (pending rows only, payee,
 * category and memo only, the income-only rule), and the immutability of a finished session and
 * of an imported row.
 *
 * The same-origin guard (`web/src/lib/origin-guard.ts`, `web/src/proxy.ts`): a request must carry
 * a loopback `Host` and must not be marked as coming from another site. Node's `fetch` sends the
 * `Host` of the URL, which `resolveAppUrl` holds to `127.0.0.1` or `localhost`, and sends neither
 * `Sec-Fetch-Site` nor `Origin`. That is the guard's documented case for a program on this
 * machine (curl, the launcher's probe); this client adds no browser header of its own.
 * Redirects are refused, so a request never leaves the validated address.
 */

import type { ReconcileAccount, ReviewRow, ReviewSession, SessionSummary } from './app-types.js';
import { PRODUCT_NAME } from './product.js';

/** Session and row ids as the app writes them (`VALID_SESSION_ID` in web/src/lib/session-store.ts
 *  is the server's own check). Anything else is refused here, before it can shape a path. */
export const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export const DEFAULT_TIMEOUT_MS = 15_000;

/** The fields a proposal may set. */
export interface ProposalFields {
  payeeName?: string;
  categoryId?: string;
  memo?: string;
}

/** The marker the app's row PATCH reads as "an agent's proposal" (`AgentProposalMeta`). */
export interface ProposalMeta {
  reason: string;
  confidence: 'medium' | 'low';
}

/** The app could not be reached: not running, the wrong address, or no answer in time. */
export class AppUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppUnreachableError';
  }
}

/** The app answered with an error: its own fixed message, plus the problems it named as text. */
export class AppRequestError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'AppRequestError';
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The PATCH body of one proposal: the fields that are set, and the marker. Exactly these keys:
 * never `reviewStatus`, a split, a transfer target or a suggestion (`src/guards.test.ts`).
 */
export function proposalBody(
  fields: ProposalFields,
  meta: ProposalMeta
): ProposalFields & { agentProposal: ProposalMeta } {
  return {
    ...(fields.payeeName !== undefined ? { payeeName: fields.payeeName } : {}),
    ...(fields.categoryId !== undefined ? { categoryId: fields.categoryId } : {}),
    ...(fields.memo !== undefined ? { memo: fields.memo } : {}),
    agentProposal: { reason: meta.reason, confidence: meta.confidence },
  };
}

function assertSafeId(label: string, id: string): void {
  if (!SAFE_ID_PATTERN.test(id)) {
    throw new AppRequestError(400, `${label} must be letters, digits, "-" or "_"`);
  }
}

/**
 * Why a `fetch` failed, in words, without echoing anything the caller sent. Read by shape, not
 * `instanceof`: the error comes from Node's fetch and may belong to another realm (a test VM).
 */
function unreachableMessage(baseUrl: string, error: unknown, timeoutMs: number): string {
  const name = isRecord(error) && typeof error.name === 'string' ? error.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return `The ${PRODUCT_NAME} app at ${baseUrl} did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))} s. Check that the app is running and not stuck, then try again.`;
  }
  const cause = isRecord(error) ? error.cause : undefined;
  const code = isRecord(cause) && typeof cause.code === 'string' ? cause.code : undefined;
  if (code === 'ECONNREFUSED') {
    return `The ${PRODUCT_NAME} app is not running at ${baseUrl}. Start it with \`npm run app\` (or set YNAB_SYNC_APP_URL to the address it runs on), then try again.`;
  }
  return `Could not reach the ${PRODUCT_NAME} app at ${baseUrl}${code ? ` (${code})` : ''}. Check that the app is running there, then try again.`;
}

export class ReviewAppClient {
  private readonly timeoutMs: number;

  constructor(
    readonly baseUrl: string,
    options: { timeoutMs?: number } = {}
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Each account's waiting session, by the app's own rule (`waitingSessions`). The answer is an
   * object; an app too old to know agent proposals ignores `?waiting=1` and answers the plain
   * list, and is refused here before anything is written to it.
   */
  async listWaitingSessions(): Promise<SessionSummary[]> {
    const body = await this.request('GET', '/api/sessions?waiting=1');
    if (Array.isArray(body)) {
      throw new AppRequestError(
        409,
        `The ${PRODUCT_NAME} app at ${this.baseUrl} is older than this MCP server and does not take agent proposals. Rebuild and restart it (\`npm run app -- --build\`), then try again.`
      );
    }
    if (!isRecord(body) || !Array.isArray(body.waiting)) {
      throw new AppRequestError(502, unexpectedAnswer(this.baseUrl));
    }
    return body.waiting as SessionSummary[];
  }

  /** Each account's balance check against YNAB, as the app's status route answers it. */
  async getReconcileStatus(): Promise<ReconcileAccount[]> {
    const body = await this.request('GET', '/api/reconcile');
    if (!isRecord(body) || !Array.isArray(body.accounts)) {
      throw new AppRequestError(502, unexpectedAnswer(this.baseUrl));
    }
    return body.accounts as ReconcileAccount[];
  }

  async getSession(sessionId: string): Promise<ReviewSession> {
    assertSafeId('sessionId', sessionId);
    const body = await this.request('GET', `/api/sessions/${sessionId}`);
    if (
      !isRecord(body) ||
      !Array.isArray(body.newTransactions) ||
      !Array.isArray(body.pendingUpdates) ||
      !Array.isArray(body.categories)
    ) {
      throw new AppRequestError(502, unexpectedAnswer(this.baseUrl));
    }
    return body as unknown as ReviewSession;
  }

  /** One proposal through the row PATCH. Returns the row as the app wrote it. */
  async proposeRow(
    sessionId: string,
    rowId: string,
    fields: ProposalFields,
    meta: ProposalMeta
  ): Promise<ReviewRow> {
    assertSafeId('sessionId', sessionId);
    assertSafeId('rowId', rowId);
    const body = await this.request(
      'PATCH',
      `/api/sessions/${sessionId}/transaction/${rowId}`,
      proposalBody(fields, meta)
    );
    if (!isRecord(body) || typeof body.rowId !== 'string') {
      throw new AppRequestError(502, unexpectedAnswer(this.baseUrl));
    }
    return body as unknown as ReviewRow;
  }

  private async request(method: 'GET' | 'PATCH', path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers:
          body === undefined
            ? { accept: 'application/json' }
            : { accept: 'application/json', 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new AppUnreachableError(unreachableMessage(this.baseUrl, error, this.timeoutMs));
    }

    const text = await res.text();
    let json: unknown;
    try {
      json = text === '' ? undefined : (JSON.parse(text) as unknown);
    } catch {
      // silent-ok: an answer that is not JSON has no text, and the status is reported.
      json = undefined;
    }
    if (!res.ok) {
      // The app's error bodies are fixed texts (`errorResponse`), never a raw internal message;
      // the body parser's problems name a field, never a value.
      const message =
        isRecord(json) && typeof json.error === 'string'
          ? json.error
          : `The app answered HTTP ${res.status}`;
      const problems =
        isRecord(json) && Array.isArray(json.problems)
          ? json.problems.filter((p): p is string => typeof p === 'string')
          : [];
      throw new AppRequestError(
        res.status,
        problems.length > 0 ? `${message} (${problems.join('; ')})` : message
      );
    }
    if (json === undefined) throw new AppRequestError(502, unexpectedAnswer(this.baseUrl));
    return json;
  }
}

function unexpectedAnswer(baseUrl: string): string {
  return `The server at ${baseUrl} did not answer like the ${PRODUCT_NAME} app. Check YNAB_SYNC_APP_URL.`;
}
