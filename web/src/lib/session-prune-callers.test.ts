/**
 * Meta-test: session files are removed from exactly one place, reached from exactly three call
 * sites, and never because of a GET (DECISIONS #125).
 *
 * A GET must never change anything: a cross-site top-level navigation and a URL the user opens
 * both pass the origin guard for any path (DECISIONS #74). So the retention prune runs only from
 * the boot hook and after an import or a close, both POST routes, and a deletion has one door.
 *
 * The rule is STRUCTURAL, read with the TypeScript compiler API like `route-error-coverage.test
 * .ts`: every reference to an entry point, in every non-test source file of `web/src` and
 * `src/sync`, is located by the named function that encloses it, and that `file#function` must be
 * on the allow-list below. A call slipped into the store's own read path (`listSessions`, which
 * GET /api/sessions and GET /api/dashboard reach) fails like a call in a route would. Each
 * allowed site must also still exist, so the list cannot go stale and the guard vacuous.
 * Textual limits: an entry point passed around under another name is not followed.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { API_DIR, SRC_DIR, WEB_DIR, findRouteFiles } from './test-support/route-files';

const REPO_DIR = resolve(WEB_DIR, '..');

/** For each entry point, the only `file#enclosing function` sites that may reference it. */
const ALLOWED_SITES: Record<string, string[]> = {
  // The scheduler: the boot hook and the two POST routes that finish a review.
  scheduleSessionPrune: [
    'web/src/app/api/sessions/[id]/close/route.ts#POST',
    'web/src/app/api/sessions/[id]/import/route.ts#POST',
    'web/src/lib/server-boot.ts#bootServer',
  ],
  // The prune itself: only through the scheduler.
  pruneFinishedSessions: ['web/src/lib/session-store.ts#scheduleSessionPrune'],
  // The one deleter: only inside the prune, under the session lock.
  removeSyncSessionFiles: ['web/src/lib/session-store.ts#pruneFinishedSessions'],
};
const ENTRY_POINTS = new Set(Object.keys(ALLOWED_SITES));

/** Every non-test source file under `dir`, recursively (test support excluded). */
function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (['node_modules', 'test-support'].includes(entry)) continue;
      files.push(...sourceFiles(full));
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      files.push(full);
    }
  }
  return files;
}

/** The name of the nearest NAMED function around `node` (anonymous callbacks are looked through). */
function enclosingFunctionName(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) {
      return n.name.getText();
    }
    if (
      (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
      ts.isVariableDeclaration(n.parent) &&
      ts.isIdentifier(n.parent.name)
    ) {
      return n.parent.name.text;
    }
  }
  return '<module>';
}

/**
 * Every reference to an entry point in `source`, as `entry @ file#function`. The declaration
 * itself and import/export specifiers are not references (an import alone calls nothing).
 */
export function pruneReferences(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && ENTRY_POINTS.has(node.text)) {
      const parent = node.parent;
      const isDeclarationName =
        (ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent)) &&
        parent.name === node;
      const isSpecifier = ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent);
      if (!isDeclarationName && !isSpecifier) {
        found.push(`${node.text} @ ${file}#${enclosingFunctionName(node)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

const FILES = [...sourceFiles(SRC_DIR), ...sourceFiles(join(REPO_DIR, 'src', 'sync'))];
const references = FILES.flatMap((f) =>
  pruneReferences(relative(REPO_DIR, f), readFileSync(f, 'utf-8'))
);

describe('the reference finder (pruneReferences)', () => {
  it('locates a reference by the named function around it, through anonymous callbacks', () => {
    const source = `export function listSessions() {
      return list().then(() => { scheduleSessionPrune('boot'); });
    }`;
    expect(pruneReferences('x.ts', source)).toEqual(['scheduleSessionPrune @ x.ts#listSessions']);
  });

  it('names an arrow-function handler by its variable, and module scope as <module>', () => {
    const source = `export const GET = async () => { await pruneFinishedSessions(); };
      void removeSyncSessionFiles;`;
    expect(pruneReferences('r.ts', source)).toEqual([
      'pruneFinishedSessions @ r.ts#GET',
      'removeSyncSessionFiles @ r.ts#<module>',
    ]);
  });

  it('does not count the declaration or an import as a reference', () => {
    const source = `import { scheduleSessionPrune } from './session-store';
      export function pruneFinishedSessions() {}`;
    expect(pruneReferences('y.ts', source)).toEqual([]);
  });
});

describe('who may remove a session file', () => {
  it('every reference to a prune entry point is at an allowed site, and nowhere else', () => {
    expect(references.length).toBeGreaterThanOrEqual(5); // the walk found the real tree
    const offenders = references.filter((ref) => {
      const [entry = '', site = ''] = ref.split(' @ ');
      return !(ALLOWED_SITES[entry] ?? []).includes(site);
    });
    expect(offenders).toEqual([]);
  });

  it('every allowed site still references its entry point (the list is not stale)', () => {
    const missing = Object.entries(ALLOWED_SITES).flatMap(([entry, sites]) =>
      sites.filter((site) => !references.includes(`${entry} @ ${site}`))
    );
    expect(missing).toEqual([]);
  });

  it('no route that answers GET (or HEAD) reaches the prune', () => {
    const exportsGet = /export\s+(async\s+)?function\s+(GET|HEAD)\b|export\s+const\s+(GET|HEAD)\b/;
    const getRoutes = findRouteFiles(API_DIR).filter((f) =>
      exportsGet.test(readFileSync(f, 'utf-8'))
    );
    expect(getRoutes.length).toBeGreaterThan(5);
    const reached = references.filter((ref) =>
      getRoutes.some((route) => ref.includes(`@ ${relative(REPO_DIR, route)}#`))
    );
    expect(reached).toEqual([]);
  });

  it('the two routes that prune answer POST only', () => {
    for (const rel of ['sessions/[id]/import/route.ts', 'sessions/[id]/close/route.ts']) {
      const source = readFileSync(join(API_DIR, rel), 'utf-8');
      expect(source).toMatch(/export async function POST\b/);
      expect(source).not.toMatch(/export\s+(async\s+)?(function|const)\s+(GET|HEAD)\b/);
    }
  });
});
