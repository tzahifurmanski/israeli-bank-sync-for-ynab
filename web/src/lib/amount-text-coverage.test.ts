// @vitest-environment node
/**
 * Meta-test: web code turns an amount into text only through `src/sync/money-format.ts`
 * (DECISIONS #136).
 *
 * Before it, six sites in `web/src` each made their own text from an amount: two local
 * `formatMilli`s, a `formatMagnitude`, two hand-built `` `${sign}₪${text}` `` templates and a
 * `/ 1000`, beside the shared `formatSignedAmount`. They grouped, rounded and signed in three
 * different ways (`toLocaleString`, `toFixed`, `Math.round`), so the same amount could read
 * differently in the grid and in the amount box.
 *
 * THE RULE, for every non-test `.ts`/`.tsx` file under `web/src`, read with the TypeScript
 * compiler API (so comments are not code, and a string is told apart from a call):
 *   1. No `.toFixed(`, `.toLocaleString(` or `.toPrecision(` call, and no `Intl.NumberFormat`:
 *      number-to-text is the formatter's job. (Dates have `toLocaleDateString` and friends.)
 *   2. No shekel sign in a string, a template or JSX text (`₪`, `₪`, `&#8362;`, `&#x20aa;`):
 *      the formatter adds it. A regular expression that strips one from typed text is not
 *      display, but the one parser lives in the formatter too.
 *   3. No `fromMilliunits(` call: web code has no use for an amount in shekels except to print it.
 *   4. No `/ 1000` whose left side names an amount (`amount` or `milli` in its text, any case):
 *      the same conversion, spelled by hand. A duration `ms / 1000` is not caught.
 *
 * A number that is not an amount and must be printed another way gets an entry in `ALLOWED`
 * with its reason, never a way around the rule.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { SRC_DIR, WEB_DIR } from './test-support/route-files';

/** `file: reason` for a file allowed to break a rule. Empty: nothing in web/src needs one. */
const ALLOWED = new Map<string, string>();

const NUMBER_TO_TEXT = new Set(['toFixed', 'toLocaleString', 'toPrecision']);
const SHEKEL = /₪|\\u20aa|\\u\{20aa\}|&#8362;|&#x20aa;/i;
const AMOUNT_NAME = /amount|milli/i;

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

/** Every place `source` makes text from an amount by hand, as `rule: code`. */
export function adHocAmountText(source: string): string[] {
  const sf = ts.createSourceFile('f.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && NUMBER_TO_TEXT.has(callee.name.text)) {
        found.push(`number-to-text: ${node.getText(sf)}`);
      }
      if (ts.isIdentifier(callee) && callee.text === 'fromMilliunits') {
        found.push(`fromMilliunits: ${node.getText(sf)}`);
      }
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Intl' &&
      node.name.text === 'NumberFormat'
    ) {
      found.push(`number-to-text: ${node.getText(sf)}`);
    }
    // The raw source of a literal, so an escape (`₪`) or an entity counts too.
    if (
      (ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node) ||
        ts.isJsxText(node)) &&
      SHEKEL.test(node.getText(sf))
    ) {
      found.push(`shekel sign: ${node.getText(sf).trim()}`);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.SlashToken &&
      ts.isNumericLiteral(node.right) &&
      Number(node.right.text) === 1000 &&
      AMOUNT_NAME.test(node.left.getText(sf))
    ) {
      found.push(`amount / 1000: ${node.getText(sf)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe('the detector (adHocAmountText)', () => {
  it.each([
    ['toFixed', 'const s = (milli / 1000).toFixed(2);'],
    ['toLocaleString', "const s = n.toLocaleString('en-IL', { minimumFractionDigits: 2 });"],
    ['toPrecision', 'const s = n.toPrecision(4);'],
    ['Intl.NumberFormat', "const f = new Intl.NumberFormat('he-IL');"],
    ['a shekel sign in a template', 'const s = `${sign}₪${text}`;'],
    ['a shekel sign in JSX text', 'const e = <span>{sign}&#8362;{text}</span>;'],
    ['an escaped shekel sign', "const s = '\\u20aa' + text;"],
    ['a shekel sign in a string', "const s = '₪' + text;"],
    ['fromMilliunits', 'const n = fromMilliunits(row.amount);'],
    ['an amount divided by 1000', 'const n = row.ynabTransaction.amount / 1000;'],
    ['milliunits divided by 1000', 'const n = totalMilli / 1000;'],
  ])('flags %s', (_name, source) => {
    expect(adHocAmountText(source)).not.toEqual([]);
  });

  it.each([
    ['a comment', '// formats −₪42.50 with toFixed(2)\nconst s = formatAmount(milli).text;'],
    ['the formatter', 'const s = formatShekels(totalMilli);'],
    ['a duration in seconds', 'const s = Math.round(ms / 1000);'],
    ['a date', 'const s = d.toLocaleDateString();'],
    ['toMilliunits', 'const m = toMilliunits(row.provider.amount);'],
  ])('passes %s', (_name, source) => {
    expect(adHocAmountText(source)).toEqual([]);
  });
});

describe('web/src makes amount text only through the formatter', () => {
  it('no source file formats, signs or converts an amount by hand', () => {
    const files = sourceFiles(SRC_DIR);
    expect(files.length).toBeGreaterThan(100); // the walk found the real tree

    const offenders = files
      .map((f) => relative(WEB_DIR, f))
      .filter((rel) => !ALLOWED.has(rel))
      .flatMap((rel) =>
        adHocAmountText(readFileSync(join(WEB_DIR, rel), 'utf-8')).map((hit) => `${rel}: ${hit}`)
      );
    expect(offenders).toEqual([]);
  });
});
