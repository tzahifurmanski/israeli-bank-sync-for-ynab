import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/**
 * The web app's API routes, read from disk: the one route discovery the docs guards share.
 * `docs-guards.test.ts` holds the architecture doc's route table to it, and
 * `openapi-guard.test.ts` holds `docs/openapi.yaml` to it.
 *
 * A route is a `route.ts` under `web/src/app/api`, and its URL is the file's directory, so
 * `web/src/app/api/sessions/[id]/import/route.ts` is `/api/sessions/[id]/import`. Its methods
 * are the HTTP method names the file exports, which is what Next answers on.
 */

/** Where the route files live, relative to the repository root. */
export const API_DIR = 'web/src/app/api';

/** Every method name Next treats as a route handler export. */
export const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/** One route file: its URL path and its file, relative to the repository root. */
export interface RouteFile {
  route: string;
  file: string;
}

/** Every route file under `root`'s API directory, sorted by URL path. */
export function routeFiles(root: string): RouteFile[] {
  return fs
    .readdirSync(path.join(root, API_DIR), { recursive: true, encoding: 'utf8' })
    .filter((relative) => path.basename(relative) === 'route.ts')
    .map((relative) => {
      const segments = path.dirname(relative).split(path.sep);
      return {
        route: path.posix.join('/api', ...segments),
        file: path.posix.join(API_DIR, ...relative.split(path.sep)),
      };
    })
    .sort((a, b) => (a.route < b.route ? -1 : 1)); // code-unit order, like a plain `.sort()`
}

/** Every API route on disk as its URL path, e.g. `/api/sessions/[id]/import`, sorted. */
export function apiRoutes(root: string): string[] {
  return routeFiles(root).map(({ route }) => route);
}

function isExported(node: ts.FunctionDeclaration | ts.VariableStatement): boolean {
  return (
    ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ??
    false
  );
}

/**
 * The HTTP methods a route file exports as handlers, sorted: `export function GET`,
 * `export async function POST`, `export const PATCH = …` and `export { handler as PUT }`.
 * Read from the syntax tree, so a method named in a comment or a string does not count.
 */
export function exportedMethods(source: string): string[] {
  const file = ts.createSourceFile('route.ts', source, ts.ScriptTarget.Latest, false);
  const names = file.statements.flatMap((statement): string[] => {
    if (ts.isFunctionDeclaration(statement) && isExported(statement) && statement.name) {
      return [statement.name.text];
    }
    if (ts.isVariableStatement(statement) && isExported(statement)) {
      return statement.declarationList.declarations.flatMap((declaration) =>
        ts.isIdentifier(declaration.name) ? [declaration.name.text] : []
      );
    }
    if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      return statement.exportClause.elements.map((element) => element.name.text);
    }
    return [];
  });
  return [...new Set(names.filter((name) => HTTP_METHODS.includes(name)))].sort();
}

/** Every operation the route files serve, as `METHOD /api/path` (Next's `[id]` spelling), sorted. */
export function apiOperations(root: string): string[] {
  return routeFiles(root)
    .flatMap(({ route, file }) =>
      exportedMethods(fs.readFileSync(path.join(root, file), 'utf8')).map(
        (method) => `${method} ${route}`
      )
    )
    .sort();
}
