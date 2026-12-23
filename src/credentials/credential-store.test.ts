import { describe, expect, it } from '@jest/globals';
import { inspect } from 'node:util';
import { collectSecretValues, guardBundle } from './credential-store.js';
import type { CredentialBundle } from './types.js';

function makeBundle(banks?: CredentialBundle['banks']): CredentialBundle {
  return {
    schemaVersion: 1,
    updatedAt: '2026-07-24T00:00:00.000Z',
    ynab: { accessToken: 'ynab-secret-token' },
    banks: banks ?? {
      Max: { provider: 'max', fields: { username: 'user@example.com', password: 'max-pw' } },
    },
  };
}

describe('guardBundle', () => {
  it('redacts an accidental JSON.stringify(bundle) via a non-enumerable toJSON', () => {
    const bundle = guardBundle(makeBundle());
    expect(JSON.stringify(bundle)).toBe('"[REDACTED CredentialBundle]"');
    // Non-enumerable: it is not among the keys, and a copy does NOT inherit it, which is why the
    // guard is a backstop and not the control.
    expect(Object.keys(bundle)).not.toContain('toJSON');
    expect(JSON.stringify({ ...bundle })).not.toBe('"[REDACTED CredentialBundle]"');
  });

  it('redacts console.log/util.inspect(bundle) too, which bypass toJSON entirely', () => {
    const bundle = guardBundle(makeBundle());
    expect(inspect(bundle)).toBe('[REDACTED CredentialBundle]');
    expect(inspect({ ...bundle })).not.toBe('[REDACTED CredentialBundle]');
  });

  it('returns the same bundle, its values readable by field', () => {
    const bundle = makeBundle();
    expect(guardBundle(bundle)).toBe(bundle);
    expect(bundle.banks['Max']?.fields.password).toBe('max-pw');
  });
});

describe('collectSecretValues', () => {
  it('returns every bank field value plus the ynab access token, deduped', () => {
    const values = collectSecretValues(
      makeBundle({
        Max: { provider: 'max', fields: { username: 'shared-value', password: 'max-pw' } },
        VisaCal: { provider: 'visaCal', fields: { username: 'shared-value', password: 'visa-pw' } },
      })
    );
    expect(values.sort()).toEqual(
      ['ynab-secret-token', 'shared-value', 'max-pw', 'visa-pw'].sort()
    );
  });

  it('skips an empty value, so it never poisons the redactor', () => {
    const values = collectSecretValues(
      makeBundle({ Max: { provider: 'max', fields: { username: 'u', password: '' } } })
    );
    expect(values.sort()).toEqual(['u', 'ynab-secret-token']);
  });
});
