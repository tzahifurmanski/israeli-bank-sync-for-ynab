import { describe, expect, it } from 'vitest';
import { NEUTRAL_GREETING, greetingForDate, greetingForHour } from './greeting';

describe('greetingForHour', () => {
  it.each<[number, string]>([
    [0, 'Good evening'],
    [4, 'Good evening'],
    [5, 'Good morning'],
    [11, 'Good morning'],
    [12, 'Good afternoon'],
    [17, 'Good afternoon'],
    [18, 'Good evening'],
    [23, 'Good evening'],
  ])('hour %i is "%s"', (hour, expected) => {
    expect(greetingForHour(hour)).toBe(expected);
  });

  it('covers every hour with one of the three greetings', () => {
    const seen = new Set(Array.from({ length: 24 }, (_, hour) => greetingForHour(hour)));
    expect([...seen].sort()).toEqual(['Good afternoon', 'Good evening', 'Good morning']);
  });

  it.each([-1, 24, 7.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'gives the neutral greeting for the impossible hour %s',
    (hour) => {
      expect(greetingForHour(hour)).toBe(NEUTRAL_GREETING);
    }
  );
});

describe('greetingForDate', () => {
  it('reads the local hour of the date', () => {
    expect(greetingForDate(new Date(2026, 10, 29, 4, 59))).toBe('Good evening');
    expect(greetingForDate(new Date(2026, 10, 29, 5, 0))).toBe('Good morning');
    expect(greetingForDate(new Date(2026, 10, 29, 13, 30))).toBe('Good afternoon');
    expect(greetingForDate(new Date(2026, 10, 29, 21, 0))).toBe('Good evening');
  });
});
