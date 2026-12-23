/**
 * Finds failures that are caught and go nowhere, for `silent-failure.test.ts` (DECISIONS #176).
 *
 * A catch acts on a failure when, on every path through it, it does one of these:
 *   - throws;
 *   - logs it, prints it in a command, answers an error or shows it on the screen (`ACTS`);
 *   - answers `{ ok: false }`, so the caller has to deal with it;
 *   - hands the caught error on: returns it, stores it, gives it to a function. A name that takes
 *     something from the error stands for it, and has to be handed on in turn. Asking about the
 *     error, in a condition or a comparison, is not handing it on;
 *   - calls a function of the same file that acts on every path.
 * One silent path needs no words: the one taken only when a file is not there (`ENOENT`). Any other
 * needs a comment with `silent-ok:` and the reason, inside the catch, on the line the catch starts
 * or ends on, or in the comment right above it. A reason beside nothing silent is refused too, so it
 * cannot outlive the code it explains.
 *
 * What it cannot see: a function that takes the error and drops it, a handler that is a function of
 * another file, a second silent path in a catch that has a reason, and a failure no catch meets.
 * The names in `ACTS` are taken at their word, whatever they are called on: a function with one of
 * those names must really tell.
 */
import ts from 'typescript';

export interface CatchReport {
  /** How many handlers the source has. */
  catches: number;
  /** One text per problem, starting with its line. */
  problems: string[];
}

/** Functions and methods that make a failure known. */
const ACTS = new Set([
  ...['logEvent', 'logEventAtExit', 'log'],
  ...['errorResponse', 'refusal', 'reject'],
  ...['error', 'err', 'warn', 'setError'],
]);

/** Methods that ask something about the error and hand nothing on. */
const QUESTIONS = new Set(['includes', 'startsWith', 'endsWith', 'test', 'has']);

const REASON = /\/[/*]\s*silent-ok:\s*(.*)/;
const COMMENT_LINE = /^\s*(\/\/|\/?\*)/;
const MIN_REASON_CHARS = 12;

/** What can happen on the paths through some statements without anyone being told. */
interface Paths {
  /** A path leaves the handler. */
  exits: boolean;
  /** A path leaves the loop or the `switch` it is in. */
  breaks: boolean;
  /** A path goes on with the next turn of the loop it is in. */
  continues: boolean;
  /** A path reaches the end of the statements. */
  falls: boolean;
}

const ACTED: Paths = { exits: false, breaks: false, continues: false, falls: false };
const FALLS: Paths = { ...ACTED, falls: true };
const either = (a: Paths, b: Paths): Paths => ({
  exits: a.exits || b.exits,
  breaks: a.breaks || b.breaks,
  continues: a.continues || b.continues,
  falls: a.falls || b.falls,
});

type Side = 'then' | 'else';
const OTHER_SIDE: Record<Side, Side> = { then: 'else', else: 'then' };

/** What a handler has to go by: each block adds to its own copy. */
interface Known {
  /** The caught error, and each name that holds something taken from it. */
  names: ReadonlySet<string>;
  /** Names that end with the handler: keeping the error in one hands it to nobody. */
  own: ReadonlySet<string>;
  /** Names that hold the answer to "is the file missing?", and which side of an `if` means yes. */
  missing: ReadonlyMap<string, Side>;
}

const NOTHING: Known = { names: new Set(), own: new Set(), missing: new Map() };

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.InKeyword,
]);

const isAskingWhatKind = ({ operatorToken }: ts.BinaryExpression): boolean =>
  operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword;

const isNot = (node: ts.Node): node is ts.PrefixUnaryExpression =>
  ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken;

const withoutBrackets = (node: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(node) ? withoutBrackets(node.expression) : node;

/** Every name a declaration or a parameter binds. */
function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) =>
    ts.isBindingElement(element) ? boundNames(element.name) : []
  );
}

/** What a handler knows of the error at its start: its parameter, if it takes one. */
function knownFrom(name: ts.BindingName | undefined): Known {
  const names = new Set(name ? boundNames(name) : []);
  return { ...NOTHING, names, own: names };
}

const ASSIGNS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
]);

/** The name of its own that a handler assigns to here, if it does. */
function ownNameAssigned(node: ts.Node, { own }: Known): string | undefined {
  if (!ts.isBinaryExpression(node) || !ASSIGNS.has(node.operatorToken.kind)) return undefined;
  return ts.isIdentifier(node.left) && own.has(node.left.text) ? node.left.text : undefined;
}

class Handlers {
  private readonly functions = new Map<string, ts.FunctionLikeDeclaration>();
  private readonly asking = new Set<string>();

  constructor(sf: ts.SourceFile) {
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name) this.functions.set(node.name.text, node);
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        this.functions.set(node.name.text, node.initializer);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  /** The function a handler names, when it is one of this file. */
  named(handler: ts.Expression): ts.FunctionLikeDeclaration | undefined {
    return ts.isIdentifier(handler) ? this.functions.get(handler.text) : undefined;
  }

  /** Which side of a condition is taken only for a file that is not there. */
  private missingFileSide(asked: ts.Expression, known: Known): Side | undefined {
    const condition = withoutBrackets(asked);
    if (ts.isIdentifier(condition)) return known.missing.get(condition.text);
    if (isNot(condition)) {
      const side = this.missingFileSide(condition.operand, known);
      return side && OTHER_SIDE[side];
    }
    if (ts.isCallExpression(condition)) {
      const body = this.named(condition.expression)?.body;
      return body && !ts.isBlock(body) ? this.missingFileSide(body, NOTHING) : undefined;
    }
    if (!ts.isBinaryExpression(condition)) return undefined;
    const { left, right, operatorToken } = condition;
    if (operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      const sides = [this.missingFileSide(left, known), this.missingFileSide(right, known)];
      return sides.includes('then') ? 'then' : undefined;
    }
    if (![left, right].some((side) => ts.isStringLiteral(side) && side.text === 'ENOENT')) {
      return undefined;
    }
    if (operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) return 'then';
    return operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ? 'else' : undefined;
  }

  /** True when a path through `body` tells nobody. */
  isSilent(body: ts.ConciseBody, known: Known): boolean {
    if (!ts.isBlock(body)) return !this.acts(body, known);
    return Object.values(this.through(body.statements, known)).includes(true);
  }

  private through(statements: readonly ts.Statement[], before: Known): Paths {
    let known = before;
    let paths = ACTED;
    for (const statement of statements) {
      const next = this.of(statement, known);
      paths = either(paths, { ...next, falls: false });
      if (!next.falls) return paths;
      known = ts.isVariableStatement(statement)
        ? this.afterDeclaring(statement, known)
        : this.afterAssigning(statement, known);
    }
    return { ...paths, falls: true };
  }

  /** What is known after a declaration: a name that takes something from the error stands for it. */
  private afterDeclaring({ declarationList }: ts.VariableStatement, before: Known): Known {
    const names = new Set(before.names);
    const own = new Set(before.own);
    const missing = new Map(before.missing);
    for (const { name, initializer } of declarationList.declarations) {
      boundNames(name).forEach((n) => own.add(n));
      if (!initializer) continue;
      const known = { names, own, missing };
      const side = this.missingFileSide(initializer, known);
      if (side && ts.isIdentifier(name)) missing.set(name.text, side);
      else if (this.acts(initializer, known)) boundNames(name).forEach((n) => names.add(n));
    }
    return { names, own, missing };
  }

  /** The same for a name of the handler that was given something from the error, in an `if` too. */
  private afterAssigning(statement: ts.Statement, before: Known): Known {
    const names = new Set(before.names);
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionLike(node)) return;
      const name = ownNameAssigned(node, before);
      if (
        name !== undefined &&
        this.acts((node as ts.BinaryExpression).right, { ...before, names })
      ) {
        names.add(name);
      }
      ts.forEachChild(node, visit);
    };
    visit(statement);
    return { ...before, names };
  }

  private of(statement: ts.Statement, known: Known): Paths {
    if (ts.isThrowStatement(statement)) return ACTED;
    if (ts.isBlock(statement)) return this.through(statement.statements, known);
    if (ts.isReturnStatement(statement)) {
      const acts = statement.expression && this.acts(statement.expression, known);
      return acts ? ACTED : { ...ACTED, exits: true };
    }
    if (ts.isBreakOrContinueStatement(statement)) {
      if (statement.label) return { ...ACTED, exits: true };
      return ts.isBreakStatement(statement)
        ? { ...ACTED, breaks: true }
        : { ...ACTED, continues: true };
    }
    if (ts.isIfStatement(statement)) {
      const missing = this.missingFileSide(statement.expression, known);
      const then = missing === 'then' ? ACTED : this.of(statement.thenStatement, known);
      if (missing === 'else') return then;
      const otherwise = statement.elseStatement ? this.of(statement.elseStatement, known) : FALLS;
      return either(then, otherwise);
    }
    if (ts.isTryStatement(statement)) {
      const tried = this.of(statement.tryBlock, known);
      if (!statement.finallyBlock) return tried;
      const last = this.of(statement.finallyBlock, known);
      return last.falls ? either(tried, { ...last, falls: false }) : last;
    }
    if (ts.isIterationStatement(statement, false)) {
      return { ...FALLS, exits: this.of(statement.statement, known).exits };
    }
    if (ts.isSwitchStatement(statement)) return this.ofSwitch(statement.caseBlock.clauses, known);
    if (ts.isFunctionDeclaration(statement)) return FALLS;
    if (ts.isVariableStatement(statement)) {
      // Taking something from the error is not acting yet: `afterDeclaring` follows the new name.
      return this.acts(statement, { ...known, names: NOTHING.names }) ? ACTED : FALLS;
    }
    return this.acts(statement, known) ? ACTED : FALLS;
  }

  /** Each case runs on into the next until it breaks, so it is read together with those after it. */
  private ofSwitch(clauses: readonly ts.CaseOrDefaultClause[], known: Known): Paths {
    const paths = clauses
      .map((_, i) =>
        this.through(
          clauses.slice(i).flatMap((clause) => [...clause.statements]),
          known
        )
      )
      .reduce(either, clauses.some(ts.isDefaultClause) ? ACTED : FALLS);
    return { ...paths, breaks: false, falls: paths.falls || paths.breaks };
  }

  /** True when evaluating `node` always makes the failure known or hands the caught error on. */
  private acts(node: ts.Node, known: Known): boolean {
    if (ts.isFunctionLike(node) || ts.isTypeNode(node)) return false;
    if (ts.isIdentifier(node)) return known.names.has(node.text) && !isPropertyKey(node);
    if (ts.isShorthandPropertyAssignment(node)) return known.names.has(node.name.text);
    if (ts.isVoidExpression(node) && ts.isIdentifier(node.expression)) return false;
    if (isNot(node)) return this.acts(node.operand, NOTHING);
    if (ts.isConditionalExpression(node)) {
      // `error instanceof Error ? error.message : 'unknown'` words the failure either way.
      const words = ts.isBinaryExpression(node.condition) && isAskingWhatKind(node.condition);
      if (words) return this.acts(node.whenTrue, known) || this.acts(node.whenFalse, known);
      const missing = this.missingFileSide(node.condition, known);
      return (
        (missing === 'then' || this.acts(node.whenTrue, known)) &&
        (missing === 'else' || this.acts(node.whenFalse, known))
      );
    }
    if (ts.isBinaryExpression(node)) {
      const { kind } = node.operatorToken;
      if (COMPARISONS.has(kind)) return false;
      if (ownNameAssigned(node, known) !== undefined) {
        return this.acts(node.right, { ...known, names: NOTHING.names });
      }
      if (
        kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        kind === ts.SyntaxKind.BarBarToken ||
        kind === ts.SyntaxKind.QuestionQuestionToken
      ) {
        // `first ?? error` hands on this error when there is no earlier one.
        const last = ts.isIdentifier(node.right) && known.names.has(node.right.text);
        return last || this.acts(node.left, known);
      }
    }
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText() === 'ok' &&
      node.initializer.kind === ts.SyntaxKind.FalseKeyword
    ) {
      return true;
    }
    if (ts.isCallExpression(node)) {
      if (this.isTelling(node.expression)) return true;
      const { expression } = node;
      if (ts.isPropertyAccessExpression(expression) && QUESTIONS.has(expression.name.text)) {
        return false;
      }
    }
    return ts.forEachChild(node, (child) => this.acts(child, known) || undefined) ?? false;
  }

  private isTelling(callee: ts.Expression): boolean {
    if (ts.isPropertyAccessExpression(callee)) {
      const on = callee.expression.getText();
      if (on === 'process.stderr') return callee.name.text === 'write';
      return on !== 'Math' && ACTS.has(callee.name.text);
    }
    if (!ts.isIdentifier(callee)) return false;
    const { text: name } = callee;
    if (ACTS.has(name)) return true;
    const body = this.functions.get(name)?.body;
    if (!body || this.asking.has(name)) return false;
    this.asking.add(name);
    const tells = !this.isSilent(body, NOTHING);
    this.asking.delete(name);
    return tells;
  }
}

/** `x.error` and `{ error: 1 }` name a property, not the caught value. */
const isPropertyKey = (node: ts.Identifier): boolean =>
  (ts.isPropertyAccessExpression(node.parent) || ts.isPropertyAssignment(node.parent)) &&
  node.parent.name === node;

/** What handles a failure here: the body, what it knows of the error, and the node it is in. */
function handlerAt(
  node: ts.Node,
  handlers: Handlers
): { body: ts.ConciseBody; known: Known; whole: ts.Node } | undefined {
  if (ts.isCatchClause(node)) {
    return { body: node.block, known: knownFrom(node.variableDeclaration?.name), whole: node };
  }
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) {
    return undefined;
  }
  const method = node.expression.name.text;
  const given =
    method === 'catch' ? node.arguments[0] : method === 'then' ? node.arguments[1] : undefined;
  if (!given) return undefined;
  const handler = withoutBrackets(given);
  const called =
    ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)
      ? handler
      : handlers.named(handler);
  if (!called?.body) return undefined;
  return { body: called.body, known: knownFrom(called.parameters[0]?.name), whole: handler };
}

export function catchReport(source: string): CatchReport {
  const sf = ts.createSourceFile(
    'source.tsx',
    source,
    ts.ScriptTarget.Latest,
    true,
    source.includes('</') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const lineOf = (position: number): number => sf.getLineAndCharacterOfPosition(position).line;
  const reasons = new Map<number, string>();
  const lines = source.split('\n');
  const isComment = (line: number): boolean => COMMENT_LINE.test(lines[line] ?? '');
  lines.forEach((line, i) => {
    const reason = REASON.exec(line)?.[1];
    if (reason !== undefined) reasons.set(i, reason.replace(/\*\/.*$/, '').trim());
  });
  const used = new Set<number>();
  const found: Array<{ line: number; text: string }> = [];
  const handlers = new Handlers(sf);
  let catches = 0;

  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit); // the inner handlers first: each takes the reason nearest to it
    const handler = handlerAt(node, handlers);
    if (!handler) return;
    catches++;
    if (!handlers.isSilent(handler.body, handler.known)) return;
    const first = lineOf(handler.whole.getStart(sf));
    let from = first - 1; // the line above, or the whole comment that ends there
    while (from > 0 && isComment(from) && isComment(from - 1)) from--;
    const last = lineOf(handler.whole.getEnd());
    const line = [...reasons.keys()].find((i) => i >= from && i <= last && !used.has(i));
    if (line === undefined) {
      found.push({ line: first, text: 'a failure is caught and nobody is told' });
      return;
    }
    used.add(line);
    if ((reasons.get(line) ?? '').length < MIN_REASON_CHARS) {
      found.push({ line, text: 'this silent-ok: gives no reason' });
    }
  };
  visit(sf);
  for (const line of reasons.keys()) {
    if (!used.has(line)) found.push({ line, text: 'this silent-ok: stands beside nothing silent' });
  }
  found.sort((a, b) => a.line - b.line);
  return { catches, problems: found.map(({ line, text }) => `${line + 1}: ${text}`) };
}
