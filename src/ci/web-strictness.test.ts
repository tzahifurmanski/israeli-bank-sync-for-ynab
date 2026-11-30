import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/**
 * Web code is type-checked under the repository's strictness flags (DECISIONS #136).
 *
 * Until DECISIONS #136 `web/tsconfig.json` set `strict` and nothing more, while `tsconfig.base.json`
 * (the sync core, the scripts and the MCP servers) also set `noUncheckedIndexedAccess`,
 * `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns` and
 * `noFallthroughCasesInSwitch`. So a `src/sync` module the web bundles through its aliases was
 * checked under two rule sets, and web code under the weaker one. Now both configs take the
 * flags from one file, `tsconfig.strict.json`.
 *
 * The configs are read with the TypeScript API, so `extends` chains, comments and trailing
 * commas are read as `tsc` reads them. A flag counts as on for web only if web's EFFECTIVE
 * options have it, and a strict-family flag that `strict` implies counts as on unless a
 * config switches it off by name. It also checks that `npm run typecheck` still type-checks web
 * with that config, its pages and its tests included.
 */

const ROOT = process.cwd();

/** The type-checking flags (the TypeScript handbook's "Type Checking" group) that only add checks. */
const TYPE_CHECKING_FLAGS = [
  'strict',
  'alwaysStrict',
  'noImplicitAny',
  'noImplicitThis',
  'strictNullChecks',
  'strictFunctionTypes',
  'strictBindCallApply',
  'strictPropertyInitialization',
  'strictBuiltinIteratorReturn',
  'useUnknownInCatchVariables',
  'noImplicitReturns',
  'noImplicitOverride',
  'noFallthroughCasesInSwitch',
  'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes',
  'noPropertyAccessFromIndexSignature',
  'noUnusedLocals',
  'noUnusedParameters',
] as const;
type TypeCheckingFlag = (typeof TYPE_CHECKING_FLAGS)[number];

/** The flags `strict` turns on unless a config names them `false`. */
const IMPLIED_BY_STRICT = new Set<TypeCheckingFlag>([
  'alwaysStrict',
  'noImplicitAny',
  'noImplicitThis',
  'strictNullChecks',
  'strictFunctionTypes',
  'strictBindCallApply',
  'strictPropertyInitialization',
  'strictBuiltinIteratorReturn',
  'useUnknownInCatchVariables',
]);

/** The flags the base had when this guard was written: a base that loses one fails too. */
const KNOWN_BASE_FLAGS: readonly TypeCheckingFlag[] = [
  'strict',
  'noImplicitReturns',
  'noFallthroughCasesInSwitch',
  'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes',
  'noImplicitOverride',
];

/** The configs web is checked with: `next build`'s and `npm run typecheck`'s (DECISIONS #95). */
const WEB_CONFIGS = ['web/tsconfig.json', 'web/tsconfig.eslint.json'];

type ConfigReader = (relative: string) => ts.ParsedCommandLine;

/** Parses a repo-relative config as `tsc -p` would, reading files through `readFile`. */
function configReader(
  readFile: (file: string) => string | undefined = ts.sys.readFile
): ConfigReader {
  return (relative) => {
    const parsed = ts.getParsedCommandLineOfConfigFile(
      path.join(ROOT, relative),
      {},
      {
        ...ts.sys,
        readFile,
        onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
          throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
        },
      }
    );
    if (!parsed) throw new Error(`${relative}: not a TypeScript config`);
    return parsed;
  };
}

/** Whether `flag` is on in these effective options, counting what `strict` implies. */
function isOn(options: ts.CompilerOptions, flag: TypeCheckingFlag): boolean {
  const value: unknown = options[flag];
  if (typeof value === 'boolean') return value;
  return IMPLIED_BY_STRICT.has(flag) && options.strict === true;
}

/** Every reason web is not checked under the base's flags; empty when it is. */
export function findWebStrictnessProblems(
  read: ConfigReader,
  scripts: { root: Readonly<Record<string, unknown>>; web: Readonly<Record<string, unknown>> }
): string[] {
  const problems: string[] = [];
  const base = read('tsconfig.base.json').options;
  const baseFlags = TYPE_CHECKING_FLAGS.filter((flag) => isOn(base, flag));

  for (const flag of KNOWN_BASE_FLAGS) {
    if (!baseFlags.includes(flag)) {
      problems.push(`tsconfig.base.json: ${flag} is no longer on (DECISIONS #136)`);
    }
  }
  for (const config of WEB_CONFIGS) {
    const options = read(config).options;
    for (const flag of baseFlags) {
      if (!isOn(options, flag)) {
        problems.push(`${config}: ${flag} is on in tsconfig.base.json but not here`);
      }
    }
  }

  const typecheck = typeof scripts.root.typecheck === 'string' ? scripts.root.typecheck : '';
  if (!/^npm run typecheck --workspaces\b/.test(typecheck)) {
    problems.push("package.json: scripts.typecheck must start with each workspace's typecheck");
  }
  if (scripts.web.typecheck !== 'tsc --noEmit -p tsconfig.eslint.json') {
    problems.push(
      'web/package.json: scripts.typecheck must be "tsc --noEmit -p tsconfig.eslint.json"'
    );
  }
  return problems;
}

const readJson = (relative: string): { scripts: Record<string, unknown> } =>
  JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8')) as {
    scripts: Record<string, unknown>;
  };

const REAL_SCRIPTS = {
  root: readJson('package.json').scripts,
  web: readJson('web/package.json').scripts,
};

describe('web is type-checked under the base strictness flags', () => {
  it('web/tsconfig.json and web/tsconfig.eslint.json carry every flag tsconfig.base.json does', () => {
    expect(findWebStrictnessProblems(configReader(), REAL_SCRIPTS)).toEqual([]);
  });

  it("npm run typecheck's web program holds the pages, the components, the tests and the shared sync code", () => {
    const files = configReader()('web/tsconfig.eslint.json').fileNames.map((file) =>
      path.relative(ROOT, file)
    );
    for (const expected of [
      'web/src/app/page.tsx',
      'web/src/components/review/transaction-row.tsx',
      'web/src/components/review/transaction-row.test.tsx',
      'web/e2e/error-screens.spec.ts',
    ]) {
      expect(files).toContain(expected);
    }
  });
});

describe('findWebStrictnessProblems — negative controls', () => {
  /** A reader that sees `edits` (repo-relative path → file text) in place of the real files. */
  const readerWith = (edits: Record<string, string>): ConfigReader =>
    configReader((file) => edits[path.relative(ROOT, file)] ?? ts.sys.readFile(file));
  const webConfig = fs.readFileSync(path.join(ROOT, 'web/tsconfig.json'), 'utf8');
  const baseConfig = fs.readFileSync(path.join(ROOT, 'tsconfig.base.json'), 'utf8');

  it('flags a web config that switches one flag off', () => {
    const edited = webConfig.replace(
      '"compilerOptions": {',
      '"compilerOptions": {\n    "noUncheckedIndexedAccess": false,'
    );
    expect(
      findWebStrictnessProblems(readerWith({ 'web/tsconfig.json': edited }), REAL_SCRIPTS)
    ).toEqual([
      'web/tsconfig.json: noUncheckedIndexedAccess is on in tsconfig.base.json but not here',
      // tsconfig.eslint.json extends tsconfig.json, so it loses the flag too.
      'web/tsconfig.eslint.json: noUncheckedIndexedAccess is on in tsconfig.base.json but not here',
    ]);
  });

  it('flags a strict-family flag switched off by name while strict stays on', () => {
    const edited = webConfig.replace(
      '"compilerOptions": {',
      '"compilerOptions": {\n    "strictNullChecks": false,'
    );
    expect(
      findWebStrictnessProblems(readerWith({ 'web/tsconfig.json': edited }), REAL_SCRIPTS)
    ).toContain('web/tsconfig.json: strictNullChecks is on in tsconfig.base.json but not here');
  });

  it('flags a web config that stops taking the shared flags (only strict left)', () => {
    const edited = webConfig
      .replace(/^\s*"extends":[^\n]*\n/m, '')
      .replace('"compilerOptions": {', '"compilerOptions": {\n    "strict": true,');
    const problems = findWebStrictnessProblems(
      readerWith({ 'web/tsconfig.json': edited }),
      REAL_SCRIPTS
    );
    for (const flag of KNOWN_BASE_FLAGS.filter((f) => f !== 'strict')) {
      expect(problems).toContain(
        `web/tsconfig.json: ${flag} is on in tsconfig.base.json but not here`
      );
    }
  });

  it('flags a flag the base gains that web does not', () => {
    const edited = baseConfig.replace(
      '"compilerOptions": {',
      '"compilerOptions": {\n    "noPropertyAccessFromIndexSignature": true,'
    );
    expect(
      findWebStrictnessProblems(readerWith({ 'tsconfig.base.json': edited }), REAL_SCRIPTS)
    ).toEqual([
      'web/tsconfig.json: noPropertyAccessFromIndexSignature is on in tsconfig.base.json but not here',
      'web/tsconfig.eslint.json: noPropertyAccessFromIndexSignature is on in tsconfig.base.json but not here',
    ]);
  });

  it('flags a typecheck that no longer runs web, or runs it with another config', () => {
    expect(
      findWebStrictnessProblems(configReader(), {
        root: { typecheck: 'npm run typecheck:root' },
        web: { typecheck: 'tsc --noEmit -p tsconfig.json' },
      })
    ).toEqual([
      "package.json: scripts.typecheck must start with each workspace's typecheck",
      'web/package.json: scripts.typecheck must be "tsc --noEmit -p tsconfig.eslint.json"',
    ]);
  });
});
