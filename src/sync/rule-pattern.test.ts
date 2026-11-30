import { describe, it, expect } from '@jest/globals';
import { compileRulePattern, describeRuleError, RulePatternError } from './rule-pattern.js';

/**
 * The shared rule-pattern compiler: its errors name WHERE a rule is and what is wrong, never
 * the pattern, because a pattern can hold a card number or a name and the message reaches the
 * sync screen and the dashboard (DECISIONS #122).
 */

const OPTS = { errorPrefix: 'provider-rules', flags: 'u' };

/** The error `compileRulePattern` throws; fails the test when nothing is thrown. */
function compileError(source: string): RulePatternError {
  try {
    compileRulePattern(source, 'provider "max" skipRules[3]', OPTS);
  } catch (error) {
    if (error instanceof RulePatternError) return error;
    throw error;
  }
  throw new Error(`compileRulePattern accepted ${JSON.stringify(source)}`);
}

describe('compileRulePattern', () => {
  it('compiles a valid pattern with the given flags', () => {
    const re = compileRulePattern('מקס|max', 'rules[0]', {
      errorPrefix: 'category-rules',
      flags: 'iu',
    });
    expect(re.flags).toBe('iu');
    expect(re.test('MAX')).toBe(true);
  });

  it('refuses an invalid regex with V8’s reason and the place, never the pattern', () => {
    const error = compileError('(7101-secret');

    expect(error.message).toBe(
      'provider-rules: invalid regex (Unterminated group) in provider "max" skipRules[3]'
    );
    expect(error.where).toBe('provider "max" skipRules[3]');
    expect(error.problem).toBe('invalid regex (Unterminated group)');
    expect(error.message).not.toContain('7101');
    // No cause either: V8's own error quotes the pattern.
    expect(error.cause).toBeUndefined();
  });

  it.each(['', '   '])('refuses an empty pattern (%j): it would match every row', (source) => {
    expect(compileError(source).message).toBe(
      'provider-rules: empty pattern (it would match every row) in provider "max" skipRules[3]'
    );
  });
});

describe('describeRuleError', () => {
  it('words a pattern error as a reason fragment, by place', () => {
    expect(describeRuleError('provider-rules', compileError('[7101'))).toBe(
      'has an invalid regex (Unterminated character class) in provider "max" skipRules[3]'
    );
  });

  it('drops the engine prefix from any other complaint', () => {
    expect(
      describeRuleError(
        'category-rules',
        new Error('category-rules: rules[0] has an empty categoryName')
      )
    ).toBe('has a rule the app cannot use: rules[0] has an empty categoryName');
    expect(describeRuleError('category-rules', 'rules[1] is odd')).toBe(
      'has a rule the app cannot use: rules[1] is odd'
    );
  });
});
