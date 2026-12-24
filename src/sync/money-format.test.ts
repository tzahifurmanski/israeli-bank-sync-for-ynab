import {
  appendMemoDetails,
  formatAmount,
  formatAmountForInput,
  formatOriginalAmount,
  formatShekels,
  formatTransactionDetails,
  isShekelCurrency,
  parseAmountText,
  roundToAgora,
} from './money-format.js';
import { toMilliunits } from './milliunits.js';

const MINUS = '−';

describe('formatAmount — the signed display text and its parts', () => {
  it('an outflow: U+2212 minus, the shekel sign, the grouped magnitude, the "out" tone', () => {
    expect(formatAmount(-42_500)).toEqual({
      magnitude: '42.50',
      sign: MINUS,
      text: '−₪42.50',
      tone: 'out',
    });
  });

  it('an inflow: a plus sign and the "in" tone', () => {
    expect(formatAmount(120_000)).toEqual({
      magnitude: '120.00',
      sign: '+',
      text: '+₪120.00',
      tone: 'in',
    });
  });

  it('zero: no sign and the "zero" tone, never a negative zero', () => {
    expect(formatAmount(0)).toEqual({ magnitude: '0.00', sign: '', text: '₪0.00', tone: 'zero' });
    expect(formatAmount(-0)).toEqual(formatAmount(0));
  });

  it('uses a real minus sign (U+2212), never an ASCII hyphen', () => {
    expect(formatAmount(-5_000).text.startsWith(MINUS)).toBe(true);
    expect(formatAmount(-5_000).text).not.toContain('-');
  });

  it('groups thousands with commas and keeps two decimals', () => {
    expect(formatAmount(-1_234_500).text).toBe('−₪1,234.50');
    expect(formatAmount(1_000_000).text).toBe('+₪1,000.00');
    expect(formatAmount(999_990).text).toBe('+₪999.99');
  });

  it('large values: every group of three, exact to the agora', () => {
    expect(formatAmount(1_234_567_890_120).text).toBe('+₪1,234,567,890.12');
    expect(formatAmount(-123_456_789_012_340).text).toBe('−₪123,456,789,012.34');
  });

  describe('rounding to whole agorot (10 milliunits), half away from zero', () => {
    it.each([
      [4, '₪0.00', 'zero'],
      [-4, '₪0.00', 'zero'], // a sub-agora residue shows no stray minus
      [5, '+₪0.01', 'in'],
      [-5, '−₪0.01', 'out'], // half an agora: away from zero, in both directions
      [1_005, '+₪1.01', 'in'],
      [-1_005, '−₪1.01', 'out'],
      [2_675, '+₪2.68', 'in'], // 2.675 is 2.67499… as a double; milliunits are exact
      [1_004, '+₪1.00', 'in'],
      [999_995, '+₪1,000.00', 'in'], // a carry into a new group
    ])('%d milliunits -> %s', (milli, text, tone) => {
      expect(formatAmount(milli)).toMatchObject({ text, tone });
    });

    it('the sign and the tone follow the rounded amount, not the raw one', () => {
      expect(formatAmount(-4)).toMatchObject({ sign: '', tone: 'zero' });
      expect(formatAmount(-5)).toMatchObject({ sign: MINUS, tone: 'out' });
    });
  });

  it('matches the grid’s old formatting for every whole-agora amount it can be given', () => {
    // The old site code: `Math.abs(x).toLocaleString('en-IL', { 2, 2 })` on currency units.
    const old = (milli: number): string =>
      Math.abs(milli / 1000).toLocaleString('en-IL', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    for (const milli of [
      0, 10, 990, 1_000, 12_340, -42_500, 123_450, -999_990, 1_234_560, -98_765_430, 4_294_967_290,
    ]) {
      expect(formatAmount(milli).magnitude).toBe(old(milli));
    }
  });

  it('is RTL-safe: sign first, then the shekel sign, then digits, nothing that takes a direction', () => {
    for (const milli of [-1_234_500, 120_000, 0, -5]) {
      const { text } = formatAmount(milli);
      // Only digits, separators, the shekel sign and the sign: no letter, no bidi control, no
      // right-to-left character. Each site shows it inside a `dir="ltr"` element, which then
      // displays it exactly as written, beside Hebrew text or not.
      expect(text).toMatch(/^[+−]?₪[0-9,]+\.[0-9]{2}$/);
      expect(text).not.toMatch(/[‎‏‪-‮⁦-⁩֐-׿]/);
    }
  });

  it('keeps the old output for a value that is not a finite amount', () => {
    expect(formatAmount(Number.NaN)).toEqual({
      magnitude: 'NaN',
      sign: '',
      text: '₪NaN',
      tone: 'zero',
    });
    expect(formatAmount(Number.POSITIVE_INFINITY).text).toBe('+₪∞');
    expect(formatAmount(Number.NEGATIVE_INFINITY).text).toBe('−₪∞');
  });
});

describe('formatShekels — the magnitude with the shekel sign, no direction', () => {
  it('drops the sign: the split editor says "Remaining" or "Over by" instead', () => {
    expect(formatShekels(-412_360)).toBe('₪412.36');
    expect(formatShekels(412_360)).toBe('₪412.36');
    expect(formatShekels(-1_234_500)).toBe('₪1,234.50');
    expect(formatShekels(0)).toBe('₪0.00');
  });
});

describe('formatAmountForInput — the amount box’s editable text', () => {
  it('an ASCII minus, no grouping and no shekel sign, so it parses back unchanged', () => {
    expect(formatAmountForInput(-1_234_500)).toBe('-1234.50');
    expect(formatAmountForInput(300_000)).toBe('300.00');
    expect(formatAmountForInput(0)).toBe('0.00');
    expect(formatAmountForInput(-4)).toBe('0.00'); // no "-0.00"
    expect(formatAmountForInput(1_005)).toBe('1.01'); // as the grid shows it
  });

  it('is empty for no amount', () => {
    expect(formatAmountForInput(null)).toBe('');
  });

  it('round-trips through parseAmountText', () => {
    for (const milli of [-1_234_500, 0, 10, 300_000, 20_090]) {
      expect(parseAmountText(formatAmountForInput(milli))).toBe(milli);
    }
  });
});

describe('parseAmountText — what a person typed or pasted', () => {
  it.each<[string, number | null]>([
    ['300', 300_000],
    ['300.', 300_000],
    ['-', null],
    ['', null],
    ['abc', null],
    ['₪1,234.50', 1_234_500],
    ['−50', -50_000],
    ['  12.5  ', 12_500],
    ['20.09', 20_090], // never `Number(x) * 1000`
  ])('%j -> %j', (raw, expected) => {
    expect(parseAmountText(raw)).toBe(expected);
  });

  it('reads back every display text the formatter writes', () => {
    for (const milli of [-42_500, 120_000, -1_234_500, 0]) {
      expect(parseAmountText(formatAmount(milli).text)).toBe(milli);
    }
  });
});

describe('roundToAgora', () => {
  it.each([
    [1_234, 1_230],
    [1_235, 1_240],
    [-1_235, -1_240], // half away from zero, as toMilliunits rounds
    [-1_234, -1_230],
    [-4, 0],
    [0, 0],
  ])('%d -> %d', (milli, expected) => {
    expect(roundToAgora(milli)).toBe(expected);
  });

  it('rounds a negative half agora the same way as a positive one, by size', () => {
    expect(roundToAgora(-1_005)).toBe(-roundToAgora(1_005));
    expect(toMilliunits(-1.0005)).toBe(-toMilliunits(1.0005)); // the same rule one step earlier
  });

  it('never returns a negative zero', () => {
    expect(Object.is(roundToAgora(-4), -0)).toBe(false);
  });
});

describe('formatOriginalAmount and formatTransactionDetails', () => {
  it('recognizes shekel currency variants', () => {
    expect(isShekelCurrency('ILS')).toBe(true);
    expect(isShekelCurrency('NIS')).toBe(true);
    expect(isShekelCurrency('₪')).toBe(true);
    expect(isShekelCurrency('ש"ח')).toBe(true);
    expect(isShekelCurrency('USD')).toBe(false);
    expect(isShekelCurrency('EUR')).toBe(false);
  });

  it('formats foreign currency with code and exact magnitude', () => {
    expect(formatOriginalAmount(-40_000, 'USD')).toBe('USD 40.00');
    expect(formatOriginalAmount(1_234_500, 'EUR')).toBe('EUR 1,234.50');
  });

  it('formats shekel currency with the shekel sign', () => {
    expect(formatOriginalAmount(-1_200_000, 'ILS')).toBe('₪1,200.00');
    expect(formatOriginalAmount(-50_000, 'NIS')).toBe('₪50.00');
  });

  it('returns null details for a regular ILS transaction matching charged amount', () => {
    expect(
      formatTransactionDetails({
        amount: -55.5,
        originalAmount: -55.5,
        originalCurrency: 'ILS',
      })
    ).toEqual({
      originalAmountText: null,
      installmentText: null,
      detailText: null,
    });
  });

  it('returns both originalAmountText and installmentText when applicable', () => {
    expect(
      formatTransactionDetails({
        amount: -146.8,
        originalAmount: -40,
        originalCurrency: 'USD',
        installments: { number: 4, total: 12 },
      })
    ).toEqual({
      originalAmountText: 'USD 40.00',
      installmentText: '4 of 12',
      detailText: 'USD 40.00 · 4 of 12',
    });
  });

  it('appends details to memo without duplicating', () => {
    expect(appendMemoDetails(null, 'USD 40.00')).toBe('USD 40.00');
    expect(appendMemoDetails('Hotel', 'USD 40.00')).toBe('Hotel · USD 40.00');
    expect(appendMemoDetails('Hotel · USD 40.00', 'USD 40.00')).toBe('Hotel · USD 40.00');
    expect(appendMemoDetails('Hotel', null)).toBe('Hotel');
  });
});
