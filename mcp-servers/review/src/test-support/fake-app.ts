/**
 * A fake Israeli Bank Sync for YNAB app for the review server's tests: a real HTTP server on 127.0.0.1 with an
 * ephemeral port (never 3141), which records every request it receives (method, path, headers,
 * body) and answers with whatever the test's handler returns.
 *
 * Plus builders for the app's JSON. This workspace cannot import `src/sync/test-support`
 * (`rootDir: ./src`, the boundary `../app-types.ts` explains), so the builders live here, with
 * invented values only.
 *
 * TEST-ONLY: excluded from the build (`tsconfig.json`'s `exclude`) and from coverage
 * (`mcp-servers/jest.config.base.mjs`), and never imported by production code.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ReconcileAccount, ReviewRow, ReviewSession, SessionSummary } from '../app-types.js';

export interface RecordedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

export interface FakeAnswer {
  status?: number;
  /** A JSON value, or a raw string sent as-is (to test a non-JSON answer). */
  json?: unknown;
  raw?: string;
  headers?: Record<string, string>;
  /** Wait this long before answering (to test the client's timeout). */
  delayMs?: number;
}

export type FakeHandler = (req: RecordedRequest) => FakeAnswer;

export interface FakeApp {
  url: string;
  requests: RecordedRequest[];
  setHandler(handler: FakeHandler): void;
  close(): Promise<void>;
}

export async function startFakeApp(
  handler: FakeHandler = () => ({ status: 404 })
): Promise<FakeApp> {
  let current = handler;
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: unknown = undefined;
      if (text !== '') {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      const recorded: RecordedRequest = {
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        body,
      };
      requests.push(recorded);
      const answer = current(recorded);
      const send = (): void => {
        res.writeHead(answer.status ?? 200, {
          ...(answer.raw === undefined ? { 'content-type': 'application/json' } : {}),
          ...answer.headers,
        });
        res.end(answer.raw ?? (answer.json === undefined ? '' : JSON.stringify(answer.json)));
      };
      if (answer.delayMs) setTimeout(send, answer.delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setHandler(next): void {
      current = next;
    },
    close: (): Promise<void> =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/**
 * A handler that answers the four routes the review server uses the way the app does, over
 * in-memory sessions (a PATCH writes the fields it is given onto the row and returns it), and
 * 404s anything else. Deliberately simple: the app's real rules are exercised by the web
 * scenario suite, not here.
 */
export function appLike(state: {
  waiting: SessionSummary[];
  sessions: Record<string, ReviewSession>;
  reconcile?: ReconcileAccount[];
}): FakeHandler {
  return (req) => {
    if (req.method === 'GET' && req.path === '/api/reconcile') {
      return { json: { accounts: state.reconcile ?? [] } };
    }
    if (req.method === 'GET' && req.path === '/api/sessions?waiting=1') {
      return { json: { waiting: state.waiting } };
    }
    const one = /^\/api\/sessions\/([A-Za-z0-9_-]+)$/.exec(req.path);
    const session = one?.[1] ? state.sessions[one[1]] : undefined;
    if (req.method === 'GET' && session) return { json: session };
    const patch = /^\/api\/sessions\/([A-Za-z0-9_-]+)\/transaction\/([A-Za-z0-9_-]+)$/.exec(
      req.path
    );
    const target = patch?.[1] ? state.sessions[patch[1]] : undefined;
    const row = target
      ? [...target.newTransactions, ...target.pendingUpdates].find((r) => r.rowId === patch?.[2])
      : undefined;
    if (req.method === 'PATCH' && row) {
      const body = req.body as { payeeName?: string; categoryId?: string; memo?: string };
      if (body.payeeName !== undefined) row.payeeName = body.payeeName;
      if (body.categoryId !== undefined) row.categoryId = body.categoryId;
      if (body.memo !== undefined) row.memo = body.memo;
      return { json: row };
    }
    return { status: 404, json: { error: 'Not found' } };
  };
}

/** A port nothing listens on: bind one, note it, close it. */
export async function closedPortUrl(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

export function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: '2026-06-01T09-00-00_max_7101A',
    createdAt: '2026-06-01T09:00:00.000Z',
    provider: 'max',
    ynabAccountId: 'aa000001-0000-4000-8000-000000000001',
    ynabAccountName: 'Max - 7101 (A)',
    status: 'pending_review',
    stats: { totalFetched: 3, matched: 0, pendingMatches: 1, new: 2, skipped: 0 },
    waiting: { new: 2, pendingUpdates: 1 },
    ...overrides,
  };
}

/** One account of `GET /api/reconcile`, as the app answers it (only what the tool reads, plus
 *  a row list the tool must never pass on). */
export function reconcileAccount(overrides: Partial<ReconcileAccount> = {}): ReconcileAccount {
  return {
    ynabAccountId: 'aa000001-0000-4000-8000-000000000001',
    ynabAccountName: 'Max - 7101 (A)',
    provider: 'max',
    state: 'matches',
    differenceMilli: 0,
    liveClearedMilli: -250_000,
    lastReconciledAt: null,
    reconciledAt: null,
    check: {
      checkedAt: '2026-06-01T09:30:00.000Z',
      providerBalanceMilli: -250_000,
      clearedInYnabNotAtSource: [],
    },
    ...overrides,
  };
}

export function newRow(overrides: Partial<ReviewRow> = {}): ReviewRow {
  return {
    rowId: 'new-1',
    provider: { date: '2026-05-11', amount: -89.9, description: 'EXMPL MKT 12' },
    payeeName: 'EXMPL MKT 12',
    categoryId: null,
    categoryName: null,
    categorySuggestion: null,
    memo: null,
    reviewStatus: 'pending',
    ...overrides,
  };
}

export function pendingUpdateRow(overrides: Partial<ReviewRow> = {}): ReviewRow {
  return {
    rowId: 'upd-1',
    provider: { date: '2026-05-12', amount: -45, description: 'EXAMPLE CAFE' },
    ynabTransaction: {
      date: '2026-05-11',
      amount: -45000,
      payee_name: 'Example Cafe',
      memo: 'from YNAB',
      category_name: 'Going out',
    },
    payeeName: 'Example Cafe',
    categoryId: null,
    categoryName: null,
    categorySuggestion: null,
    memo: 'from YNAB',
    bankMemo: 'card 7101',
    reviewStatus: 'pending',
    ...overrides,
  };
}

export const CATEGORIES: ReviewSession['categories'] = [
  {
    groupId: 'grp-everyday',
    groupName: 'Everyday',
    categories: [
      { id: 'cat-groceries', name: 'Groceries', fullName: 'Everyday / Groceries' },
      { id: 'cat-dining', name: 'Dining Out', fullName: 'Everyday / Dining Out' },
    ],
  },
  {
    groupId: 'grp-internal',
    groupName: 'Internal Master Category',
    categories: [
      {
        id: 'cat-rta',
        name: 'Inflow: Ready to Assign',
        fullName: 'Internal Master Category / Inflow: Ready to Assign',
      },
    ],
  },
];

export function reviewSession(overrides: Partial<ReviewSession> = {}): ReviewSession {
  return {
    id: '2026-06-01T09-00-00_max_7101A',
    createdAt: '2026-06-01T09:00:00.000Z',
    provider: 'max',
    ynabAccountId: 'aa000001-0000-4000-8000-000000000001',
    ynabAccountName: 'Max - 7101 (A)',
    status: 'pending_review',
    fetchDateRange: { start: '2026-05-01', end: '2026-06-01' },
    newTransactions: [newRow()],
    pendingUpdates: [pendingUpdateRow()],
    categories: CATEGORIES,
    ...overrides,
  };
}
