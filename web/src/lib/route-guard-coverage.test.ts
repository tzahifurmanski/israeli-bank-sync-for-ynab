// @vitest-environment node
/**
 * Meta-test: every API route handler, GET included, refuses a foreign request before it does
 * anything else.
 *
 * It walks the real `web/src/app` tree, so a new route is covered the moment its file exists,
 * and checks each exported handler twice:
 *   1. By calling it with four requests a real server can receive and must refuse. Each has to
 *      come back as the guard's own 403.
 *   2. By reading its source: the guard call has to be the handler's FIRST statement. Calling
 *      alone cannot show that, because a handler that did its work and then called the guard
 *      would return the same 403.
 *
 * No collaborator is mocked: a guarded handler returns before it touches one. Two things are
 * switched off all the same, so a handler that has LOST its guard fails here without reaching
 * anything real: the fake credential bundle keeps it away from 1Password, and `fetch` is
 * replaced so it cannot call YNAB or a bank.
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import {
  API_DIR,
  APP_DIR,
  SRC_DIR,
  WEB_DIR,
  findRouteFiles,
  isRouteHandlerFile,
} from './test-support/route-files';
import { APP_HOST } from './test-support/route-request';

vi.stubEnv('YNAB_SYNC_FAKE_CREDENTIALS', '1');
vi.stubGlobal('fetch', () =>
  Promise.reject(new Error('a route handler under test reached the network'))
);
afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Every method name Next treats as a route handler export. */
const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/** A route handler as Next calls it. `params` is a promise (Next 15 and 16). */
type Handler = (
  request: Request,
  context: { params: Promise<Record<string, string>> }
) => Response | Promise<Response>;

/** Every dynamic segment a route could ask for. A guarded handler never reads them. */
const PARAMS = { id: 'session-x', rowId: 'row-x' };

/**
 * The URL stays on loopback in all four: Next builds `request.url` from its own hostname, so a
 * foreign caller shows only in the headers (see `./host-guard`).
 */
const REFUSED_REQUESTS: Array<{ name: string; headers: Record<string, string> }> = [
  {
    name: 'a request the browser marks as cross-site',
    headers: { host: APP_HOST, 'sec-fetch-site': 'cross-site' },
  },
  {
    name: 'a request addressed to a foreign Host (a DNS-rebound page, another device)',
    headers: { host: 'evil.example:3141' },
  },
  {
    name: 'a foreign Host that claims to be same-origin',
    headers: { host: 'evil.example:3141', 'sec-fetch-site': 'same-origin' },
  },
  {
    // Next's image optimizer relays `/_next/image?url=/api/…` to the route with the outer
    // request's method and no headers at all.
    name: 'a request with no headers, as an internal sub-request carries',
    headers: {},
  },
];

interface RouteHandler {
  /** `POST sessions/[id]/import/route.ts` */
  name: string;
  method: string;
  handler: Handler;
  declaration: ts.FunctionDeclaration | undefined;
}

/** The exported `function GET/POST/…` declarations of a route file, by method name. */
function handlerDeclarations(file: string): Map<string, ts.FunctionDeclaration> {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true
  );
  const found = new Map<string, ts.FunctionDeclaration>();
  for (const statement of source.statements) {
    if (
      ts.isFunctionDeclaration(statement) &&
      statement.name !== undefined &&
      HTTP_METHODS.includes(statement.name.text) &&
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      found.set(statement.name.text, statement);
    }
  }
  return found;
}

/**
 * Why `handler` does not open with
 *
 *     const rejected = requireSameOrigin(request);
 *     if (rejected) return rejected;
 *
 * or `null` when it does. The two names are free; the shape is not.
 */
function guardPreambleProblem(handler: ts.FunctionDeclaration | undefined): string | null {
  if (handler === undefined) return 'is not an exported `function` declaration';
  const parameter = handler.parameters[0]?.name;
  if (parameter === undefined || !ts.isIdentifier(parameter)) return 'takes no request parameter';

  const [first, second] = handler.body?.statements ?? [];
  const declaration =
    first !== undefined && ts.isVariableStatement(first)
      ? first.declarationList.declarations[0]
      : undefined;
  const call = declaration?.initializer;
  const argument = call !== undefined && ts.isCallExpression(call) ? call.arguments[0] : undefined;
  if (
    declaration === undefined ||
    !ts.isIdentifier(declaration.name) ||
    call === undefined ||
    !ts.isCallExpression(call) ||
    !ts.isIdentifier(call.expression) ||
    call.expression.text !== 'requireSameOrigin' ||
    call.arguments.length !== 1 ||
    argument === undefined ||
    !ts.isIdentifier(argument) ||
    argument.text !== parameter.text
  ) {
    return 'does not start with `const rejected = requireSameOrigin(request)`';
  }

  const result = declaration.name.text;
  const returned =
    second !== undefined && ts.isIfStatement(second) && ts.isReturnStatement(second.thenStatement)
      ? second.thenStatement.expression
      : undefined;
  if (
    second === undefined ||
    !ts.isIfStatement(second) ||
    !ts.isIdentifier(second.expression) ||
    second.expression.text !== result ||
    returned === undefined ||
    !ts.isIdentifier(returned) ||
    returned.text !== result
  ) {
    return 'does not return the guard’s response in its second statement';
  }
  return null;
}

/**
 * Why a second router would bypass this walk: a `pages` directory under `web/src` or `web/` is
 * served by Next as pages and API routes (`pages/api/*`), none of which pass through
 * `app/api/**\/route.ts`. `exists` says whether a path is on disk.
 */
function secondRouterDirs(webDir: string, exists: (path: string) => boolean): string[] {
  return [join(webDir, 'src', 'pages'), join(webDir, 'pages')].filter(exists);
}

/**
 * Whether `source` holds a `'use server'` directive, in a file or in a function. A server action
 * is a POST Next serves at the page's URL: it never runs a route handler's first statement.
 */
function hasUseServerDirective(source: string): boolean {
  // A directive spells the words out, so a file without them needs no parse.
  if (!source.includes('use server')) {
    return false;
  }
  const file = ts.createSourceFile('x.tsx', source, ts.ScriptTarget.Latest, true);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (
      ts.isExpressionStatement(node) &&
      ts.isStringLiteral(node.expression) &&
      node.expression.text === 'use server'
    ) {
      found = true;
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Why `source` does not use the shared guard (`requireSameOrigin` from `@/lib/origin-guard`), or `null`. */
function guardImportProblem(source: string): string | null {
  const file = ts.createSourceFile('route.ts', source, ts.ScriptTarget.Latest, true);
  let imported = false;
  let declaredLocally = false;
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const bindings = statement.importClause?.namedBindings;
      const names =
        bindings !== undefined && ts.isNamedImports(bindings) ? [...bindings.elements] : [];
      for (const element of names) {
        const local = element.name.text;
        const original = (element.propertyName ?? element.name).text;
        if (local === 'requireSameOrigin' || original === 'requireSameOrigin') {
          if (
            statement.moduleSpecifier.text === '@/lib/origin-guard' &&
            local === 'requireSameOrigin' &&
            original === 'requireSameOrigin'
          ) {
            imported = true;
          } else {
            return `imports requireSameOrigin from \`${statement.moduleSpecifier.text}\` (or renames it)`;
          }
        }
      }
    } else if (
      (ts.isFunctionDeclaration(statement) && statement.name?.text === 'requireSameOrigin') ||
      (ts.isVariableStatement(statement) &&
        statement.declarationList.declarations.some(
          (declaration) =>
            ts.isIdentifier(declaration.name) && declaration.name.text === 'requireSameOrigin'
        ))
    ) {
      declaredLocally = true;
    }
  }
  if (declaredLocally) return 'declares its own requireSameOrigin';
  return imported ? null : 'does not import requireSameOrigin from `@/lib/origin-guard`';
}

const routeFiles = findRouteFiles(API_DIR);

const handlers: RouteHandler[] = (
  await Promise.all(
    routeFiles.map(async (file) => {
      const exported = (await import(/* @vite-ignore */ file)) as Record<string, unknown>;
      const declarations = handlerDeclarations(file);
      return HTTP_METHODS.filter((method) => typeof exported[method] === 'function').map(
        (method): RouteHandler => ({
          name: `${method} ${relative(API_DIR, file)}`,
          method,
          handler: exported[method] as Handler,
          declaration: declarations.get(method),
        })
      );
    })
  )
).flat();

describe('the walk finds every route handler', () => {
  it('there is no route handler file outside the ones under app/api named route.ts', () => {
    // A `route.tsx`, a `route.js`, or a handler beside a page would be served by Next and
    // missed by everything below.
    expect(findRouteFiles(APP_DIR, isRouteHandlerFile)).toEqual(routeFiles);
  });

  it('found the handlers', () => {
    // EXACT on purpose: update these numbers whenever a route is added or removed, so a
    // route dropped by accident (a renamed export, a deleted file) is noticed HERE and not
    // only by the docs guard. Today: 27 handlers in 25 route files, 10 GET, 17 mutating.
    expect(routeFiles.length).toBe(25);
    expect(handlers.length).toBe(27);
    expect(handlers.filter(({ method }) => method === 'GET').length).toBe(10);
  });
});

describe('the walk cannot be bypassed by another router or a server action', () => {
  it.each([
    ['web/src/pages', join(WEB_DIR, 'src', 'pages')],
    ['web/pages', join(WEB_DIR, 'pages')],
  ])('flags a %s directory', (_name, dir) => {
    expect(secondRouterDirs(WEB_DIR, (path) => path === dir)).toEqual([dir]);
  });

  it('there is no pages directory (a second router would serve routes this suite never sees)', () => {
    expect(secondRouterDirs(WEB_DIR, existsSync)).toEqual([]);
  });

  it.each([
    ['a file-level directive', "'use server';\nexport async function save() {}"],
    ['a double-quoted directive', '"use server"\nexport const x = 1;'],
    ['an inline action', "export async function save() {\n  'use server';\n  return 1;\n}"],
  ])('detects %s', (_name, source) => {
    expect(hasUseServerDirective(source)).toBe(true);
  });

  it.each([
    ['prose', "// no 'use server' here\nexport const x = 1;"],
    ['a string value', "export const note = 'use server';"],
    ['a client directive', "'use client';\nexport const x = 1;"],
  ])('does not mistake %s for a directive', (_name, source) => {
    expect(hasUseServerDirective(source)).toBe(false);
  });

  it('no file under web/src has a server action', () => {
    const offenders = findRouteFiles(SRC_DIR, (name) => /\.[cm]?[jt]sx?$/.test(name)).filter(
      (file) => hasUseServerDirective(readFileSync(file, 'utf8'))
    );

    expect(offenders.map((file) => relative(SRC_DIR, file))).toEqual([]);
    // A correctness guard, not a speed one: it takes about 0.15 s alone, so the generous limit
    // only stops a loaded runner from failing it on the 5 s default.
  }, 60_000);

  it.each([
    ['the shared module', "import { requireSameOrigin } from '@/lib/origin-guard';", null],
    [
      'a local function of the same name',
      'function requireSameOrigin(request: Request) { return null; }',
      'declares its own',
    ],
    [
      'a local constant of the same name',
      'export const requireSameOrigin = () => null;',
      'declares its own',
    ],
    [
      'another module',
      "import { requireSameOrigin } from '@/lib/not-the-guard';",
      'imports requireSameOrigin from',
    ],
    [
      'a relative path to the same file',
      "import { requireSameOrigin } from './origin-guard';",
      'imports requireSameOrigin from',
    ],
    [
      'a rename',
      "import { requireSameOrigin as guard } from '@/lib/origin-guard';",
      'imports requireSameOrigin from',
    ],
    [
      'a shadowing local beside the real import',
      "import { requireSameOrigin } from '@/lib/origin-guard';\nfunction requireSameOrigin() { return null; }",
      'declares its own',
    ],
  ])('guard source: %s', (_name, source, problem) => {
    const result = guardImportProblem(source);

    if (problem === null) expect(result).toBeNull();
    else expect(result).toContain(problem);
  });

  it.each(routeFiles)('%s imports requireSameOrigin from @/lib/origin-guard', (file) => {
    expect(guardImportProblem(readFileSync(file, 'utf8'))).toBeNull();
  });
});

describe.each(handlers)('$name', ({ method, handler, declaration }) => {
  it.each(REFUSED_REQUESTS)('answers $name with the guard’s 403', async ({ headers }) => {
    const response = await handler(
      new Request(`http://${APP_HOST}/api/under-test`, { method, headers }),
      { params: Promise.resolve(PARAMS) }
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'cross-origin request rejected' });
  });

  it('calls the guard as its first statement', () => {
    expect(guardPreambleProblem(declaration)).toBeNull();
  });
});
