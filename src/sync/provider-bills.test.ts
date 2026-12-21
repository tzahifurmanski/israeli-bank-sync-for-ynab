import { parseBills, parseOffCycleDebits } from './provider-bills.js';
import { itemAt } from './test-support/index.js';

describe('parseBills', () => {
  it('reads numbers and numeric strings, thousands commas included', () => {
    const bills = parseBills([
      { billingDate: '2027-01-10T22:00:00.000Z', shekel: '1,234.50', dollar: 3, euro: '4.25' },
    ]);
    expect(bills).toEqual([{ billingDate: '2027-01-11', shekel: 1234.5, dollar: 3, euro: 4.25 }]);
  });

  it('drops an entry whose shekel sum does not parse', () => {
    expect(
      parseBills([
        { billingDate: '2027-01-10T22:00:00.000Z', shekel: 'abc', dollar: 0, euro: 0 },
        { billingDate: '2027-02-10T22:00:00.000Z', shekel: 5, dollar: 0, euro: 0 },
      ])
    ).toEqual([{ billingDate: '2027-02-11', shekel: 5, dollar: 0, euro: 0 }]);
  });

  it.each(['0x10', '1e3', '1,2,3', '12.', '.5', '1 2', '+5', 'Infinity'])(
    'drops a shekel sum that is not a plain decimal: %s',
    (shekel) => {
      expect(parseBills([{ billingDate: '2027-01-10T22:00:00.000Z', shekel }])).toEqual([]);
    }
  );

  it('reads a negative and a plain decimal text', () => {
    expect(
      parseBills([
        { billingDate: '2027-01-10T22:00:00.000Z', shekel: '-12.75' },
        { billingDate: '2027-01-10T22:00:00.000Z', shekel: '1,234,567.5' },
      ]).map((b) => b.shekel)
    ).toEqual([-12.75, 1234567.5]);
  });

  it('drops an entry whose date does not parse', () => {
    expect(parseBills([{ billingDate: 'soon', shekel: 5, dollar: 0, euro: 0 }])).toEqual([]);
    expect(parseBills([{ shekel: 5, dollar: 0, euro: 0 }])).toEqual([]);
  });

  it('counts a missing dollar or euro as 0', () => {
    const bill = itemAt(parseBills([{ billingDate: '2027-01-10T22:00:00.000Z', shekel: 7 }]), 0);
    expect(bill).toMatchObject({ shekel: 7, dollar: 0, euro: 0 });
  });

  it('gives [] for anything that is not an array, and skips non-object entries', () => {
    expect(parseBills(undefined)).toEqual([]);
    expect(parseBills('x')).toEqual([]);
    expect(parseBills({ billingDate: '2027-01-10T22:00:00.000Z', shekel: 1 })).toEqual([]);
    expect(parseBills([null, 4])).toEqual([]);
  });

  it("dates Cal's UTC-midnight instant and Isracard's local-midnight instant as the intended day", () => {
    const [cal, local] = parseBills([
      { billingDate: new Date('2027-01-15').toISOString(), shekel: 1, dollar: 0, euro: 0 },
      { billingDate: '2027-01-14T22:00:00.000Z', shekel: 1, dollar: 0, euro: 0 },
    ]);
    expect(cal?.billingDate).toBe('2027-01-15');
    expect(local?.billingDate).toBe('2027-01-15');
  });
});

describe('parseOffCycleDebits', () => {
  it('reads the shekel as a number, never milliunits', () => {
    expect(parseOffCycleDebits([{ date: '2027-01-14T22:00:00.000Z', shekel: '615.30' }])).toEqual([
      { date: '2027-01-15', shekel: 615.3 },
    ]);
  });

  it("drops a zero, an unparsable and a missing sum; accepts '2,175.40'", () => {
    expect(
      parseOffCycleDebits([
        { date: '2027-01-14T22:00:00.000Z', shekel: '0.00' },
        { date: '2027-01-14T22:00:00.000Z', shekel: 'abc' },
        { date: '2027-01-14T22:00:00.000Z', shekel: -5 },
        { date: '2027-01-14T22:00:00.000Z' },
        { date: '2027-01-14T22:00:00.000Z', shekel: '2,175.40' },
      ])
    ).toEqual([{ date: '2027-01-15', shekel: 2175.4 }]);
  });

  it.each(['0x10', '1e3', '1,2,3'])('drops a sum that is not a plain decimal: %s', (shekel) => {
    expect(parseOffCycleDebits([{ date: '2027-01-14T22:00:00.000Z', shekel }])).toEqual([]);
  });

  it('drops an entry whose date does not parse', () => {
    expect(parseOffCycleDebits([{ date: 'x', shekel: 5 }])).toEqual([]);
  });

  it('gives [] for a non-array', () => {
    expect(parseOffCycleDebits(undefined)).toEqual([]);
    expect(parseOffCycleDebits({})).toEqual([]);
  });

  it('dates a UTC-midnight and a local-midnight instant as the intended day', () => {
    const [utc, local] = parseOffCycleDebits([
      { date: new Date('2027-01-15').toISOString(), shekel: 1 },
      { date: '2027-01-14T22:00:00.000Z', shekel: 1 },
    ]);
    expect(utc?.date).toBe('2027-01-15');
    expect(local?.date).toBe('2027-01-15');
  });
});
