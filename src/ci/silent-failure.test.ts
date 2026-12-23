/**
 * No failure is swallowed without a word (DECISIONS #176). Every `catch` clause, `.catch(…)` and
 * second argument of `.then(…)` in the code that ships either acts on the failure on every path, or
 * says in a `silent-ok:` comment why nobody needs to know. `silent-failures.ts` has the rule.
 */
import { describe, expect, it } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { catchReport } from './silent-failures.js';

const ROOT = resolve(process.cwd());
const SCANNED = ['src', 'web/src', 'scripts', 'mcp-servers'];
const SKIPPED = new Set(['node_modules', 'test-support', 'scenarios', 'dist', 'coverage', '.next']);

function sourceFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((entry) => {
    const path = `${dir}/${entry}`;
    if (statSync(join(ROOT, path)).isDirectory())
      return SKIPPED.has(entry) ? [] : sourceFiles(path);
    return /\.(ts|tsx|mts|js|mjs)$/.test(entry) && !/\.test\.tsx?$|\.d\.ts$/.test(entry)
      ? [path]
      : [];
  });
}

const problems = (source: string): string[] => catchReport(source).problems;
const body = (handler: string): string =>
  `function f() { try { g(); } catch (error) { ${handler} } }`;

describe('the rule', () => {
  it.each([
    ['rethrows', 'throw error;'],
    ['throws its own error', "throw new Error('no');"],
    ['logs it', "logEvent('store.unusable', { msg: 'x', error }); return null;"],
    ['logs it through a log it was handed', "deps.log('worker.failed', { msg: 'x', error });"],
    ['answers an error', "return errorResponse(error, 'Failed');"],
    ['returns it', 'return { ok: false, error: describeError(error) };'],
    ['words it, or says it had none', "return error instanceof Error ? error.message : 'unknown';"],
    ['keeps it for later', 'errors.push({ cause: error });'],
    ['shows it on the screen', "setError('Could not reach the server');"],
    ['prints it in a command', "console.error('no'); process.exit(1);"],
    [
      'is silent about a missing file only',
      "if (error.code === 'ENOENT') return null; throw error;",
    ],
    [
      'checks the shape first, then for a missing file',
      "if (isRecord(error) && error.code === 'ENOENT') return {}; throw error;",
    ],
    ['hands on this error when it has no better one', 'return classify(first ?? error);'],
    ['answers ok: false', "return { ok: false, reason: 'notJson' };"],
    ['asks the other way round', "if (error.code !== 'ENOENT') throw error;"],
    ['acts on both branches', 'if (a) throw error; else logEvent("x", { error });'],
    ['names a part of it and hands that on', 'const { code } = error; return { code };'],
    ['words it first, then throws that', 'const text = describe(error); throw new Error(text);'],
    [
      'names the question about a missing file',
      "const missing = error.code === 'ENOENT'; if (missing) return []; throw error;",
    ],
    ['asks for anything but a missing file', "if (!(error.code === 'ENOENT')) throw error;"],
    ['throws in grouped cases', "switch (error.code) { case 'A': default: throw error; }"],
    [
      'throws after a switch it breaks out of',
      "switch (error.code) { case 'A': tidy(); break; default: } throw error;",
    ],
    ['throws after a loop', 'for (const x of xs) { if (x) continue; use(x); } throw error;'],
    ['rejects a promise', "reject(new Error('no'));"],
    ['writes to stderr in a command', "process.stderr.write('no'); process.exit(1);"],
    ['acts in a nested try', 'try { h(); } finally { i(); } throw error;'],
  ])('passes a catch that %s', (_what, handler) => {
    expect(problems(body(handler))).toEqual([]);
  });

  it('passes a catch that calls a helper of the same file which acts', () => {
    expect(problems(`function no() { throw new Error('x'); } ${body('return no();')}`)).toEqual([]);
    expect(
      problems(`const no = (): null => { logEvent('a', {}); return null; }; ${body('no();')}`)
    ).toEqual([]);
  });

  it('knows a helper of the same file that asks for a missing file', () => {
    const helper = "const isMissing = (e) => e.code === 'ENOENT';";
    const handler = 'if (isMissing(error)) return null; throw error;';
    expect(problems(`${helper} ${body(handler)}`)).toEqual([]);
    expect(
      problems(`${helper} ${body('if (!isMissing(error)) throw error; return null;')}`)
    ).toEqual([]);
    expect(problems(body(handler))).toHaveLength(1);
  });

  it.each([
    ['is empty', ''],
    [
      'is quiet about a missing file or anything else',
      "if (quiet || error.code === 'ENOENT') return null; throw error;",
    ],
    [
      'is quiet whenever it is not a missing file',
      "if (known && error.code !== 'ENOENT') return null; throw error;",
    ],
    [
      'asks for the code and answers the same either way',
      "const code = (error as E).code; if (code === 'ENOENT') return []; return [];",
    ],
    ['takes a part of it and drops that', 'const { code } = error; return [];'],
    ['keeps only the answer to a question', 'const known = isKnown(error); return null;'],
    ['answers a question about its text', "return error.message.includes('timeout');"],
    ['answers a comparison', 'return error.status >= 500;'],
    ['calls a method that only has the name', 'return Math.log(2);'],
    ['leaves a loop in one case', "if (error.code === 'A') throw error; else return;"],
    [
      'drops one case of a switch',
      "switch (error.code) { case 'A': break; default: throw error; }",
    ],
    ['answers ok: true', 'return { ok: true };'],
    ['only gets there when something else is false', 'done ?? log(error);'],
    ['returns a default', 'return null;'],
    ['only asks what kind of error it was', 'if (error instanceof TypeError) return 1; return 2;'],
    [
      'rethrows one case and drops the rest',
      "if (error.code === 'EACCES') throw error; return null;",
    ],
    ['answers with one of its cases only', 'return error.code ? { error } : null;'],
    ['returns early before it logs', "if (quiet) return null; logEvent('x', { error });"],
    ['only acts in a function it never calls', 'const later = () => { throw error; };'],
    ['has a comment that is no reason', '// ignore'],
    ['has a reason too short to be one', '// silent-ok: fine'],
    ['calls a helper that does not act', 'return helper();'],
  ])('refuses a catch that %s', (_what, handler) => {
    expect(problems(`function helper() { return null; } ${body(handler)}`)).toHaveLength(1);
  });

  it.each([
    ['.catch', 'p.catch(() => null);'],
    ['.catch with a block', 'p.catch(() => {});'],
    ['.then with two functions', 'p.then(use, () => null);'],
    ['.catch with a function of the same file', 'const noop = () => {}; p.catch(noop);'],
    ['.catch in brackets', 'p.catch((() => null));'],
    ['.catch with an unused error', 'p.catch((error) => undefined);'],
  ])('refuses a silent %s', (_what, source) => {
    expect(problems(source)).toHaveLength(1);
  });

  it.each([
    ['a named handler', 'p.catch(report);'],
    ['a handler that logs', "p.catch((error) => logEvent('x', { error }));"],
    ['a handler that returns the error', 'p.catch((error) => ({ error }));'],
    ['.then with one function', 'p.then(() => null);'],
  ])('passes %s', (_what, source) => {
    expect(problems(source)).toEqual([]);
  });

  it.each([
    [
      'refuses an error kept in a name of the handler that goes nowhere',
      'let m: string; if (error instanceof Error) { m = error.message; } else { m = String(error); } return [];',
      1,
    ],
    ['refuses it for the parameter itself', 'error = wrap(error); return [];', 1],
    [
      'passes a name that got its text in an `if` and is handed on',
      "let m = 'unknown'; if (error instanceof Error) m = error.message; return { error: m };",
      0,
    ],
    ['passes an error kept in a name from outside', 'cause = error;', 0],
    ['passes an assignment that tells', "let id = ''; id = logEvent('x', { error });", 0],
  ])('%s', (_what, handler, count) => {
    expect(problems(body(handler))).toHaveLength(count);
  });

  it('takes a reason inside the catch, on its line, or on the line above', () => {
    const reason = '// silent-ok: the next poll tells the same thing';
    expect(problems(body(`${reason}\n return null;`))).toEqual([]);
    expect(problems(`p.catch(() => null); ${reason}`)).toEqual([]);
    expect(problems(`${reason}\np.catch(() => null);`)).toEqual([]);
    expect(problems(`${reason},\n// in the same words\np.catch(() => null);`)).toEqual([]);
    expect(problems(`${reason}\n\np.catch(() => null);`)).toHaveLength(2);
  });

  it('refuses a reason that no longer stands beside a silent catch', () => {
    expect(problems(body('// silent-ok: the caller tries again later\n throw error;'))).toEqual([
      expect.stringContaining('silent-ok'),
    ]);
  });

  it('refuses a catch that goes on with the next turn of a loop', () => {
    const inLoop = (handler: string): string => `for (const x of xs) { ${body(handler).slice(15)}`;
    expect(problems(inLoop('continue;'))).toHaveLength(1);
    expect(problems(inLoop('break;'))).toHaveLength(1);
  });

  it('names the line', () => {
    expect(problems('\n\np.catch(() => null);')[0]).toMatch(/^3: /);
  });
});

describe('the code that ships', () => {
  const reports = SCANNED.flatMap(sourceFiles).map((file) => ({
    file,
    ...catchReport(readFileSync(join(ROOT, file), 'utf8')),
  }));

  it('finds the code', () => {
    expect(reports.length).toBeGreaterThan(250);
    expect(reports.reduce((n, r) => n + r.catches, 0)).toBeGreaterThan(200);
  });

  it('acts on every failure it catches, or says why not', () => {
    expect(reports.flatMap(({ file, problems: p }) => p.map((text) => `${file}:${text}`))).toEqual(
      []
    );
  });
});
