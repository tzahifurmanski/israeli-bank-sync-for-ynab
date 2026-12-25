import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';

/**
 * `src/sync` imports its siblings as `./x.js`, which webpack resolves only through an alias in
 * `web/next.config.ts`. A missing one breaks `next build` and `next dev` and no unit test that
 * resolves modules Vite's way, so this follows the imports the web app actually bundles.
 */

const WEB_SRC = path.resolve(__dirname, '..');
const SYNC = path.resolve(WEB_SRC, '../../src/sync');

/** The modules a file imports at runtime (excluding type-only imports and exports). */
function runtimeImports(file: string, needle?: string): string[] {
  const source = readFileSync(file, 'utf8');
  if (needle !== undefined && !source.includes(needle)) return [];
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, false);
  const out: string[] = [];

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const ic = stmt.importClause;
      if (ic?.isTypeOnly) continue;
      if (
        ic &&
        !ic.name &&
        ic.namedBindings &&
        ts.isNamedImports(ic.namedBindings) &&
        ic.namedBindings.elements.every((e) => e.isTypeOnly)
      ) {
        continue;
      }
      out.push(stmt.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      if (stmt.isTypeOnly) continue;
      if (
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.every((e) => e.isTypeOnly)
      ) {
        continue;
      }
      out.push(stmt.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      ts.isExternalModuleReference(stmt.moduleReference) &&
      ts.isStringLiteral(stmt.moduleReference.expression)
    ) {
      out.push(stmt.moduleReference.expression.text);
    }
  }

  if (source.includes('import(') || source.includes('require(')) {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const firstArg = node.arguments[0];
        if (
          firstArg !== undefined &&
          ts.isStringLiteral(firstArg) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
        ) {
          out.push(firstArg.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
  }

  return out;
}

function webAliases(): Record<string, string> {
  const hook = nextConfig.webpack as (
    c: unknown,
    o: unknown
  ) => { resolve: { alias: Record<string, string> } };
  return hook({ plugins: [] }, { isServer: false, webpack: {} }).resolve.alias;
}

/** The test compiles over 150 files: 4 to 6 seconds in CI, where the default limit is 5. */
const COMPILE_LIMIT_MS = 30_000;

describe('web/next.config.ts aliases', () => {
  it(
    'cover every .js import in the src/sync modules the web app bundles',
    () => {
      const queue = readdirSync(WEB_SRC, { recursive: true, encoding: 'utf8' })
        // `scenarios/` is the test harness: it drives the worker, which the app does not bundle.
        .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$|^scenarios\//.test(name))
        .flatMap((name) => runtimeImports(path.join(WEB_SRC, name), '@sync/'))
        .filter((from) => from.startsWith('@sync/'))
        .map((from) => path.join(SYNC, `${from.slice('@sync/'.length)}.ts`));
      const aliases = webAliases();
      const seen = new Set<string>();
      const missing = new Set<string>();

      for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
        if (seen.has(file) || !existsSync(file)) continue;
        seen.add(file);
        for (const from of runtimeImports(file, '.js')) {
          if (!from.startsWith('.') || !from.endsWith('.js')) continue;
          const asWritten = path.resolve(path.dirname(file), from);
          if (!(asWritten in aliases)) missing.add(path.relative(SYNC, asWritten));
          queue.push(asWritten.replace(/\.js$/, '.ts'));
        }
      }

      expect(seen.size).toBeGreaterThan(20);
      expect([...missing]).toEqual([]);
    },
    COMPILE_LIMIT_MS
  );
});
