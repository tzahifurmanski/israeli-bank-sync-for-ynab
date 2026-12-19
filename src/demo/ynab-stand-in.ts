/**
 * ynab-stand-in.ts — the demo's stand-in for YNAB's API, on loopback (DECISIONS #129).
 *
 * A small HTTP server over the shared in-memory model (`ynab-model.ts`) that answers exactly the
 * requests `YnabClient` makes for the app: the worker's reads and the web routes' writes.
 *
 *   GET  /v1/budgets/{b}/accounts                     accounts (closed and deleted flags kept)
 *   GET  /v1/budgets/{b}/categories                   category groups (hidden/deleted flags kept)
 *   GET  /v1/budgets/{b}/payees                       payees, transfer payees included
 *   GET  /v1/budgets/{b}/transactions?since_date=     every transaction since a day
 *   GET  /v1/budgets/{b}/accounts/{a}/transactions?since_date=
 *   GET  /v1/budgets/{b}/transactions/{id}            one transaction; 404 once deleted
 *   POST /v1/budgets/{b}/transactions                 create; a reserved import id comes back in
 *                                                     `duplicate_import_ids` and is not created
 *   PATCH /v1/budgets/{b}/transactions                set several rows' `cleared` status (the
 *                                                     reconcile step, decision 0157); all or none
 *   PUT  /v1/budgets/{b}/transactions/{id}            update; never changes an import id, and a
 *                                                     split's date and amount stay as they were
 *
 * `{b}` is `last-used` (what `getBudgetId()` sends when `YNAB_BUDGET_ID` is blank) or the demo
 * budget's own id. Every request must carry the demo token, or it gets YNAB's 401: the server
 * side refuses to send any other token here, and this refuses to answer one. Anything else is
 * YNAB's 404 shape. State lives in memory for the launcher's lifetime, so an import changes what
 * the next sync reads. It listens on 127.0.0.1 only, on an ephemeral port unless told one.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ClearedPatch, SaveTransaction } from '../../mcp-servers/ynab/src/types.js';
import { YMD_RE } from '../sync/calendar.js';
import type { YnabModel } from './ynab-model.js';

/** The demo budget's id, accepted beside `last-used`. Invented. */
export const DEMO_BUDGET_ID = 'de300000-0000-4000-8000-0000000000b0';

/** Request bodies larger than this are refused (the demo imports a few dozen rows). */
const MAX_BODY_BYTES = 1024 * 1024;

export interface StandInRequest {
  method: string;
  /** Path and query, as sent. */
  path: string;
  /** Whether it carried the demo token; the token itself is never kept. */
  authorized: boolean;
  status: number;
}

export interface YnabStandIn {
  /** `http://127.0.0.1:<port>`, what `YNAB_SYNC_DEMO_YNAB_URL` is set to. */
  baseUrl: string;
  port: number;
  model: YnabModel;
  /** Every request answered, in order. */
  requests: StandInRequest[];
  close(): Promise<void>;
}

export interface YnabStandInOptions {
  model: YnabModel;
  /** The one token accepted (the demo's). */
  token: string;
  /** 0 (the default) picks a free port. */
  port?: number;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string
  ) {
    super(detail);
  }
}

const ERROR_NAMES: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  404: 'not_found',
  405: 'method_not_allowed',
  413: 'request_too_large',
  500: 'internal_server_error',
};

/** A model error (`YNAB API error (404): …`) as the status and detail YNAB would send. */
function fromModelError(error: unknown): HttpError {
  const message = error instanceof Error ? error.message : String(error);
  const match = /^YNAB API error \((\d{3})\): (.*)$/s.exec(message);
  return match ? new HttpError(Number(match[1]), match[2] ?? '') : new HttpError(500, message);
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400, 'Request body is not JSON');
  }
}

function sinceDate(url: URL): string | undefined {
  const since = url.searchParams.get('since_date');
  if (since === null) return undefined;
  if (!YMD_RE.test(since)) throw new HttpError(400, 'since_date must be YYYY-MM-DD');
  return since;
}

/** Route one request to the model; the result is the `data` YNAB would wrap. */
async function route(
  model: YnabModel,
  method: string,
  url: URL,
  req: http.IncomingMessage
): Promise<{ status: number; data: unknown }> {
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (parts[0] !== 'v1' || parts[1] !== 'budgets' || parts.length < 4) {
    throw new HttpError(404, 'Resource not found');
  }
  const budget = parts[2] ?? '';
  if (budget !== 'last-used' && budget !== DEMO_BUDGET_ID) {
    throw new HttpError(404, 'Resource not found');
  }
  const rest = parts.slice(3);
  const ok = (data: unknown, status = 200): { status: number; data: unknown } => ({ status, data });

  if (rest.length === 1 && rest[0] === 'accounts' && method === 'GET') {
    return ok(await model.getAccounts(budget));
  }
  if (rest.length === 1 && rest[0] === 'categories' && method === 'GET') {
    return ok(await model.getCategories(budget));
  }
  if (rest.length === 1 && rest[0] === 'payees' && method === 'GET') {
    return ok(await model.getPayees(budget));
  }
  if (rest.length === 3 && rest[0] === 'accounts' && rest[2] === 'transactions') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    const since = sinceDate(url);
    return ok(
      await model.getTransactions(budget, {
        accountId: rest[1] ?? '',
        ...(since !== undefined ? { sinceDate: since } : {}),
      })
    );
  }
  if (rest[0] !== 'transactions') throw new HttpError(404, 'Resource not found');

  if (rest.length === 1) {
    if (method === 'GET') {
      const since = sinceDate(url);
      return ok(
        await model.getTransactions(budget, since !== undefined ? { sinceDate: since } : {})
      );
    }
    if (method === 'POST') {
      const body = (await readBody(req)) as { transactions?: unknown } | null;
      if (!body || !Array.isArray(body.transactions)) {
        throw new HttpError(400, 'transactions must be an array');
      }
      const result = await model.createTransactions(budget, body.transactions as SaveTransaction[]);
      const transactions = result.transaction_ids.flatMap((id) => {
        const tx = model.byId(id);
        return tx ? [tx] : [];
      });
      return ok({ ...result, transactions }, 201);
    }
    if (method === 'PATCH') {
      const body = (await readBody(req)) as { transactions?: unknown } | null;
      if (!body || !Array.isArray(body.transactions)) {
        throw new HttpError(400, 'transactions must be an array');
      }
      return ok(await model.updateTransactions(budget, body.transactions as ClearedPatch[]));
    }
    throw new HttpError(405, 'Method not allowed');
  }
  if (rest.length === 2) {
    const id = rest[1] ?? '';
    if (method === 'GET') return ok(await model.getTransactionById(budget, id));
    if (method === 'PUT') {
      const body = (await readBody(req)) as { transaction?: unknown } | null;
      if (!body || typeof body.transaction !== 'object' || body.transaction === null) {
        throw new HttpError(400, 'transaction must be an object');
      }
      return ok(await model.updateTransaction(budget, id, body.transaction));
    }
    throw new HttpError(405, 'Method not allowed');
  }
  throw new HttpError(404, 'Resource not found');
}

/** Start the stand-in on 127.0.0.1. Resolves once it listens. */
export function startYnabStandIn(options: YnabStandInOptions): Promise<YnabStandIn> {
  const requests: StandInRequest[] = [];
  const expected = `Bearer ${options.token}`;
  const server = http.createServer((req, res) => {
    const method = req.method ?? '';
    const pathAndQuery = req.url ?? '';
    const authorized = req.headers.authorization === expected;
    const send = (status: number, payload: unknown): void => {
      requests.push({ method, path: pathAndQuery, authorized, status });
      // `Connection: close`: a pooled keep-alive socket never holds a worker or the server open.
      res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify(payload));
    };
    const fail = (error: HttpError): void =>
      send(error.status, {
        error: {
          id: String(error.status),
          name: ERROR_NAMES[error.status] ?? 'error',
          detail: error.detail,
        },
      });
    if (!authorized) {
      req.resume();
      fail(new HttpError(401, 'Unauthorized'));
      return;
    }
    route(options.model, method, new URL(pathAndQuery, 'http://127.0.0.1'), req).then(
      ({ status, data }) => send(status, { data }),
      (error: unknown) => fail(error instanceof HttpError ? error : fromModelError(error))
    );
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        port,
        model: options.model,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}
