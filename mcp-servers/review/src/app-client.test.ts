/**
 * The review server's HTTP client against a fake app: a real loopback HTTP server on an
 * ephemeral port (`test-support/fake-app.ts`), so what is asserted is what really goes over the
 * wire, headers included.
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  AppRequestError,
  AppUnreachableError,
  ReviewAppClient,
  proposalBody,
} from './app-client.js';
import {
  closedPortUrl,
  newRow,
  reconcileAccount,
  reviewSession,
  startFakeApp,
  summary,
  type FakeApp,
} from './test-support/fake-app.js';

let app: FakeApp;
let client: ReviewAppClient;

beforeEach(async () => {
  app = await startFakeApp();
  client = new ReviewAppClient(app.url);
});

afterEach(async () => {
  await app.close();
});

/** What the call threw, or a failure when it did not throw. */
async function thrown(call: () => Promise<unknown>): Promise<Error> {
  try {
    await call();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the call to throw');
}

describe('the same-origin guard: what a request carries', () => {
  it('sends the loopback Host of the URL and neither Sec-Fetch-Site nor Origin', async () => {
    app.setHandler(() => ({ json: { waiting: [] } }));

    await client.listWaitingSessions();

    const [req] = app.requests;
    expect(req?.headers.host).toBe(app.url.replace('http://', ''));
    expect(req?.headers.host).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(req?.headers['sec-fetch-site']).toBeUndefined();
    expect(req?.headers.origin).toBeUndefined();
  });
});

describe('getReconcileStatus', () => {
  it('reads GET /api/reconcile and returns its accounts', async () => {
    const accounts = [reconcileAccount()];
    app.setHandler(() => ({ json: { accounts } }));
    expect(await client.getReconcileStatus()).toEqual(accounts);
    expect(app.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /api/reconcile']);
  });

  it('passes the app’s refusal on as its own text', async () => {
    app.setHandler(() => ({ status: 409, json: { error: 'Fix the accounts file.' } }));
    const error = await thrown(() => client.getReconcileStatus());
    expect(error).toBeInstanceOf(AppRequestError);
    expect(error.message).toBe('Fix the accounts file.');
  });

  it('refuses an answer that is not the account list', async () => {
    app.setHandler(() => ({ json: { waiting: [] } }));
    const error = await thrown(() => client.getReconcileStatus());
    expect(error).toMatchObject({ status: 502 });
  });
});

describe('listWaitingSessions', () => {
  it('asks GET /api/sessions?waiting=1 and returns the waiting summaries', async () => {
    const waiting = [summary()];
    app.setHandler(() => ({ json: { waiting } }));

    expect(await client.listWaitingSessions()).toEqual(waiting);
    expect(app.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/sessions?waiting=1',
    ]);
  });

  it('refuses an app too old to know agent proposals (it answers the plain list)', async () => {
    app.setHandler(() => ({ json: [summary()] }));

    const error = await thrown(() => client.listWaitingSessions());

    expect(error).toBeInstanceOf(AppRequestError);
    expect(error.message).toContain('older than this MCP server');
  });

  it('refuses an answer that is not the app’s', async () => {
    app.setHandler(() => ({ json: { something: 'else' } }));
    expect((await thrown(() => client.listWaitingSessions())).message).toContain(
      'did not answer like the Israeli Bank Sync for YNAB app'
    );
  });
});

describe('getSession', () => {
  it('asks GET /api/sessions/<id> and returns the session', async () => {
    const session = reviewSession();
    app.setHandler(() => ({ json: session }));

    expect(await client.getSession(session.id)).toEqual(session);
    expect(app.requests[0]?.path).toBe(`/api/sessions/${session.id}`);
  });

  it('refuses an id that could shape another path, before any request', async () => {
    for (const id of ['../import', 'a/b', 'x?y', '', 'a b']) {
      const error = await thrown(() => client.getSession(id));
      expect(error).toBeInstanceOf(AppRequestError);
    }
    expect(app.requests).toEqual([]);
  });

  it('refuses an answer without the row arrays and categories', async () => {
    app.setHandler(() => ({ json: { id: 's1', newTransactions: [] } }));
    expect((await thrown(() => client.getSession('s1'))).message).toContain(
      'did not answer like the Israeli Bank Sync for YNAB app'
    );
  });
});

describe('proposeRow', () => {
  it('PATCHes exactly the fields and the agent marker, and returns the row the app wrote', async () => {
    const written = newRow({ payeeName: 'Example Market' });
    app.setHandler(() => ({ json: written }));

    const row = await client.proposeRow(
      's1',
      'new-1',
      { payeeName: 'Example Market' },
      { reason: 'Chain store', confidence: 'low' }
    );

    expect(row).toEqual(written);
    const [req] = app.requests;
    expect(req?.method).toBe('PATCH');
    expect(req?.path).toBe('/api/sessions/s1/transaction/new-1');
    expect(req?.headers['content-type']).toBe('application/json');
    expect(req?.body).toEqual({
      payeeName: 'Example Market',
      agentProposal: { reason: 'Chain store', confidence: 'low' },
    });
  });

  it("surfaces the app's own refusal text and its named problems", async () => {
    app.setHandler(() => ({
      status: 400,
      json: {
        error: 'Invalid row update',
        problems: ['memo: at most 500 characters', { kind: 'x' }],
      },
    }));

    const error = await thrown(() =>
      client.proposeRow('s1', 'new-1', { memo: 'm' }, { reason: 'r', confidence: 'low' })
    );

    expect(error).toBeInstanceOf(AppRequestError);
    expect((error as AppRequestError).status).toBe(400);
    expect(error.message).toBe('Invalid row update (memo: at most 500 characters)');
  });

  it('refuses an unsafe row id before any request', async () => {
    await thrown(() =>
      client.proposeRow('s1', '../../import', { memo: 'm' }, { reason: 'r', confidence: 'low' })
    );
    expect(app.requests).toEqual([]);
  });

  it('refuses an answer that is not a row', async () => {
    app.setHandler(() => ({ json: { ok: true } }));
    const error = await thrown(() =>
      client.proposeRow('s1', 'new-1', { memo: 'm' }, { reason: 'r', confidence: 'low' })
    );
    expect(error.message).toContain('did not answer like the Israeli Bank Sync for YNAB app');
  });
});

describe('errors that are not the app’s', () => {
  it('an HTTP error without a JSON body names the status', async () => {
    app.setHandler(() => ({ status: 500, raw: 'oops' }));
    expect((await thrown(() => client.listWaitingSessions())).message).toBe(
      'The app answered HTTP 500'
    );
  });

  it('a 200 that is not JSON is refused', async () => {
    app.setHandler(() => ({ raw: '<html>hello</html>' }));
    expect((await thrown(() => client.listWaitingSessions())).message).toContain(
      'did not answer like the Israeli Bank Sync for YNAB app'
    );
  });

  it('an empty 200 is refused', async () => {
    app.setHandler(() => ({ status: 200 }));
    expect((await thrown(() => client.listWaitingSessions())).message).toContain(
      'did not answer like the Israeli Bank Sync for YNAB app'
    );
  });

  it('a redirect is never followed', async () => {
    app.setHandler((req) =>
      req.path === '/elsewhere'
        ? { json: { waiting: [] } }
        : { status: 302, headers: { location: `${app.url}/elsewhere` } }
    );

    const error = await thrown(() => client.listWaitingSessions());

    expect(error).toBeInstanceOf(AppUnreachableError);
    expect(app.requests.map((r) => r.path)).toEqual(['/api/sessions?waiting=1']);
  });

  it('says plainly that the app is not running when nothing listens', async () => {
    const down = new ReviewAppClient(await closedPortUrl());

    const error = await thrown(() => down.listWaitingSessions());

    expect(error).toBeInstanceOf(AppUnreachableError);
    expect(error.message).toMatch(
      /^The Israeli Bank Sync for YNAB app is not running at http:\/\/127\.0\.0\.1:\d+\./
    );
    expect(error.message).toContain('npm run app');
  });

  it('says the app did not answer in time', async () => {
    app.setHandler(() => ({ json: { waiting: [] }, delayMs: 500 }));
    const slow = new ReviewAppClient(app.url, { timeoutMs: 50 });

    const error = await thrown(() => slow.listWaitingSessions());

    expect(error).toBeInstanceOf(AppUnreachableError);
    expect(error.message).toContain('did not answer within');
  });
});

describe('proposalBody', () => {
  it('carries only the fields that are set, plus the marker; never a review status', () => {
    expect(proposalBody({}, { reason: 'r', confidence: 'medium' })).toEqual({
      agentProposal: { reason: 'r', confidence: 'medium' },
    });
    const all = proposalBody(
      { payeeName: 'P', categoryId: 'c', memo: 'm' },
      { reason: 'r', confidence: 'low' }
    );
    expect(Object.keys(all).sort()).toEqual(['agentProposal', 'categoryId', 'memo', 'payeeName']);
  });

  it('copies nothing else that rides on its inputs', () => {
    const smuggled = { memo: 'm', reviewStatus: 'approved' } as unknown as { memo: string };
    const meta = { reason: 'r', confidence: 'low', approve: true } as unknown as {
      reason: string;
      confidence: 'low';
    };
    expect(proposalBody(smuggled, meta)).toEqual({
      memo: 'm',
      agentProposal: { reason: 'r', confidence: 'low' },
    });
  });
});
