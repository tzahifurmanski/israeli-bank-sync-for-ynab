/**
 * Shared rule-pattern compiler for the two config-driven rule engines
 * (`provider-rules.ts` and `category-rules.ts`) — ONE copy of the fail-loud
 * guard semantics, parameterized by error prefix and regex flags.
 *
 * Deliberately a THIRD module rather than one engine importing the other:
 * `category-rules.ts` is webpack-bundled via `session-writer.ts` and must never
 * transitively import the CLI-only `provider-rules.ts` (documented constraint).
 * PURE for the same reason (no node builtins) — it reaches web bundles; the
 * matching `.js→.ts` alias lives in `web/next.config.ts`.
 */

/**
 * A rule pattern that cannot be used: `where` names the rule (`provider "x" transferRules[2]`,
 * `rules[0]`), `problem` says what is wrong. Neither carries the pattern itself: a pattern can
 * hold a card number or a name, and this message reaches the sync screen and the dashboard
 * (DECISIONS #122).
 */
export class RulePatternError extends Error {
  readonly where: string;
  readonly problem: string;

  constructor(prefix: string, where: string, problem: string) {
    super(`${prefix}: ${problem} in ${where}`);
    this.name = 'RulePatternError';
    this.where = where;
    this.problem = problem;
  }
}

/**
 * V8's reason for refusing a pattern, without the pattern: its message is
 * `Invalid regular expression: /<source>/<flags>: <reason>`, and only `<reason>` is kept.
 */
function regexReason(message: string, source: string, flags: string): string {
  const prefix = `Invalid regular expression: /${source}/${flags}: `;
  return message.startsWith(prefix) ? message.slice(prefix.length) : 'not a valid pattern';
}

/**
 * Compile one rule pattern, failing loudly (naming where it lives, never the pattern)
 * instead of silently disabling — or blanket-enabling — a rule:
 * - An empty (or whitespace-only) pattern compiles fine but matches EVERY row
 *   (on a skip rule that silently drops the whole feed; on a transfer rule it
 *   would auto-import everything; on a category rule it would blanket-suggest
 *   one category for the whole feed). Fail loudly instead.
 * - An invalid regex throws a `RulePatternError` with V8's reason, not a bare SyntaxError.
 */
export function compileRulePattern(
  source: string,
  where: string,
  opts: { errorPrefix: string; flags: string }
): RegExp {
  if (source.trim() === '') {
    throw new RulePatternError(opts.errorPrefix, where, 'empty pattern (it would match every row)');
  }
  const compiled = tryCompile(source, opts.flags);
  if (compiled instanceof RegExp) return compiled;
  // No `cause`: V8's error quotes the pattern, and a logged cause would carry it along.
  throw new RulePatternError(
    opts.errorPrefix,
    where,
    `invalid regex (${regexReason(compiled.failure, source, opts.flags)})`
  );
}

/**
 * A rule engine's complaint as a reason fragment for a `ConfigFileError` ("has an invalid regex
 * (…) in rules[0]"). The engines' own texts name a provider, a rule group, a key or a position,
 * never a pattern or a target; `prefix` (`provider-rules`, `category-rules`) is dropped, since
 * the message already names the file.
 */
export function describeRuleError(prefix: string, error: unknown): string {
  if (error instanceof RulePatternError) return `has an ${error.problem} in ${error.where}`;
  const text = error instanceof Error ? error.message : String(error);
  return `has a rule the app cannot use: ${text.startsWith(`${prefix}: `) ? text.slice(prefix.length + 2) : text}`;
}

function tryCompile(source: string, flags: string): RegExp | { failure: string } {
  try {
    return new RegExp(source, flags);
  } catch (err) {
    return { failure: err instanceof Error ? err.message : String(err) };
  }
}
