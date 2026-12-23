import { describe, it, expect } from '@jest/globals';
import { planCredentialSources, type AccountsCredentialConfig } from './credential-plan.js';
import { CredentialConfigError } from './types.js';

/** The app's own vault and token-item prefix, as `resolveNoteLocation` gives them. */
const LOC = { vault: 'App', item: 'Creds' };

const isracard = (itemName: string) => ({ provider: 'isracard', itemName });

function configError(config: AccountsCredentialConfig, loc = LOC): CredentialConfigError {
  let caught: unknown;
  try {
    planCredentialSources(config, loc);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CredentialConfigError);
  return caught as CredentialConfigError;
}

describe('planCredentialSources', () => {
  it('accounts on one login plan it once', () => {
    const plan = planCredentialSources(
      { mappings: [isracard('Isracard-Alex'), isracard('Isracard-Alex')] },
      LOC
    );
    expect(plan.logins.map((l) => l.itemName)).toEqual(['Isracard-Alex']);
  });

  it('with no logins: the item named after the login, in the app vault, standard fields', () => {
    const plan = planCredentialSources(
      { mappings: [isracard('Isracard-Alex'), { provider: 'visaCal' }] },
      LOC
    );
    expect(plan).toEqual({
      logins: [
        {
          itemName: 'Isracard-Alex',
          provider: 'isracard',
          refs: {
            id: 'op://App/Isracard-Alex/id',
            card6Digits: 'op://App/Isracard-Alex/card6Digits',
            password: 'op://App/Isracard-Alex/password',
          },
        },
        {
          itemName: 'CAL',
          provider: 'visaCal',
          refs: { username: 'op://App/CAL/username', password: 'op://App/CAL/password' },
        },
      ],
      ynabTokenRef: 'op://App/ynab_api_token/password',
      tokenItemRef: null,
    });
  });

  it('each login may be in its own vault', () => {
    const plan = planCredentialSources(
      {
        mappings: [
          isracard('Isracard-Alex'),
          isracard('Isracard-Sam'),
          { provider: 'visaCal' },
          { provider: 'max' },
        ],
        logins: {
          'Isracard-Alex': { vault: 'Alex' },
          'Isracard-Sam': {
            vault: 'Sam',
            item: 'Isracard website',
            fields: { id: 'username', card6Digits: 'cardnum' },
          },
          Max: { item: 'Max website' },
        },
      },
      LOC
    );
    expect(plan.logins.map((l) => l.refs)).toEqual([
      {
        id: 'op://Alex/Isracard-Alex/id',
        card6Digits: 'op://Alex/Isracard-Alex/card6Digits',
        password: 'op://Alex/Isracard-Alex/password',
      },
      {
        id: 'op://Sam/Isracard website/username',
        card6Digits: 'op://Sam/Isracard website/cardnum',
        password: 'op://Sam/Isracard website/password',
      },
      { username: 'op://App/CAL/username', password: 'op://App/CAL/password' },
      { username: 'op://App/Max website/username', password: 'op://App/Max website/password' },
    ]);
  });

  it("a OneZero login reads no token from its item: the token item is the app's own", () => {
    const plan = planCredentialSources(
      { mappings: [{ provider: 'oneZero' }], logins: { OneZero: { vault: 'Alex' } } },
      LOC
    );
    expect(plan.logins[0]?.refs).toEqual({
      email: 'op://Alex/OneZero/email',
      password: 'op://Alex/OneZero/password',
    });
    expect(plan.tokenItemRef).toBe('op://App/Creds-tokens/tokens');
  });

  it('no accounts: only the YNAB token', () => {
    expect(planCredentialSources({ mappings: [] }, LOC)).toEqual({
      logins: [],
      ynabTokenRef: 'op://App/ynab_api_token/password',
      tokenItemRef: null,
    });
  });

  it('YNAB_TOKEN_REF moves the YNAB token, and a malformed one is refused', () => {
    const at = (ynabTokenRef: string) => ({ ...LOC, ynabTokenRef });
    expect(planCredentialSources({ mappings: [] }, at('op://Alex/YNAB/token')).ynabTokenRef).toBe(
      'op://Alex/YNAB/token'
    );
    expect(configError({ mappings: [] }, at('op://Alex/YNAB')).message).toMatch(/YNAB_TOKEN_REF/);
  });
});

describe('a mistake in logins is refused, never read past', () => {
  const mappings = [isracard('Isracard-Alex')];

  it('a key that no account uses', () => {
    const { message } = configError({ mappings, logins: { 'Isracrad-Alex': { vault: 'Alex' } } });
    expect(message).toContain('"Isracrad-Alex"');
    expect(message).toContain('matches no account');
    expect(message).toContain('Isracard-Alex');
  });

  it('a misspelt key inside an entry (the file check only warns about it)', () => {
    const logins = { 'Isracard-Alex': { valut: 'Alex' } } as AccountsCredentialConfig['logins'];
    const { message } = configError({ mappings, logins });
    expect(message).toContain('"Isracard-Alex"');
    expect(message).toContain('"valut"');
    expect(message).toContain('vault, item, fields');
  });

  it('a field the provider does not have', () => {
    const { message } = configError({
      mappings,
      logins: { 'Isracard-Alex': { fields: { idd: 'username' } } },
    });
    expect(message).toContain('"Isracard-Alex"');
    expect(message).toContain('"idd"');
    expect(message).toContain('id, card6Digits, password');
  });

  it("OneZero's token, which the app keeps itself", () => {
    const { message } = configError({
      mappings: [{ provider: 'oneZero' }],
      logins: { OneZero: { fields: { otpLongTermToken: 'token' } } },
    });
    expect(message).toContain('"otpLongTermToken"');
    expect(message).toContain('the app keeps that token itself');
  });

  it('one login name used by two providers', () => {
    const { message } = configError({
      mappings: [isracard('Cards'), { provider: 'amex', itemName: 'Cards' }],
    });
    expect(message).toMatch(/"Cards".*isracard.*amex/);
  });

  it('a name op cannot take names the login, not the value', () => {
    const { message } = configError({
      mappings: [{ provider: 'max', itemName: 'Max & Co' }],
    });
    expect(message).toMatch(/Invalid 1Password item name/);
    expect(message).toContain('ID');
  });
});
