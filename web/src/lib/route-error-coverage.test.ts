/**
 * Meta-test: no API route echoes a raw error message or hand-rolls a 500.
 *
 * Same shape as route-guard-coverage.test.ts — walk the real `web/src/app/api` tree on
 * disk and inspect each route.ts's source text. Two rules:
 *  1. the `error instanceof Error ? error.message` idiom is forbidden — a raw message can
 *     carry a filesystem path, an id from the URL, an `op://` ref or an upstream response
 *     body; a catch-all uses `errorResponse()`, a stored per-row message `describeError()`;
 *  2. no route builds its own `status: 500` — the generic 500 has ONE producer,
 *     `errorResponse` in api-errors.ts, which logs the real error server-side and renders
 *     only the fallback text.
 *
 *  3. no exported handler reads its own request body (`.json()`, `.text()`, `.formData()`,
 *     `.arrayBuffer()`, `.blob()`) — a body goes through `parseJsonBody` /
 *     `parseJsonObjectBody` (api-errors.ts), so malformed JSON is the one 400 and a `null`
 *     body can't throw on the next property read. The request parameter is found
 *     with the TypeScript compiler API (the first parameter of an exported GET/POST/…), so its
 *     name does not matter;
 *  4. no caught value becomes response text: `x.message`/`x['message']`/`x.stack`/`x.toString()`,
 *     `String(x)`, `` `${x}` ``, `JSON.stringify(x)` or `'' + x`, for `error`/`err`/`e` and any
 *     `catch (x)` / `.catch((x) => …)` binding. The allowed idioms (what routes use today) are
 *     `errorResponse(error, …)`, `describeError(error)`, `logEvent(…, { error: err, code })` (the log
 *     helper, which redacts; `console.error(…, err)` before DECISIONS #125), `instanceof`,
 *     and typed fields (`error.jobId`). A deliberate user-facing text comes from a fixed string
 *     chosen by the error's TYPE (`ApiError`, `otpFailureResponse`), never from the message.
 *
 * Rules 1, 2 and 4 also hold for a route's stage modules (`ROUTE_STAGE_DIRS`, today the import
 * route's `web/src/lib/import/`, DECISIONS #135): code moved out of a route keeps the route's
 * rules, and every `@/lib/…/…` module a route imports from a subdirectory must be one of them, so
 * a stage cannot move somewhere this walk does not read.
 *
 * The rules are syntactic and say so. NOT detected: a helper in another file that reads
 * `.message` of the error it is handed; an alias (`const m = error; m.message`) or a
 * destructure (`const { message } = error`); the request passed to, or re-bound for, another
 * function that reads its body; a `const status = 500` indirection (rule 2 is textual). The
 * code-review checklist covers the rest. `POST /api/sync` renders `SyncAlreadyRunningError` as
 * an `ApiError(409, <fixed text>, { jobId })` through `errorResponse`, so it needs no
 * carve-out.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { API_DIR, SRC_DIR, findRouteFiles, findRouteStageFiles } from './test-support/route-files';

const RAW_MESSAGE = /error instanceof Error\s*\?\s*error\.message/;
const RAW_500 = /status:\s*500\b/;

const parse = (source: string): ts.SourceFile =>
  ts.createSourceFile('route.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

/** Strip parentheses, `as T`, `<T>x` and `x!` so `(boom as Error)!` reads as `boom`. */
function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

const isNamed = (node: ts.Expression, names: ReadonlySet<string>): boolean => {
  const inner = unwrap(node);
  return ts.isIdentifier(inner) && names.has(inner.text);
};

/** The conventional names plus every `catch (x)` binding and `.catch((x) => …)` parameter. */
function caughtNames(file: ts.SourceFile): Set<string> {
  const names = new Set(['error', 'err', 'e']);
  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node) && node.variableDeclaration) {
      if (ts.isIdentifier(node.variableDeclaration.name)) {
        names.add(node.variableDeclaration.name.text);
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'catch'
    ) {
      const callback = node.arguments[0];
      const first =
        callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
          ? callback.parameters[0]
          : undefined;
      if (first && ts.isIdentifier(first.name)) names.add(first.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return names;
}

/**
 * The first place a CAUGHT value is turned into text a response could carry: `x.message`,
 * `x['message']`, `x.stack`, `x.toString()`, `String(x)`, `` `${x}` ``, `JSON.stringify(x)`,
 * or `'' + x`. "Caught value" = the conventional names (`error`, `err`, `e`, in any scope) plus
 * every `catch (x)` binding and `.catch((x) => …)` parameter in the file. Passing the value to
 * `errorResponse()`, `describeError()`, `console.error()` or an `instanceof` check, reading a
 * typed field (`error.jobId`, `error.kind`), and `a.error.message` of a stored object are fine.
 * Returns the offending source text, or null. NOT detected: a helper in another file that reads
 * `.message` of the value it is handed, a re-bound alias (`const m = boom; m.message`) and a
 * destructure (`const { message } = boom`).
 */
export function caughtMessageRead(source: string): string | null {
  const file = parse(source);
  const names = caughtNames(file);
  const LEAKY_PROPS = new Set(['message', 'stack', 'toString']);
  let found: string | null = null;
  const hit = (node: ts.Node): void => {
    found ??= node.getText(file);
  };
  const visit = (node: ts.Node): void => {
    if (found !== null) return;
    if (ts.isPropertyAccessExpression(node) && isNamed(node.expression, names)) {
      if (LEAKY_PROPS.has(node.name.text)) return hit(node);
    }
    if (
      ts.isElementAccessExpression(node) &&
      isNamed(node.expression, names) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      LEAKY_PROPS.has(node.argumentExpression.text)
    ) {
      return hit(node);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(file);
      const arg = node.arguments[0];
      if ((callee === 'String' || callee === 'JSON.stringify') && arg && isNamed(arg, names)) {
        return hit(node);
      }
    }
    if (ts.isTemplateSpan(node) && isNamed(node.expression, names)) return hit(node.parent);
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      (isNamed(node.left, names) || isNamed(node.right, names))
    ) {
      return hit(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const BODY_READERS = new Set(['json', 'text', 'formData', 'arrayBuffer', 'blob']);
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/**
 * The first place an exported route handler reads its own request body (`.json()`, `.text()`,
 * `.formData()`, `.arrayBuffer()`, `.blob()`, also on `.clone()`), whatever the first parameter
 * is named. The handler is found structurally — an exported function/const named GET, POST, … —
 * and its first parameter's name is taken from the AST, so `req`/`r` are covered while
 * `NextResponse.json()` and a fetch `res.json()` are not. NOT detected: the request passed to
 * another function that reads it, or re-bound (`const r = request; await r.json()`).
 */
export function requestBodyRead(source: string): string | null {
  const file = parse(source);
  const isExported = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
  const handlers: ts.SignatureDeclaration[] = [];
  for (const statement of file.statements) {
    if (ts.isFunctionDeclaration(statement) && isExported(statement)) {
      if (statement.name && HTTP_METHODS.has(statement.name.text)) handlers.push(statement);
    } else if (ts.isVariableStatement(statement) && isExported(statement)) {
      for (const decl of statement.declarationList.declarations) {
        const init = decl.initializer;
        if (
          ts.isIdentifier(decl.name) &&
          HTTP_METHODS.has(decl.name.text) &&
          init &&
          (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
        ) {
          handlers.push(init);
        }
      }
    }
  }
  for (const handler of handlers) {
    const first = handler.parameters[0];
    if (!first || !ts.isIdentifier(first.name)) continue;
    const names = new Set([first.name.text]);
    let found: string | null = null;
    const visit = (node: ts.Node): void => {
      if (found !== null) return;
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        BODY_READERS.has(node.expression.name.text)
      ) {
        let target = unwrap(node.expression.expression);
        // `request.clone().json()`: look through the clone.
        if (
          ts.isCallExpression(target) &&
          ts.isPropertyAccessExpression(target.expression) &&
          target.expression.name.text === 'clone'
        ) {
          target = unwrap(target.expression.expression);
        }
        if (isNamed(target, names)) {
          found = node.getText(file);
          return;
        }
      }
      ts.forEachChild(node, visit);
    };
    if ('body' in handler && handler.body) visit(handler.body);
    if (found !== null) return found;
  }
  return null;
}

/**
 * The `@/lib/…` modules `source` imports from a SUBDIRECTORY of `web/src/lib` (`@/lib/import/x`,
 * not `@/lib/api-errors`), as paths under `web/src` without an extension. A route's stages live
 * in such a subdirectory; a plain `web/src/lib` module is shared, not a stage.
 */
export function libSubdirImports(source: string): string[] {
  const file = parse(source);
  const found: string[] = [];
  for (const statement of file.statements) {
    if (
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const match = /^@\/lib\/([^/]+\/.+)$/.exec(statement.moduleSpecifier.text);
      if (match) found.push(`lib/${match[1]}`);
    }
  }
  return found;
}

const routeFiles = findRouteFiles(API_DIR);
const stageFiles = findRouteStageFiles();

const inCatch = (statement: string): string =>
  `export async function POST(request: Request) {\n  try { await x(); } catch (boom) {\n    ${statement}\n  }\n}`;

describe('the caught-value detector (caughtMessageRead)', () => {
  it.each([
    ['.message', 'const m = boom.message;'],
    ['optional chaining', 'const m = boom?.message;'],
    ['spaced', 'const m = boom . message;'],
    ['a cast', 'const m = (boom as Error).message;'],
    ['a non-null cast', 'const m = (boom as Error)!.message;'],
    ['into a response', 'return NextResponse.json({ error: boom.message });'],
    ["['message']", "const m = boom['message'];"],
    ['["message"]', 'const m = boom["message"];'],
    ['String()', 'const m = String(boom);'],
    ['String() of a cast', 'const m = String(boom as Error);'],
    ['a template literal', 'const m = `failed: ${boom}`;'],
    ['JSON.stringify()', 'const m = JSON.stringify(boom);'],
    ['concatenation (value last)', "const m = 'x' + boom;"],
    ['concatenation (value first)', "const m = boom + '';"],
    ['.stack', 'const m = boom.stack;'],
    ['.toString()', 'const m = boom.toString();'],
  ])('flags a caught binding read through %s', (_name, statement) => {
    expect(caughtMessageRead(inCatch(statement))).not.toBeNull();
  });

  it('flags a promise .catch callback parameter too', () => {
    expect(
      caughtMessageRead('export async function GET() { await x().catch((oops) => oops.message); }')
    ).not.toBeNull();
  });

  it('flags the conventional names even outside a catch clause', () => {
    expect(caughtMessageRead('return NextResponse.json({ error: error.message });')).not.toBeNull();
  });

  it.each([
    ['errorResponse()', "return errorResponse(boom, 'Failed');"],
    ['describeError()', 'errors.push({ error: describeError(boom) });'],
    ['console.error()', "console.error('[x] failed:', boom);"],
    ['logEvent() with the error', "logEvent('server.uncaught', { msg: 'x', error: boom, code });"],
    ['instanceof', 'if (boom instanceof ApiError) return null;'],
    ['a typed field', 'return jobs.get(boom.jobId);'],
    ['a cause', "throw new Error('wrapped', { cause: boom });"],
    ['a stored job error', 'const m = redact(a.error.message);'],
    ['an unrelated message field', 'const m = result.message;'],
    ['a look-alike identifier', 'const errorMessage = 1;'],
  ])('allows %s', (_name, statement) => {
    expect(caughtMessageRead(inCatch(statement))).toBeNull();
  });
});

describe('the request-body detector (requestBodyRead)', () => {
  const handler = (param: string, statement: string): string =>
    `export async function POST(${param}: Request) {\n  ${statement}\n}`;

  it.each(['json', 'text', 'formData', 'arrayBuffer', 'blob'])(
    'flags .%s() on the handler parameter, whatever it is named',
    (method) => {
      for (const name of ['request', 'req', 'r']) {
        expect(
          requestBodyRead(handler(name, `const b = await ${name}.${method}();`))
        ).not.toBeNull();
      }
    }
  );

  it('flags a cloned request, an arrow-function handler and a typed second parameter', () => {
    expect(requestBodyRead(handler('req', 'await req.clone().json();'))).not.toBeNull();
    expect(
      requestBodyRead('export const POST = async (req: Request) => { await req.text(); };')
    ).not.toBeNull();
    expect(
      requestBodyRead(
        'export async function POST(r: Request, { params }: { params: P }) { await r.json(); }'
      )
    ).not.toBeNull();
  });

  it('does not flag NextResponse.json, a fetch response, or a non-handler function', () => {
    expect(requestBodyRead(handler('req', 'return NextResponse.json({ a: 1 });'))).toBeNull();
    expect(
      requestBodyRead(handler('req', 'const res = await fetch(u); return res.json();'))
    ).toBeNull();
    expect(requestBodyRead('async function helper(req: Request) { await req.json(); }')).toBeNull();
    expect(requestBodyRead(handler('req', 'const url = new URL(req.url);'))).toBeNull();
  });
});

describe('every API route goes through api-errors.ts for its error text', () => {
  it('found route.ts files under web/src/app/api (sanity-check the walk itself)', () => {
    expect(routeFiles.length).toBeGreaterThan(0);
  });

  for (const file of routeFiles) {
    const source = readFileSync(file, 'utf-8');

    it(`${file} never echoes a raw error message`, () => {
      if (RAW_MESSAGE.test(source)) {
        throw new Error(
          `${file} renders \`error.message\` — use errorResponse() for a catch-all and ` +
            `describeError() for a stored per-row message (both in web/src/lib/api-errors.ts).`
        );
      }
    });

    it(`${file} never reads the request body itself`, () => {
      const read = requestBodyRead(source);
      if (read !== null) {
        throw new Error(
          `${file} reads the request body itself (${read}) — use parseJsonBody()/parseJsonObjectBody() from ` +
            `web/src/lib/api-errors.ts so malformed JSON is the shared 400 and a null body ` +
            `cannot throw on the next property read.`
        );
      }
    });

    it(`${file} never turns a caught error into response text`, () => {
      const line = caughtMessageRead(source);
      if (line !== null) {
        throw new Error(
          `${file} turns a caught value into text (${line.trim()}) — a response text comes ` +
            `from a fixed string chosen by the error's type (ApiError, otpFailureResponse), or ` +
            `errorResponse() for a catch-all.`
        );
      }
    });

    it(`${file} never hand-rolls a 500 response`, () => {
      if (RAW_500.test(source)) {
        throw new Error(
          `${file} builds its own 500 — return errorResponse(error, '<fallback>') instead, ` +
            `so the real error is logged server-side and only the fallback text is sent.`
        );
      }
    });
  }
});

describe('the stage-import finder (libSubdirImports)', () => {
  it('lists a module in a subdirectory of web/src/lib, and nothing else', () => {
    const source = [
      "import { a } from '@/lib/import/create-rows';",
      "import type { B } from '@/lib/import/deeper/fold';",
      "export { c } from '@/lib/import/progress';",
      "import { errorResponse } from '@/lib/api-errors';",
      "import { x } from '@sync/types';",
      "const s = '@/lib/import/in-a-string';",
    ].join('\n');
    expect(libSubdirImports(source)).toEqual([
      'lib/import/create-rows',
      'lib/import/deeper/fold',
      'lib/import/progress',
    ]);
  });
});

describe("a route's stage modules keep the route's error rules (DECISIONS #135)", () => {
  it('found the stage modules (sanity-check the walk itself)', () => {
    expect(stageFiles.length).toBeGreaterThanOrEqual(6);
  });

  it('every stage module a route imports is one this suite reads', () => {
    const walked = new Set(stageFiles.map((file) => relative(SRC_DIR, file)));
    const outside = routeFiles.flatMap((route) =>
      libSubdirImports(readFileSync(route, 'utf-8'))
        .filter((spec) => !['.ts', '.tsx'].some((ext) => walked.has(`${spec}${ext}`)))
        .map((spec) => `${relative(SRC_DIR, route)} imports @/${spec}`)
    );
    expect(outside).toEqual([]);
    // The import route is split into stages today, so the check above is not vacuous.
    const importRoute = join(API_DIR, 'sessions', '[id]', 'import', 'route.ts');
    expect(existsSync(importRoute)).toBe(true);
    expect(libSubdirImports(readFileSync(importRoute, 'utf-8')).length).toBeGreaterThan(0);
  });

  for (const file of stageFiles) {
    const source = readFileSync(file, 'utf-8');

    it(`${file} never echoes a raw error message`, () => {
      expect(RAW_MESSAGE.test(source)).toBe(false);
    });

    it(`${file} never turns a caught error into text`, () => {
      const line = caughtMessageRead(source);
      if (line !== null) {
        throw new Error(
          `${file} turns a caught value into text (${line.trim()}) — a per-row error uses ` +
            `describeError(), a record logEvent(…, { error, code }), and the answer's text is fixed.`
        );
      }
    });

    it(`${file} never hand-rolls a 500 response`, () => {
      expect(RAW_500.test(source)).toBe(false);
    });
  }
});
