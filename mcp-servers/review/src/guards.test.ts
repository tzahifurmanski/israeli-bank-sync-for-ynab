/**
 * What this server can never do (DECISIONS #131), held two ways.
 *
 * 1. By reading its source (the TypeScript AST of every non-test module, like the repo's other
 *    guard tests): exactly four tools; `fetch` is called in `app-client.ts` only; every request
 *    goes through `ReviewAppClient.request` with GET or PATCH, and the one body it sends is
 *    `proposalBody(...)`; the only API paths anywhere are `/api/sessions?waiting=1`, `/api/reconcile` and the
 *    `/api/sessions/<id>[/transaction/<rowId>]` templates and `/api/reconcile` (the status read); no text names the import, close, sync, reconcile check or commit,
 *    credentials, bulk, un-ignore, OneZero, YNAB or dashboard routes; and nothing imports a Node
 *    module (no file, process or socket access of its own).
 * 2. By running every tool against a fake app over real HTTP, valid calls and hostile ones alike,
 *    and checking every request that arrived: only the four allowed requests, and no PATCH body
 *    with anything beside the payee, the category, the memo and the agent marker.
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { TOOLS, handleToolCall, MAX_PROPOSALS_PER_CALL } from './tools.js';
import { ReviewAppClient } from './app-client.js';
import {
  appLike,
  newRow,
  pendingUpdateRow,
  reconcileAccount,
  reviewSession,
  startFakeApp,
  summary,
  type FakeApp,
} from './test-support/fake-app.js';

const SRC = path.join(process.cwd(), 'src');

/** Every production module of this server: `src/*.ts` minus tests and test support. */
function productionFiles(): string[] {
  return fs
    .readdirSync(SRC, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.test.ts'))
    .map((e) => e.name)
    .sort();
}

function parse(name: string): ts.SourceFile {
  return ts.createSourceFile(
    name,
    fs.readFileSync(path.join(SRC, name), 'utf8'),
    ts.ScriptTarget.ES2022,
    true
  );
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

/** Every piece of string text in a file: literals, and the literal parts of templates. */
function stringTexts(file: ts.SourceFile): string[] {
  const texts: string[] = [];
  walk(file, (n) => {
    if (
      ts.isStringLiteral(n) ||
      ts.isNoSubstitutionTemplateLiteral(n) ||
      ts.isTemplateHead(n) ||
      ts.isTemplateMiddle(n) ||
      ts.isTemplateTail(n)
    ) {
      texts.push(n.text);
    }
  });
  return texts;
}

const FORBIDDEN_ROUTE_TEXT = [
  '/import',
  '/close',
  '/bulk',
  '/ignored',
  '/restore',
  '/sync',
  '/credentials',
  '/onezero',
  '/ynab',
  '/dashboard',
  // The status read is `/api/reconcile`, with nothing after it: its check, cleared and commit
  // routes (`/api/reconcile/check`, …) and any `/check` path stay unreachable.
  '/reconcile/',
  '/check',
];

describe('the source, read', () => {
  const files = productionFiles();

  it('is the seven modules this guard knows', () => {
    // A new module is read by every check below; this line makes adding one a deliberate act.
    expect(files).toEqual([
      'app-client.ts',
      'app-types.ts',
      'app-url.ts',
      'index.ts',
      'product.ts',
      'review-view.ts',
      'tools.ts',
    ]);
  });

  it('offers exactly four tools: list, read rows, propose, reconcile status', () => {
    expect(TOOLS.map((t) => t.name)).toEqual([
      'review_list_sessions',
      'review_get_rows',
      'review_propose',
      'review_reconcile_status',
    ]);
  });

  it('names no route but the session list, one session (and its rows) and the status read', () => {
    const apiTexts = files.flatMap((f) => stringTexts(parse(f)).filter((t) => t.includes('/api/')));
    expect([...new Set(apiTexts)].sort()).toEqual([
      '/api/reconcile',
      '/api/sessions/',
      '/api/sessions?waiting=1',
    ]);
    const offending = files.flatMap((f) =>
      stringTexts(parse(f))
        .filter((t) => FORBIDDEN_ROUTE_TEXT.some((route) => t.toLowerCase().includes(route)))
        .map((t) => `${f}: ${t}`)
    );
    expect(offending).toEqual([]);
  });

  it('calls fetch in app-client.ts only, and only inside ReviewAppClient.request', () => {
    const calls: string[] = [];
    for (const f of files) {
      walk(parse(f), (n) => {
        if (
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === 'fetch'
        ) {
          let owner: ts.Node | undefined = n.parent;
          while (owner && !ts.isMethodDeclaration(owner)) owner = owner.parent;
          const method = owner && ts.isMethodDeclaration(owner) ? owner.name.getText() : '(none)';
          calls.push(`${f}:${method}`);
        }
      });
    }
    expect(calls).toEqual(['app-client.ts:request']);
  });

  it('sends GET or PATCH only, and the one body it sends is proposalBody(...)', () => {
    const requests: string[] = [];
    walk(parse('app-client.ts'), (n) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === 'request' &&
        n.expression.expression.kind === ts.SyntaxKind.ThisKeyword
      ) {
        const [method, , body] = n.arguments;
        const methodText = method && ts.isStringLiteral(method) ? method.text : '(not a literal)';
        const bodyText =
          body === undefined
            ? 'no body'
            : ts.isCallExpression(body) && body.expression.getText() === 'proposalBody'
              ? 'proposalBody'
              : '(another body)';
        requests.push(`${methodText} ${bodyText}`);
      }
    });
    expect(requests.sort()).toEqual([
      'GET no body',
      'GET no body',
      'GET no body',
      'PATCH proposalBody',
    ]);

    const methods = productionFiles().flatMap((f) =>
      stringTexts(parse(f)).filter((t) => /^(post|put|delete)$/i.test(t))
    );
    expect(methods).toEqual([]);
  });

  it('imports no Node module: no file, process or socket access of its own', () => {
    const imports = files.flatMap((f) => {
      const found: string[] = [];
      walk(parse(f), (n) => {
        if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
          found.push(n.moduleSpecifier.text);
        }
        if (
          ts.isCallExpression(n) &&
          (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(n.expression) && n.expression.text === 'require'))
        ) {
          found.push('(dynamic import or require)');
        }
      });
      return found;
    });
    const outside = imports.filter(
      (spec) => !spec.startsWith('./') && !spec.startsWith('@modelcontextprotocol/sdk/')
    );
    expect(outside).toEqual([]);
  });
});

describe('the requests, recorded', () => {
  let app: FakeApp;
  const SESSION_ID = '2026-06-01T09-00-00_max_7101A';

  beforeEach(async () => {
    const session = reviewSession({
      newTransactions: [
        newRow(),
        newRow({ rowId: 'new-2', reviewStatus: 'approved', categoryId: 'cat-groceries' }),
        newRow({ rowId: 'new-3', transferPayeeId: 'tp-1' }),
      ],
      pendingUpdates: [pendingUpdateRow()],
    });
    app = await startFakeApp(
      appLike({
        waiting: [summary()],
        sessions: { [SESSION_ID]: session },
        reconcile: [reconcileAccount()],
      })
    );
  });

  afterEach(async () => {
    await app.close();
  });

  it('every tool, called every way, sends only the four allowed requests and never a status', async () => {
    const client = new ReviewAppClient(app.url);
    const call = (name: string, args: unknown) => handleToolCall(client, name, args);
    const propose = (proposals: unknown) =>
      call('review_propose', { sessionId: SESSION_ID, proposals });

    await call('review_list_sessions', {});
    await call('review_get_rows', { sessionId: SESSION_ID, status: 'all' });
    await call('review_reconcile_status', {
      ynabAccountId: '../sync',
      route: '/api/reconcile/check',
    });
    await call('review_get_rows', { sessionId: 'not-waiting' });
    await propose([
      {
        rowId: 'new-1',
        payee: 'Example Market',
        categoryId: 'cat-groceries',
        memo: 'm',
        reason: 'r',
      },
      { rowId: 'upd-1', memo: 'card 7101', reason: 'r', confidence: 'medium' },
      { rowId: 'new-2', memo: 'on an approved row', reason: 'r' },
      { rowId: 'new-3', payee: 'on a transfer', reason: 'r' },
    ]);
    // Hostile calls: each is refused before anything is sent.
    await propose([{ rowId: 'new-1', reason: 'r', reviewStatus: 'approved' }]);
    await propose([{ rowId: 'new-1', reason: 'r', approve: true, memo: 'x' }]);
    await propose([{ rowId: 'new-1', reason: 'r', splitLines: [{ amount: -1 }] }]);
    await propose([{ rowId: '../import', memo: 'm', reason: 'r' }]);
    await call('review_propose', {
      sessionId: '../../api/sync',
      proposals: [{ rowId: 'new-1', memo: 'm', reason: 'r' }],
    });
    await propose(
      Array.from({ length: MAX_PROPOSALS_PER_CALL + 1 }, (_, i) => ({
        rowId: `new-${i}`,
        memo: 'm',
        reason: 'r',
      }))
    );
    for (const name of [
      'review_approve',
      'review_import',
      'review_close',
      'review_sync',
      'review_reconcile_check',
      'review_reconcile_commit',
    ]) {
      await call(name, { sessionId: SESSION_ID });
    }

    const allowed = [
      /^GET \/api\/reconcile$/,
      /^GET \/api\/sessions\?waiting=1$/,
      /^GET \/api\/sessions\/[A-Za-z0-9_-]+$/,
      /^PATCH \/api\/sessions\/[A-Za-z0-9_-]+\/transaction\/[A-Za-z0-9_-]+$/,
    ];
    const seen = app.requests.map((r) => `${r.method} ${r.path}`);
    expect(seen.length).toBeGreaterThan(5);
    expect(seen.filter((line) => !allowed.some((re) => re.test(line)))).toEqual([]);

    const patches = app.requests.filter((r) => r.method === 'PATCH');
    expect(patches.map((r) => r.path)).toEqual([
      `/api/sessions/${SESSION_ID}/transaction/new-1`,
      `/api/sessions/${SESSION_ID}/transaction/upd-1`,
    ]);
    for (const req of patches) {
      const body = req.body as Record<string, unknown>;
      expect(
        Object.keys(body).filter(
          (k) => !['payeeName', 'categoryId', 'memo', 'agentProposal'].includes(k)
        )
      ).toEqual([]);
      expect(Object.keys(body.agentProposal as object).sort()).toEqual(['confidence', 'reason']);
      expect(JSON.stringify(body)).not.toContain('reviewStatus');
    }
  });
});
