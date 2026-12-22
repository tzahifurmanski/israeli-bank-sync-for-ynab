// @vitest-environment node
/**
 * Meta-test (DECISIONS #170): no request fails without a record. Every exported route handler is
 * exactly the request guard and then `return observeRoute(request, '<its method> <its path>', …)`,
 * so nothing it does happens outside the wrapper; and no route builds an error answer by hand,
 * because only `errorResponse` and `refusal` leave the cause where the wrapper finds it.
 */
import { readFileSync } from 'node:fs';
import { dirname, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { APP_DIR, findRouteFiles } from './test-support/route-files';

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

const parse = (source: string): ts.SourceFile =>
  ts.createSourceFile('route.ts', source, ts.ScriptTarget.Latest, true);

/** An answer built here must be a success for sure: a status that is not written out may be any. */
function buildsAnErrorAnswer(node: ts.Node): boolean {
  const built =
    (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
    /^(?:Next)?Response(?:\.json)?$/.test(node.expression.getText());
  const init = built ? node.arguments?.[1] : undefined;
  if (init) {
    if (!ts.isObjectLiteralExpression(init)) return true;
    for (const property of init.properties) {
      const name = property.name?.getText();
      if (name === undefined) return true; // a spread
      if (name !== 'status') continue;
      if (!ts.isPropertyAssignment(property) || !(Number(property.initializer.getText()) < 400)) {
        return true;
      }
    }
  }
  return ts.forEachChild(node, (child) => buildsAnErrorAnswer(child) || undefined) ?? false;
}

/** What is wrong with the handlers of one route file, given the route its folder stands for. */
function problemsIn(source: string, route: string): string[] {
  const problems: string[] = [];
  let handlers = 0;
  for (const statement of parse(source).statements) {
    if (!ts.isFunctionDeclaration(statement) || !METHODS.has(statement.name?.text ?? '')) continue;
    handlers++;
    const method = statement.name?.text ?? '';
    const body = statement.body?.statements ?? [];
    const last = body[2];
    const call = last && ts.isReturnStatement(last) ? last.expression : undefined;
    if (
      body.length !== 3 ||
      !call ||
      !ts.isCallExpression(call) ||
      call.expression.getText() !== 'observeRoute'
    ) {
      problems.push(`${method} is not the guard and then observeRoute(...)`);
      continue;
    }
    const name = call.arguments[1];
    const expected = `${method} ${route}`;
    if (!name || !ts.isStringLiteral(name) || name.text !== expected) {
      problems.push(`${method} is observed under another name than '${expected}'`);
    }
  }
  if (handlers === 0) problems.push('no handler found');
  if (buildsAnErrorAnswer(parse(source))) {
    problems.push('an error answer is built by hand: use refusal() or errorResponse()');
  }
  return problems;
}

const files = findRouteFiles(APP_DIR);
const routeOf = (file: string): string =>
  `/${relative(APP_DIR, dirname(file)).split(sep).join('/')}`;

describe('every route handler is observed', () => {
  it('finds the routes', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it.each(files.map((file) => [routeOf(file), file]))('%s', (route, file) => {
    expect(problemsIn(readFileSync(file, 'utf-8'), route)).toEqual([]);
  });
});

describe('what the check refuses', () => {
  const guard = 'const rejected = requireSameOrigin(request); if (rejected) return rejected;';
  const handler = (body: string): string =>
    `export function POST(request: Request) { ${guard} ${body} }`;

  it.each([
    ['no wrapper', handler('return NextResponse.json({});')],
    ['work before the wrapper', handler("doIt(); return observeRoute(request, 'POST /api/x', f);")],
    ['another method', handler("return observeRoute(request, 'GET /api/x', f);")],
    ['another route', handler("return observeRoute(request, 'POST /api/y', f);")],
    [
      'an error answer built by hand',
      handler(
        "return observeRoute(request, 'POST /api/x', () => NextResponse.json({}, { status: 409 }));"
      ),
    ],
    [
      'an answer with a status from elsewhere',
      handler(
        "return observeRoute(request, 'POST /api/x', () => NextResponse.json({}, { status: r.status }));"
      ),
    ],
    [
      'an answer with a status in shorthand',
      handler("return observeRoute(request, 'POST /api/x', () => new Response('', { status }));"),
    ],
    ['no handler at all', 'export const runtime = "nodejs";'],
  ])('%s', (_name, source) => {
    expect(problemsIn(source, '/api/x')).toHaveLength(1);
  });

  it('accepts the guard and the wrapper', () => {
    expect(
      problemsIn(handler("return observeRoute(request, 'POST /api/x', f);"), '/api/x')
    ).toEqual([]);
  });
});
