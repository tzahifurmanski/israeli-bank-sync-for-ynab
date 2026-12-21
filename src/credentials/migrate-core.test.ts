import {
  planCredentialReads,
  assembleBundle,
  formatMigrationReport,
  verifyRoundTrip,
  carryOverPreviousFields,
  previousBankEntries,
  type CredentialFieldReading,
} from './migrate-core.js';
import type { CredentialBundle } from './types.js';
import { oneZeroJwt } from '../sync/test-support/onezero-tokens.js';

const BUNDLE_NOW = '2026-07-24T00:00:00.000Z';
// A recognizable sentinel: if this ever shows up in a mismatches string or a carry-over
// report, the helper leaked a value instead of naming keys.
const SECRET = 'super-secret-do-not-print-98765';

function bundle(banks: CredentialBundle['banks'], accessToken: string = SECRET): CredentialBundle {
  return { schemaVersion: 1, updatedAt: BUNDLE_NOW, ynab: { accessToken }, banks };
}

describe('planCredentialReads', () => {
  it('resolves default item names per provider and lists the fields to read', () => {
    const { reads, skipped } = planCredentialReads([{ provider: 'max' }]);
    expect(skipped).toEqual([]);
    expect(reads).toEqual([{ provider: 'max', itemName: 'Max', fields: ['username', 'password'] }]);
  });

  it('dedupes identical (provider, resolved itemName) pairs', () => {
    const { reads } = planCredentialReads([
      { provider: 'max' },
      { provider: 'max' }, // same provider, same default item name → one read
    ]);
    expect(reads).toHaveLength(1);
  });

  it('keeps distinct items separate for the same provider (multi-account, e.g. Isracard-Alex vs Isracard-Sam)', () => {
    const { reads } = planCredentialReads([
      { provider: 'isracard', itemName: 'Isracard-Alex' },
      { provider: 'isracard', itemName: 'Isracard-Sam' },
    ]);
    expect(reads).toHaveLength(2);
    expect(reads.map((r) => r.itemName).sort()).toEqual(['Isracard-Alex', 'Isracard-Sam']);
    for (const r of reads) {
      expect(r.fields).toEqual(['id', 'card6Digits', 'password']);
    }
  });

  it('skips mappings with an unknown provider instead of throwing, with a reason', () => {
    const { reads, skipped } = planCredentialReads([
      { provider: 'max' },
      { provider: 'bogusProvider', itemName: 'SomeItem' },
    ]);
    expect(reads).toHaveLength(1);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.itemName).toBe('SomeItem');
    expect(skipped[0]?.provider).toBe('bogusProvider');
    expect(skipped[0]?.reason).toContain('bogusProvider');
  });

  it('falls back to the provider name as itemName in the skip entry when no itemName was given', () => {
    const { skipped } = planCredentialReads([{ provider: 'bogusProvider' }]);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.itemName).toBe('bogusProvider');
    expect(skipped[0]?.provider).toBe('bogusProvider');
    expect(typeof skipped[0]?.reason).toBe('string');
  });

  it('returns empty reads/skipped for an empty mapping list', () => {
    expect(planCredentialReads([])).toEqual({ reads: [], skipped: [] });
  });

  it('returns a fresh fields array per call, so mutating one plan cannot corrupt another', () => {
    const first = planCredentialReads([{ provider: 'max' }]);
    first.reads[0]!.fields.push('mutated-field');

    const second = planCredentialReads([{ provider: 'max' }]);
    expect(second.reads).toEqual([
      { provider: 'max', itemName: 'Max', fields: ['username', 'password'] },
    ]);
    expect(second.reads[0]!.fields).not.toContain('mutated-field');
  });
});

describe('assembleBundle', () => {
  const NOW = '2026-07-24T00:00:00.000Z';

  function readingsFor(
    itemName: string,
    provider: CredentialFieldReading['provider'],
    fields: Record<string, string | null>
  ): CredentialFieldReading[] {
    return Object.entries(fields).map(([field, value]) => ({ provider, itemName, field, value }));
  }

  it('assembles a bundle when every field and the ynab token are present', () => {
    const readings = readingsFor('Max', 'max', { username: 'u', password: 'p' });
    const { bundle, report } = assembleBundle(readings, 'ynab-token', NOW);

    expect(bundle).toEqual({
      schemaVersion: 1,
      updatedAt: NOW,
      ynab: { accessToken: 'ynab-token' },
      banks: { Max: { provider: 'max', fields: { username: 'u', password: 'p' } } },
    });
    expect(report.bundleAssembled).toBe(true);
    expect(report.ynabTokenFound).toBe(true);
    expect(report.items).toEqual([
      {
        itemName: 'Max',
        provider: 'max',
        fields: [
          { field: 'username', found: true },
          { field: 'password', found: true },
        ],
      },
    ]);
  });

  it('returns bundle: null and reports the specific missing field when one read failed (null value)', () => {
    const readings = readingsFor('Max', 'max', { username: 'u', password: null });
    const { bundle, report } = assembleBundle(readings, 'ynab-token', NOW);

    expect(bundle).toBeNull();
    expect(report.bundleAssembled).toBe(false);
    expect(report.items[0]).toEqual({
      itemName: 'Max',
      provider: 'max',
      fields: [
        { field: 'username', found: true },
        { field: 'password', found: false },
      ],
    });
  });

  it('returns bundle: null when a field value is an empty string', () => {
    const readings = readingsFor('Max', 'max', { username: 'u', password: '' });
    const { bundle } = assembleBundle(readings, 'ynab-token', NOW);
    expect(bundle).toBeNull();
  });

  it('returns bundle: null when the ynab token is missing, even if all bank fields are present', () => {
    const readings = readingsFor('Max', 'max', { username: 'u', password: 'p' });
    const { bundle, report } = assembleBundle(readings, null, NOW);

    expect(bundle).toBeNull();
    expect(report.ynabTokenFound).toBe(false);
    expect(report.bundleAssembled).toBe(false);
    // the bank fields themselves are still reported as found — only the token is the problem
    expect(report.items[0]!.fields.every((f) => f.found)).toBe(true);
  });

  it('returns bundle: null and reports it missing when a required field is entirely absent from readings (never attempted)', () => {
    // Max requires username + password (CREDENTIAL_FIELDS.max); the caller only ever attempted
    // to read username — password has no reading at all, not even a `value: null` one.
    const readings: CredentialFieldReading[] = [
      { provider: 'max', itemName: 'Max', field: 'username', value: 'u' },
    ];
    const { bundle, report } = assembleBundle(readings, 'ynab-token', NOW);

    expect(bundle).toBeNull();
    expect(report.bundleAssembled).toBe(false);
    expect(report.items).toEqual([
      {
        itemName: 'Max',
        provider: 'max',
        fields: [
          { field: 'username', found: true },
          { field: 'password', found: false },
        ],
      },
    ]);
  });

  it('returns bundle: null when the ynab token is an empty string', () => {
    const { bundle, report } = assembleBundle(
      readingsFor('Max', 'max', { username: 'u', password: 'p' }),
      '',
      NOW
    );
    expect(bundle).toBeNull();
    expect(report.ynabTokenFound).toBe(false);
  });

  it('groups multiple items correctly', () => {
    const readings = [
      ...readingsFor('Max', 'max', { username: 'u1', password: 'p1' }),
      ...readingsFor('Isracard-Alex', 'isracard', {
        id: 'id1',
        card6Digits: '123456',
        password: 'p2',
      }),
    ];
    const { bundle } = assembleBundle(readings, 'ynab-token', NOW);
    expect(bundle?.banks['Max']?.fields.username).toBe('u1');
    expect(bundle?.banks['Isracard-Alex']?.fields.card6Digits).toBe('123456');
  });

  it('never puts a value anywhere in the report (only names/booleans)', () => {
    const secretValue = 'super-secret-do-not-print-12345';
    const readings = readingsFor('Max', 'max', { username: secretValue, password: null });
    const { report } = assembleBundle(readings, 'another-secret-token', NOW);
    expect(JSON.stringify(report)).not.toContain(secretValue);
    expect(JSON.stringify(report)).not.toContain('another-secret-token');
  });

  it('refuses to assemble when two providers share one item name, naming the item only', () => {
    const readings: CredentialFieldReading[] = [
      { provider: 'max', itemName: 'Shared', field: 'username', value: 'u' },
      { provider: 'max', itemName: 'Shared', field: 'password', value: 'p' },
      { provider: 'visaCal', itemName: 'Shared', field: 'username', value: 'u2' },
      { provider: 'visaCal', itemName: 'Shared', field: 'password', value: 'p2' },
    ];
    const { bundle, report } = assembleBundle(readings, 'tok', NOW);
    expect(bundle).toBeNull();
    expect(report.bundleAssembled).toBe(false);
    expect(report.conflicts).toEqual([{ itemName: 'Shared', providers: ['max', 'visaCal'] }]);
    const text = formatMigrationReport(report);
    expect(text).toMatch(/CONFLICT.*"Shared".*max.*visaCal/);
    // The item's own report row is rendered as a conflict marker, not a per-field OK/MISSING
    // breakdown of last-write-wins values — that breakdown would silently conflate two
    // providers' data under one row as though it meant something.
    expect(text).toContain('Shared | max, visaCal | CONFLICT (see below)');
    expect(text).not.toContain('username:OK');
    expect(text).not.toContain('p2');
    expect(text).not.toContain('u2');
  });

  it('reports no conflicts for the normal one-provider-per-item case', () => {
    const { report } = assembleBundle(
      readingsFor('Max', 'max', { username: 'u', password: 'p' }),
      'tok',
      NOW
    );
    expect(report.conflicts).toEqual([]);
  });
});

describe('formatMigrationReport', () => {
  it('prints OK/MISSING statuses per field, never the underlying secret value', () => {
    const secretValue = 'do-not-print-this-secret';
    const readings: CredentialFieldReading[] = [
      { provider: 'max', itemName: 'Max', field: 'username', value: secretValue },
      { provider: 'max', itemName: 'Max', field: 'password', value: null },
    ];
    const { report } = assembleBundle(readings, null, '2026-07-24T00:00:00.000Z');
    const text = formatMigrationReport(report);

    expect(text).toContain('Max');
    expect(text).toContain('max');
    expect(text).toContain('username:OK');
    expect(text).toContain('password:MISSING');
    expect(text).toContain('accessToken:MISSING');
    expect(text).not.toContain(secretValue);
    expect(text).toMatch(/not assembled/i);
  });

  it('reports success when the bundle assembled', () => {
    const readings: CredentialFieldReading[] = [
      { provider: 'max', itemName: 'Max', field: 'username', value: 'u' },
      { provider: 'max', itemName: 'Max', field: 'password', value: 'p' },
    ];
    const { report } = assembleBundle(readings, 'ynab-token', '2026-07-24T00:00:00.000Z');
    const text = formatMigrationReport(report);
    expect(text).toMatch(/assembled successfully/i);
    expect(text).toContain('accessToken:OK');
    expect(text).not.toContain('ynab-token');
  });
});

describe('verifyRoundTrip', () => {
  const MAX_ENTRY = { provider: 'max' as const, fields: { username: SECRET, password: SECRET } };
  const ISRACARD_ENTRY = {
    provider: 'isracard' as const,
    fields: { id: SECRET, card6Digits: SECRET, password: SECRET },
  };

  it('reports ok:true with no mismatches when the reparsed bundle matches exactly (happy path)', () => {
    const original = bundle({ Max: MAX_ENTRY, 'Isracard-Alex': ISRACARD_ENTRY });
    const reparsed = bundle({ Max: MAX_ENTRY, 'Isracard-Alex': ISRACARD_ENTRY });
    expect(verifyRoundTrip(original, reparsed)).toEqual({ ok: true, mismatches: [] });
  });

  it('flags a bank item missing from the reparsed note', () => {
    const original = bundle({ Max: MAX_ENTRY, 'Isracard-Alex': ISRACARD_ENTRY });
    const reparsed = bundle({ Max: MAX_ENTRY });

    const result = verifyRoundTrip(original, reparsed);

    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual(['banks["Isracard-Alex"]: missing from the reparsed note']);
  });

  it('flags a field missing from an item in the reparsed note', () => {
    const original = bundle({ Max: MAX_ENTRY });
    const reparsed = bundle({ Max: { provider: 'max', fields: { username: SECRET } } });

    const result = verifyRoundTrip(original, reparsed);

    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual([
      'banks["Max"].fields["password"]: missing from the reparsed note',
    ]);
  });

  it('flags an extra field present on an item in the reparsed note but not the original', () => {
    const original = bundle({ Max: { provider: 'max', fields: { username: SECRET } } });
    const reparsed = bundle({ Max: MAX_ENTRY }); // reparsed also has "password"

    const result = verifyRoundTrip(original, reparsed);

    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual([
      'banks["Max"].fields["password"]: present in the reparsed note but not in the original bundle',
    ]);
  });

  it('flags a field whose VALUE differs between original and reparsed, naming the field but never the value', () => {
    const original = bundle({ Max: MAX_ENTRY });
    const reparsed = bundle({
      Max: { provider: 'max', fields: { username: SECRET, password: 'CORRUPTED-VALUE' } },
    });

    const result = verifyRoundTrip(original, reparsed);

    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual(['banks["Max"].fields["password"]: value differs']);
    expect(JSON.stringify(result.mismatches)).not.toContain(SECRET);
    expect(JSON.stringify(result.mismatches)).not.toContain('CORRUPTED-VALUE');
  });

  it('flags a differing per-item provider, naming the item but never a value', () => {
    const original = bundle({ Max: MAX_ENTRY });
    const reparsed = bundle({ Max: { provider: 'visaCal', fields: MAX_ENTRY.fields } });

    const result = verifyRoundTrip(original, reparsed);

    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual(['banks["Max"].provider: value differs']);
  });

  it('flags a differing ynab access token value (both present, just different), naming it but never a value', () => {
    const original = bundle({ Max: MAX_ENTRY }, SECRET);
    const reparsed = bundle({ Max: MAX_ENTRY }, 'A-DIFFERENT-TOKEN-VALUE');

    const result = verifyRoundTrip(original, reparsed);

    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual(['ynab.accessToken: value differs']);
    expect(JSON.stringify(result.mismatches)).not.toContain(SECRET);
    expect(JSON.stringify(result.mismatches)).not.toContain('A-DIFFERENT-TOKEN-VALUE');
  });

  it('value-corrupted note: reports mismatches named by key only — the sentinel value never appears anywhere in the output', () => {
    const original = bundle({ Max: MAX_ENTRY, 'Isracard-Alex': ISRACARD_ENTRY });
    const reparsed = bundle(
      {
        Max: { provider: 'max', fields: { username: SECRET, password: 'wrong-password' } },
        'Isracard-Alex': ISRACARD_ENTRY,
      },
      'wrong-ynab-token'
    );

    const result = verifyRoundTrip(original, reparsed);

    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual(
      expect.arrayContaining([
        'banks["Max"].fields["password"]: value differs',
        'ynab.accessToken: value differs',
      ])
    );
    expect(JSON.stringify(result.mismatches)).not.toContain(SECRET);
    expect(JSON.stringify(result.mismatches)).not.toContain('wrong-password');
    expect(JSON.stringify(result.mismatches)).not.toContain('wrong-ynab-token');
  });

  it('flags an extra bank item present in the reparsed note but not the original', () => {
    const original = bundle({ Max: MAX_ENTRY });
    const reparsed = bundle({ Max: MAX_ENTRY, 'Isracard-Alex': ISRACARD_ENTRY });

    const result = verifyRoundTrip(original, reparsed);

    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual([
      'banks["Isracard-Alex"]: present in the reparsed note but not in the original bundle',
    ]);
  });

  it('flags a missing ynab access token in the reparsed note', () => {
    const original = bundle({ Max: MAX_ENTRY });
    const reparsed = bundle({ Max: MAX_ENTRY }, '');

    const result = verifyRoundTrip(original, reparsed);

    expect(result.ok).toBe(false);
    expect(result.mismatches).toContain('ynab.accessToken: missing from the reparsed note');
  });

  it('never puts a secret value anywhere in the mismatches list — names only', () => {
    const original = bundle({ Max: MAX_ENTRY, 'Isracard-Alex': ISRACARD_ENTRY });
    const reparsed = bundle({ Max: { provider: 'max', fields: { username: SECRET } } }, '');

    const result = verifyRoundTrip(original, reparsed);

    expect(result.ok).toBe(false);
    expect(result.mismatches.length).toBeGreaterThan(0);
    expect(JSON.stringify(result.mismatches)).not.toContain(SECRET);
  });
});

describe('carryOverPreviousFields', () => {
  const PHONE = '+972501234567';
  const ONEZERO_FRESH = {
    provider: 'oneZero' as const,
    fields: { email: 'e', password: SECRET, otpLongTermToken: 'fresh-token' },
  };
  const ONEZERO_PREVIOUS = {
    provider: 'oneZero' as const,
    fields: { email: 'e', password: SECRET, otpLongTermToken: 'old-token', phone: PHONE },
  };

  it('keeps the phone the app wrote into the OneZero item of the note being replaced', () => {
    const fresh = bundle({ OneZero: ONEZERO_FRESH });

    const { bundle: merged, carried } = carryOverPreviousFields(fresh, {
      OneZero: ONEZERO_PREVIOUS,
    });

    expect(merged.banks.OneZero!.fields).toEqual({
      email: 'e',
      password: SECRET,
      otpLongTermToken: 'fresh-token',
      phone: PHONE,
    });
    expect(carried).toEqual([{ itemName: 'OneZero', field: 'phone' }]);
  });

  it('keeps ANY field the fresh readings lack, for any provider: no list to keep in step', () => {
    const fresh = bundle({ Max: { provider: 'max', fields: { username: 'u', password: 'p' } } });

    const { bundle: merged, carried } = carryOverPreviousFields(fresh, {
      Max: { provider: 'max', fields: { username: 'old-u', password: 'old-p', branch: '12' } },
    });

    expect(merged.banks.Max!.fields).toEqual({ username: 'u', password: 'p', branch: '12' });
    expect(carried).toEqual([{ itemName: 'Max', field: 'branch' }]);
  });

  it('a fresh reading always wins over the previous note', () => {
    const fresh = bundle({
      OneZero: { ...ONEZERO_FRESH, fields: { ...ONEZERO_FRESH.fields, phone: '+972509999999' } },
    });

    const { bundle: merged, carried } = carryOverPreviousFields(fresh, {
      OneZero: ONEZERO_PREVIOUS,
    });

    expect(merged.banks.OneZero!.fields.phone).toBe('+972509999999');
    expect(merged.banks.OneZero!.fields.otpLongTermToken).toBe('fresh-token');
    expect(carried).toEqual([]);
  });

  it('never resurrects an item the fresh bundle no longer has', () => {
    const fresh = bundle({ Max: { provider: 'max', fields: { username: 'u', password: 'p' } } });

    const { bundle: merged, carried } = carryOverPreviousFields(fresh, {
      OneZero: ONEZERO_PREVIOUS,
    });

    expect(Object.keys(merged.banks)).toEqual(['Max']);
    expect(carried).toEqual([]);
  });

  it('does not carry across a provider change under the same item name', () => {
    const fresh = bundle({
      OneZero: { provider: 'max', fields: { username: 'u', password: 'p' } },
    });

    const { bundle: merged, carried } = carryOverPreviousFields(fresh, {
      OneZero: ONEZERO_PREVIOUS,
    });

    expect(merged.banks.OneZero!.fields).toEqual({ username: 'u', password: 'p' });
    expect(carried).toEqual([]);
  });

  it('keeps a field whose name is also an Object.prototype member (constructor, toString)', () => {
    const fresh = bundle({ Max: { provider: 'max', fields: { username: 'u', password: 'p' } } });

    const { bundle: merged, carried } = carryOverPreviousFields(fresh, {
      Max: { provider: 'max', fields: { constructor: 'c', toString: 't' } },
    });

    expect(Object.hasOwn(merged.banks.Max!.fields, 'constructor')).toBe(true);
    expect(merged.banks.Max!.fields.toString).toBe('t');
    expect(carried.map((c) => c.field).sort()).toEqual(['constructor', 'toString']);
  });

  it('skips a blank previous value', () => {
    const fresh = bundle({ OneZero: ONEZERO_FRESH });

    const { bundle: merged, carried } = carryOverPreviousFields(fresh, {
      OneZero: { ...ONEZERO_PREVIOUS, fields: { ...ONEZERO_PREVIOUS.fields, phone: '   ' } },
    });

    expect(merged.banks.OneZero!.fields).not.toHaveProperty('phone');
    expect(carried).toEqual([]);
  });

  it('leaves both inputs untouched and reports names only, never a value', () => {
    const fresh = bundle({ OneZero: ONEZERO_FRESH });
    const previous = { OneZero: ONEZERO_PREVIOUS };
    const freshBefore = JSON.stringify(fresh);
    const previousBefore = JSON.stringify(previous);

    const { carried } = carryOverPreviousFields(fresh, previous);

    expect(JSON.stringify(fresh)).toBe(freshBefore);
    expect(JSON.stringify(previous)).toBe(previousBefore);
    expect(JSON.stringify(carried)).not.toContain(PHONE);
  });
});

describe('carryOverPreviousFields: the OneZero token the app saved in the note', () => {
  // The in-app Refresh token saves the long-lived idToken to the note only, so the per-item
  // entry still holds whatever it held before (usually a spent single-use OTP token).
  const ID_TOKEN = oneZeroJwt();
  const NEWER_ID_TOKEN = oneZeroJwt({ iat: 1_764_000_000 });
  const SPENT_OTP_TOKEN = oneZeroJwt({ tokenType: 'otpToken', exp: 1_763_086_400 });

  const oneZero = (otpLongTermToken: string) => ({
    provider: 'oneZero' as const,
    fields: { email: 'e', password: SECRET, otpLongTermToken },
  });

  it("keeps the note's idToken over a per-item OTP token", () => {
    const fresh = bundle({ OneZero: oneZero(SPENT_OTP_TOKEN) });

    const { bundle: merged, carried } = carryOverPreviousFields(fresh, {
      OneZero: oneZero(ID_TOKEN),
    });

    expect(merged.banks.OneZero!.fields.otpLongTermToken).toBe(ID_TOKEN);
    expect(carried).toEqual([{ itemName: 'OneZero', field: 'otpLongTermToken' }]);
  });

  it("keeps the note's idToken over a per-item value that is not a JWT", () => {
    const fresh = bundle({ OneZero: oneZero('opaque-legacy-token') });

    const { bundle: merged } = carryOverPreviousFields(fresh, { OneZero: oneZero(ID_TOKEN) });

    expect(merged.banks.OneZero!.fields.otpLongTermToken).toBe(ID_TOKEN);
  });

  it("keeps the note's idToken over an older per-item idToken", () => {
    const fresh = bundle({ OneZero: oneZero(ID_TOKEN) });

    const { bundle: merged, carried } = carryOverPreviousFields(fresh, {
      OneZero: oneZero(NEWER_ID_TOKEN),
    });

    expect(merged.banks.OneZero!.fields.otpLongTermToken).toBe(NEWER_ID_TOKEN);
    expect(carried).toEqual([{ itemName: 'OneZero', field: 'otpLongTermToken' }]);
  });

  it("takes a per-item idToken issued after the note's (scripts/onezero-get-token.ts)", () => {
    const fresh = bundle({ OneZero: oneZero(NEWER_ID_TOKEN) });

    const { bundle: merged, carried } = carryOverPreviousFields(fresh, {
      OneZero: oneZero(ID_TOKEN),
    });

    expect(merged.banks.OneZero!.fields.otpLongTermToken).toBe(NEWER_ID_TOKEN);
    expect(carried).toEqual([]);
  });

  describe('two idTokens, one without an issue time (iat)', () => {
    const NO_IAT_ID_TOKEN = oneZeroJwt({ iat: undefined });

    it("keeps the note's dated idToken over an undated per-item one", () => {
      const fresh = bundle({ OneZero: oneZero(NO_IAT_ID_TOKEN) });

      const { bundle: merged, carried } = carryOverPreviousFields(fresh, {
        OneZero: oneZero(ID_TOKEN),
      });

      expect(merged.banks.OneZero!.fields.otpLongTermToken).toBe(ID_TOKEN);
      expect(carried).toEqual([{ itemName: 'OneZero', field: 'otpLongTermToken' }]);
    });

    it("takes the per-item idToken when the note's has no issue time to compare", () => {
      const fresh = bundle({ OneZero: oneZero(ID_TOKEN) });

      const { bundle: merged, carried } = carryOverPreviousFields(fresh, {
        OneZero: oneZero(NO_IAT_ID_TOKEN),
      });

      expect(merged.banks.OneZero!.fields.otpLongTermToken).toBe(ID_TOKEN);
      expect(carried).toEqual([]);
    });
  });

  it('takes the per-item token when the note holds no idToken', () => {
    const fresh = bundle({ OneZero: oneZero(ID_TOKEN) });

    const { bundle: merged, carried } = carryOverPreviousFields(fresh, {
      OneZero: oneZero(SPENT_OTP_TOKEN),
    });

    expect(merged.banks.OneZero!.fields.otpLongTermToken).toBe(ID_TOKEN);
    expect(carried).toEqual([]);
  });

  it('reports nothing when both hold the same token', () => {
    const fresh = bundle({ OneZero: oneZero(ID_TOKEN) });

    const { carried } = carryOverPreviousFields(fresh, { OneZero: oneZero(ID_TOKEN) });

    expect(carried).toEqual([]);
  });

  it("applies only to OneZero: another provider's otpLongTermToken-named field is not kept", () => {
    const fresh = bundle({
      Max: { provider: 'max', fields: { username: 'u', password: 'p', otpLongTermToken: 'x' } },
    });

    const { bundle: merged } = carryOverPreviousFields(fresh, {
      Max: {
        provider: 'max',
        fields: { username: 'u', password: 'p', otpLongTermToken: ID_TOKEN },
      },
    });

    expect(merged.banks.Max!.fields.otpLongTermToken).toBe('x');
  });

  it('never puts a token value in the report', () => {
    const fresh = bundle({ OneZero: oneZero(SPENT_OTP_TOKEN) });

    const { carried } = carryOverPreviousFields(fresh, { OneZero: oneZero(ID_TOKEN) });

    expect(JSON.stringify(carried)).not.toContain(ID_TOKEN);
    expect(JSON.stringify(carried)).not.toContain(SPENT_OTP_TOKEN);
  });
});

describe('previousBankEntries', () => {
  it('reads the bank items of a note even when a required field is missing (the usual reason for --force)', () => {
    // parseCredentialBundle would reject this note: OneZero lacks otpLongTermToken.
    const raw = JSON.stringify({
      schemaVersion: 1,
      updatedAt: 'not checked',
      banks: { OneZero: { provider: 'oneZero', fields: { email: 'e', phone: '+972501234567' } } },
    });

    expect(previousBankEntries(raw)).toEqual({
      OneZero: { provider: 'oneZero', fields: { email: 'e', phone: '+972501234567' } },
    });
  });

  it('skips a malformed item and keeps only string field values', () => {
    const raw = JSON.stringify({
      banks: {
        Good: { provider: 'max', fields: { username: 'u', count: 3, nested: { x: 1 } } },
        NoProvider: { fields: { a: 'b' } },
        NoFields: { provider: 'max' },
        Scalar: 'x',
      },
    });

    expect(previousBankEntries(raw)).toEqual({
      Good: { provider: 'max', fields: { username: 'u' } },
    });
  });

  it('skips a __proto__ item or field instead of re-prototyping the maps it builds', () => {
    // JSON.parse makes "__proto__" an OWN key; assigning it into a plain object would swap
    // that object's prototype and drop the entry without a word.
    const raw =
      '{"banks":{"__proto__":{"provider":"max","fields":{"a":"b"}},' +
      '"Max":{"provider":"max","fields":{"__proto__":"x","u":"v"}}}}';

    const banks = previousBankEntries(raw)!;

    expect(Object.keys(banks)).toEqual(['Max']);
    expect(Object.getPrototypeOf(banks)).toBe(Object.prototype);
    expect(Object.keys(banks.Max!.fields)).toEqual(['u']);
    expect(Object.getPrototypeOf(banks.Max!.fields)).toBe(Object.prototype);
  });

  it.each([
    ['not JSON', '{ not json'],
    ['a JSON array', '[]'],
    ['no banks object', JSON.stringify({ banks: 'x' })],
  ])('returns null, never throws, for %s', (_label, raw) => {
    expect(previousBankEntries(raw)).toBeNull();
  });
});
