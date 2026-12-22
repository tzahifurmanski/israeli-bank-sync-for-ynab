import { describe, it, expect } from 'vitest';
import { CHECK_FRESH_MS } from '@sync/reconcile-check';
import { checkedAtLabel, planBalanceCheck } from './balance-check-plan';

const NOW = Date.parse('2026-05-31T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const HOUR = 60 * 60_000;
const view = (ynabAccountId: string, checkedAt?: string) => ({
  ynabAccountId,
  check: checkedAt === undefined ? null : { checkedAt },
});

describe('planBalanceCheck', () => {
  it('reuses every current check and names the oldest one', () => {
    expect(
      planBalanceCheck(['a', 'b'], [view('a', ago(HOUR)), view('b', ago(23 * HOUR))], NOW)
    ).toEqual({ due: [], reused: 2, oldestCheckedAt: ago(23 * HOUR) });
  });

  it('is due: no check, a check past the limit, and an account with no view', () => {
    const views = [
      view('fresh', ago(CHECK_FRESH_MS)),
      view('none'),
      view('old', ago(CHECK_FRESH_MS + 1)),
    ];
    expect(planBalanceCheck(['fresh', 'none', 'old', 'unlisted'], views, NOW)).toEqual({
      due: ['none', 'old', 'unlisted'],
      reused: 1,
      oldestCheckedAt: ago(CHECK_FRESH_MS),
    });
  });
});

describe('checkedAtLabel', () => {
  it('names the Israel day, not the UTC one', () => {
    // 22:30Z on 30 May is 01:30 on 31 May in Israel.
    expect(checkedAtLabel('2026-05-30T22:30:00.000Z', NOW)).toBe('today at 01:30');
    expect(checkedAtLabel('2026-05-30T17:02:00.000Z', NOW)).toBe('yesterday at 20:02');
  });
});
