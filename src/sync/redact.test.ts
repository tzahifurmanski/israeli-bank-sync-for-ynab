import {
  clearRegisteredSecretValues,
  describeError,
  redact,
  registerSecretValues,
} from './redact.js';

describe('redact', () => {
  it('scrubs 1Password op:// references (the scraper/ynab credential error strings)', () => {
    expect(
      redact('Failed to fetch password from op://YNAB-Automation/Max/password. Sign in.')
    ).toBe('Failed to fetch password from op://[redacted]. Sign in.');
  });

  it('scrubs every op:// reference in a string', () => {
    const out = redact('tried op://Vault/Item/a and op://Vault/Item/b');
    expect(out).toBe('tried op://[redacted] and op://[redacted]');
    expect(out).not.toMatch(/Vault/);
  });

  it('scrubs Bearer tokens', () => {
    expect(redact('Authorization: Bearer eyJ.abc-123_DEF')).toBe(
      'Authorization: Bearer [redacted]'
    );
  });

  it('redacts the value of sensitive key=value / key: value pairs, keeping the key', () => {
    expect(redact('password=hunter2')).toBe('password=[redacted]');
    expect(redact('otpLongTermToken: aVeryLongSecretToken123')).toBe(
      'otpLongTermToken: [redacted]'
    );
    expect(redact('"token":"abc.def.ghi"')).toBe('"token":"[redacted]"');
  });

  it('redacts otpCode / otpContext values by key (ephemeral OTP values are never registered)', () => {
    expect(redact('otpCode: 123456')).toBe('otpCode: [redacted]');
    expect(redact('otpContext=abcDEF123ctx')).toBe('otpContext=[redacted]');
    expect(redact('"otpCode":"654321"')).toBe('"otpCode":"[redacted]"');
  });

  it.each([
    ['{"idToken":"eyJhbGciOi.abc.def"}', '{"idToken":"[redacted]"}'],
    ['otpToken=abc123def', 'otpToken=[redacted]'],
    ['sessionToken: s3ss10n', 'sessionToken: [redacted]'],
    ['refresh_token=rt-0f9e8d', 'refresh_token=[redacted]'],
    ['"REFRESH_TOKEN": "rt-0f9e8d"', '"REFRESH_TOKEN": "[redacted]"'],
    ['{"id_token":"eyJx"}', '{"id_token":"[redacted]"}'],
    ['refreshToken=rt-1', 'refreshToken=[redacted]'],
    ['clientSecret: cs-1', 'clientSecret: [redacted]'],
    ['userPassword=pw-1', 'userPassword=[redacted]'],
  ])('redacts the value of a token-like key: %s', (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  it.each([
    'errorType: tokenExpired',
    'tokens=3 fetched',
    'The token is not valid',
    'Refresh token',
    'passwordless: true',
    'secretary: Alex',
    'tokenExpired=true',
  ])('does not touch ordinary text that only looks like a key: %s', (text) => {
    expect(redact(text)).toBe(text);
  });

  it('leaves benign text untouched', () => {
    expect(redact('Fetched 42 transactions for Max - 7101')).toBe(
      'Fetched 42 transactions for Max - 7101'
    );
    expect(redact('HTTP 429 Block Automation')).toBe('HTTP 429 Block Automation');
  });

  it('handles empty / whitespace input', () => {
    expect(redact('')).toBe('');
    expect(redact('   ')).toBe('   ');
  });
});

describe('registerSecretValues / redact value-based redaction', () => {
  afterEach(() => {
    clearRegisteredSecretValues();
  });

  it('redacts a registered value with no key= prefix, anywhere in the string', () => {
    registerSecretValues(['hunter2Secret']);
    expect(redact('login failed for hunter2Secret, retrying')).toBe(
      'login failed for [redacted], retrying'
    );
  });

  it('redacts multiple occurrences of the same registered value', () => {
    registerSecretValues(['hunter2Secret']);
    const out = redact('hunter2Secret sent twice: hunter2Secret');
    expect(out).toBe('[redacted] sent twice: [redacted]');
  });

  it('redacts a registered value that appears mid-word (no word boundary required)', () => {
    registerSecretValues(['abc123']);
    expect(redact('xabc123y')).toBe('x[redacted]y');
  });

  it('redacts a registered value containing regex metacharacters via split/join, not regex', () => {
    registerSecretValues(['p@$$(word)+']);
    expect(redact('rejected credential p@$$(word)+ during login')).toBe(
      'rejected credential [redacted] during login'
    );
  });

  it('ignores registered values shorter than 4 chars', () => {
    registerSecretValues(['abc']);
    expect(redact('abc is not a secret')).toBe('abc is not a secret');
  });

  it('redacts a registered value that is exactly 4 chars (the boundary)', () => {
    registerSecretValues(['abcd']);
    expect(redact('abcd is a secret')).toBe('[redacted] is a secret');
  });

  it('replaces the longest registered value first to avoid a substring remnant', () => {
    // 'abcd12' is a prefix of 'abcd1234'. If the shorter value were replaced
    // first, 'abcd1234' would become '[redacted]34' instead of one clean
    // '[redacted]' — proving ordering matters.
    registerSecretValues(['abcd12', 'abcd1234']);
    expect(redact('token is abcd1234 in the logs')).toBe('token is [redacted] in the logs');
  });

  it('clearRegisteredSecretValues resets the registry', () => {
    registerSecretValues(['hunter2Secret']);
    clearRegisteredSecretValues();
    expect(redact('login failed for hunter2Secret, retrying')).toBe(
      'login failed for hunter2Secret, retrying'
    );
  });

  it('re-registering the same value does not change redact output', () => {
    registerSecretValues(['hunter2Secret']);
    registerSecretValues(['hunter2Secret']);
    expect(redact('hunter2Secret')).toBe('[redacted]');
  });

  it('scrubs a registered value even when it also matches the key=value pattern, leaving no trace', () => {
    registerSecretValues(['hunter2Secret']);
    const out = redact('password=hunter2Secret');
    expect(out).toBe('password=[redacted]');
    expect(out).not.toContain('hunter2Secret');
  });

  it('leaves existing key=value / op:// / Bearer redaction untouched when no values are registered', () => {
    expect(redact('password=hunter2')).toBe('password=[redacted]');
    expect(
      redact('Failed to fetch password from op://YNAB-Automation/Max/password. Sign in.')
    ).toBe('Failed to fetch password from op://[redacted]. Sign in.');
  });
});

describe('describeError', () => {
  afterEach(() => clearRegisteredSecretValues());

  it('returns the message of an Error, redacted', () => {
    expect(describeError(new Error('YNAB API error (401): token=hunter22'))).toBe(
      'YNAB API error (401): token=[redacted]'
    );
  });

  it('stringifies a non-Error throw, redacted', () => {
    expect(describeError('op://YNAB-Automation/x/password rejected')).toBe(
      'op://[redacted] rejected'
    );
  });

  it('scrubs a registered value from the message like redact() does', () => {
    registerSecretValues(['SENTINEL_VALUE']);
    expect(describeError(new Error('login SENTINEL_VALUE failed'))).toBe('login [redacted] failed');
  });
});

describe('a quoted piece of a file that is not valid JSON', () => {
  it('is left out before the text is split into lines', () => {
    let message = '';
    try {
      JSON.parse('{"rows": [1, 2, 3], "x": "y", "p": Planted\\n"Market" }'.replace('\\n', '\n'));
    } catch (error) {
      message = describeError(error);
    }
    expect(message).toMatch(/is not valid JSON$/);
    expect(message.split('\n')).toHaveLength(1);
    expect(message).not.toMatch(/Plan|Mark/);
  });
});
