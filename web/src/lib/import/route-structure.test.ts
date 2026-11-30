/**
 * Meta-test: where the import route's stages run is part of its structure (DECISIONS #135).
 *
 * The import route is a sequence, and its stages are modules under `web/src/lib/import/`. Three
 * of its rules are about WHERE a stage runs, which no stage can check about itself:
 *   1. The YNAB calls run inside the session lock (DECISIONS #32): `getYnabClient` and the
 *      two stages that call YNAB (`createNewRows`, `updatePendingRows`) are referenced only inside
 *      the callback of the handler's first `mutateSession(…)` call, which the handler awaits.
 *   2. The captures run after the session file is written: `captureImportOutcome` is referenced
 *      only in the handler, after that awaited call and outside every `mutateSession` callback.
 *   3. A stage gets YNAB, the session and the stores only from the route: no stage module imports
 *      `@/lib/ynab` or `@/lib/session-store`, constructs a `YnabClient` or references the lock or
 *      the client getter; only `captures.ts` reaches the capture stores, and no other stage
 *      reaches `captureImportOutcome`. So a test that mocks `@/lib/ynab` (or hands a stage a fake
 *      client) cannot reach the real YNAB through a stage.
 *
 * Read with the TypeScript compiler API, like `route-guard-coverage.test.ts`. Comments and
 * strings are not code. Textual limits: a name re-bound under another name is not followed.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import ts from 'typescript';
import { API_DIR, SRC_DIR, findRouteStageFiles } from '../test-support/route-files';

const ROUTE_FILE = join(API_DIR, 'sessions', '[id]', 'import', 'route.ts');

/** Referenced only inside the locked section's callback. */
const LOCKED = ['getYnabClient', 'createNewRows', 'updatePendingRows'];
/** Referenced only after the locked section's write. */
const AFTER_WRITE = ['captureImportOutcome'];

const parse = (source: string): ts.SourceFile =>
  ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

const within = (node: ts.Node, outer: ts.Node): boolean =>
  node.getStart() >= outer.getStart() && node.getEnd() <= outer.getEnd();

/** Every identifier named one of `names` that is a use, not an import or a declaration's name. */
function references(sf: ts.SourceFile, names: ReadonlySet<string>): ts.Identifier[] {
  const found: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && names.has(node.text)) {
      const parent = node.parent;
      const isImport =
        ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isExportSpecifier(parent);
      const isDeclarationName =
        (ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent)) &&
        parent.name === node;
      const isPropertyName = ts.isPropertyAccessExpression(parent) && parent.name === node;
      if (!isImport && !isDeclarationName && !isPropertyName) found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function callsNamed(root: ts.Node, name: string): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === name) found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

/** What is wrong with the import route's order, or `[]`. */
export function importOrderProblems(source: string): string[] {
  const sf = parse(source);
  const post = sf.statements.find(
    (s): s is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(s) && s.name?.text === 'POST' && s.body !== undefined
  );
  if (!post?.body) return ['has no POST function'];

  const mutateCalls = callsNamed(post.body, 'mutateSession');
  const locked = mutateCalls[0];
  if (!locked) return ['never calls mutateSession'];
  const callback = locked.arguments[1];
  if (!callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
    return ['its first mutateSession call has no inline callback'];
  }
  const problems: string[] = [];
  if (!ts.isAwaitExpression(locked.parent)) {
    problems.push('does not await its first mutateSession call');
  }

  for (const name of LOCKED) {
    const uses = references(sf, new Set([name]));
    if (uses.length === 0) problems.push(`never uses ${name}`);
    for (const use of uses) {
      if (!within(use, callback)) problems.push(`uses ${name} outside the session lock`);
    }
  }

  const callbacks = mutateCalls.flatMap((call) => call.arguments.slice(1));
  for (const name of AFTER_WRITE) {
    const uses = references(sf, new Set([name]));
    if (uses.length === 0) problems.push(`never uses ${name}`);
    for (const use of uses) {
      const early =
        !within(use, post.body) ||
        use.getStart() < locked.getEnd() ||
        callbacks.some((cb) => within(use, cb));
      if (early) problems.push(`uses ${name} before the session file is written`);
    }
  }
  return problems;
}

/** Names a stage module must never use, and the only stage file that may use the second set. */
const NEVER_IN_A_STAGE = new Set([
  'getYnabClient',
  'mutateSession',
  'loadSession',
  'writeSyncSession',
  'YnabClient',
]);
const CAPTURE_NAMES = new Set([
  'captureAliases',
  'captureDecisions',
  'captureIgnores',
  'captureWithNotices',
]);
const FORBIDDEN_MODULES = new Set(['@/lib/ynab', '@/lib/session-store']);
const CAPTURE_MODULES = new Set(['@/lib/payee-aliases-store', '@/lib/sync-decisions-store']);

/** What is wrong with one stage module's reach, or `[]`. `name` is its file name. */
export function stageReachProblems(name: string, source: string): string[] {
  const sf = parse(source);
  const problems: string[] = [];
  const isCaptures = name === 'captures.ts';
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const from = statement.moduleSpecifier.text;
    if (FORBIDDEN_MODULES.has(from)) problems.push(`imports ${from}`);
    if (CAPTURE_MODULES.has(from) && !isCaptures) problems.push(`imports ${from}`);
  }
  // A type-only `YnabClient` (`Pick<YnabClient, …>`) names the shape a stage is handed; any value
  // use (`new YnabClient(…)`) would build a client of its own.
  for (const use of references(sf, NEVER_IN_A_STAGE)) {
    if (use.text === 'YnabClient' && isTypePosition(use)) continue;
    problems.push(`uses ${use.text}`);
  }
  const notHere = isCaptures ? new Set<string>() : new Set([...CAPTURE_NAMES, ...AFTER_WRITE]);
  for (const use of references(sf, notHere)) problems.push(`uses ${use.text}`);
  return problems;
}

function isTypePosition(node: ts.Node): boolean {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isTypeNode(n)) return true;
    if (ts.isExpression(n) || ts.isStatement(n)) return false;
  }
  return false;
}

const GOOD_ROUTE = `
export async function POST(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;
  const outcome = await mutateSession(id, async (session) => {
    const ynabClient = getYnabClient();
    await createNewRows(ynabClient, session);
    await updatePendingRows(ynabClient, session);
    return fold(session);
  });
  // getYnabClient in a comment is not a use.
  await captureImportOutcome(outcome, Date.now());
  await mutateSession(id, (session) => { session.ledgerCaptured = true; });
}`;

describe('the order detector (importOrderProblems)', () => {
  it('passes the route shape the import keeps', () => {
    expect(importOrderProblems(GOOD_ROUTE)).toEqual([]);
  });

  it.each([
    [
      'a client taken before the lock',
      GOOD_ROUTE.replace('const outcome', 'const early = getYnabClient();\n  const outcome'),
      'uses getYnabClient outside the session lock',
    ],
    [
      'a YNAB stage after the lock',
      GOOD_ROUTE.replace(
        'await captureImportOutcome',
        'await updatePendingRows(c, s);\n  await captureImportOutcome'
      ),
      'uses updatePendingRows outside the session lock',
    ],
    [
      'a capture inside the locked section',
      GOOD_ROUTE.replace(
        'return fold(session);',
        'await captureImportOutcome(o, 1);\n    return fold(session);'
      ),
      'uses captureImportOutcome before the session file is written',
    ],
    [
      'a capture inside the second, small write',
      GOOD_ROUTE.replace('session.ledgerCaptured = true;', 'void captureImportOutcome(o, 1);'),
      'uses captureImportOutcome before the session file is written',
    ],
    [
      'a capture before the lock',
      GOOD_ROUTE.replace('const outcome', 'await captureImportOutcome(o, 1);\n  const outcome'),
      'uses captureImportOutcome before the session file is written',
    ],
    [
      'a locked section that is not awaited',
      GOOD_ROUTE.replace('const outcome = await mutateSession', 'const outcome = mutateSession'),
      'does not await its first mutateSession call',
    ],
    [
      'a stage passed by name to run elsewhere',
      GOOD_ROUTE.replace('const outcome', 'const run = createNewRows;\n  const outcome'),
      'uses createNewRows outside the session lock',
    ],
  ])('flags %s', (_name, source, problem) => {
    expect(importOrderProblems(source)).toContain(problem);
  });

  it('flags a route with no locked section, or a stage it never uses', () => {
    expect(importOrderProblems('export async function POST() {}')).toEqual([
      'never calls mutateSession',
    ]);
    expect(
      importOrderProblems(GOOD_ROUTE.replace('await createNewRows(ynabClient, session);', ''))
    ).toEqual(['never uses createNewRows']);
  });
});

describe('the reach detector (stageReachProblems)', () => {
  it('passes a stage handed its client, and the captures module reaching the stores', () => {
    const stage = `import type { YnabClient } from '@ynab-client';
      export async function createNewRows(client: Pick<YnabClient, 'createTransactions'>) {
        // mutateSession and getYnabClient in a comment are not uses.
        await client.createTransactions('b', []);
      }`;
    expect(stageReachProblems('create-rows.ts', stage)).toEqual([]);
    const captures = `import { captureAliases } from '@/lib/payee-aliases-store';
      export async function captureImportOutcome() { await captureAliases([], 0); }`;
    expect(stageReachProblems('captures.ts', captures)).toEqual([]);
  });

  it.each([
    ['the client getter', "import { getYnabClient } from '@/lib/ynab';", 'imports @/lib/ynab'],
    [
      'the lock',
      "import { mutateSession } from '@/lib/session-store';",
      'imports @/lib/session-store',
    ],
    ['a client of its own', 'const c = new YnabClient({ accessToken: t });', 'uses YnabClient'],
    [
      'a capture store',
      "import { captureIgnores } from '@/lib/sync-decisions-store';",
      'imports @/lib/sync-decisions-store',
    ],
    [
      'the captures, run from a stage',
      'await captureImportOutcome(o, 1);',
      'uses captureImportOutcome',
    ],
    ['a capture helper', 'await captureWithNotices(s, n, m, f);', 'uses captureWithNotices'],
  ])('flags a stage reaching %s', (_name, line, problem) => {
    expect(stageReachProblems('fold-results.ts', line)).toContain(problem);
  });
});

describe('the import route and its stages (DECISIONS #135)', () => {
  it('keeps the YNAB calls inside the lock and the captures after the write', () => {
    expect(importOrderProblems(readFileSync(ROUTE_FILE, 'utf-8'))).toEqual([]);
  });

  it('gives every stage YNAB, the session and the stores only through the route', () => {
    const files = findRouteStageFiles();
    expect(files.map((f) => basename(f))).toEqual(
      expect.arrayContaining(['captures.ts', 'create-rows.ts', 'update-rows.ts'])
    );
    const problems = files.flatMap((file) =>
      stageReachProblems(basename(file), readFileSync(file, 'utf-8')).map(
        (problem) => `${relative(SRC_DIR, file)} ${problem}`
      )
    );
    expect(problems).toEqual([]);
  });
});
