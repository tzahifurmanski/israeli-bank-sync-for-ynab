import { opFieldRef, OP_REF_PATTERN, parseOpRef, resolveAppLocation } from './op-location.js';

describe('resolveAppLocation', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.YNAB_SYNC_OP_VAULT;
    delete process.env.YNAB_SYNC_OP_ITEM;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('takes an option before the variable, and the variable before the default', () => {
    expect(resolveAppLocation()).toEqual({
      vault: 'YNAB-Automation',
      item: 'YNAB-Sync-Credentials',
    });
    process.env.YNAB_SYNC_OP_VAULT = 'EnvVault';
    process.env.YNAB_SYNC_OP_ITEM = 'EnvItem';
    expect(resolveAppLocation()).toEqual({ vault: 'EnvVault', item: 'EnvItem' });
    expect(resolveAppLocation({ vault: 'V', item: 'I' })).toEqual({ vault: 'V', item: 'I' });
  });
});

describe('opFieldRef', () => {
  it('builds op://<vault>/<item>/<field>', () => {
    expect(opFieldRef({ vault: 'YNAB-Automation', item: 'OneZero', field: 'email' })).toBe(
      'op://YNAB-Automation/OneZero/email'
    );
  });

  it.each([
    ['vault', { vault: 'V"; echo x; "', item: 'OneZero', field: 'email' }],
    ['item', { vault: 'V', item: 'One/Zero', field: 'email' }],
    ['field', { vault: 'V', item: 'OneZero', field: 'em ail' }],
    ['field (leading dash)', { vault: 'V', item: 'OneZero', field: '-x' }],
  ])('refuses a metacharacter in the %s', (_part, ref) => {
    expect(() => opFieldRef(ref)).toThrow(/Invalid 1Password/);
  });
});

describe('parseOpRef', () => {
  it('parses op://vault/item/field', () => {
    expect(parseOpRef('op://Other/YNAB/api_token')).toEqual({
      vault: 'Other',
      item: 'YNAB',
      field: 'api_token',
    });
  });

  it.each(['nope', 'op://V/I', 'op://V/I/F/extra', '', 'op:///I/F'])('rejects %j', (s) => {
    expect(() => parseOpRef(s)).toThrow(
      'Invalid 1Password reference: expected op://<vault>/<item>/<field>'
    );
  });

  it.each([
    ['op://V;x/I/F', 'V;x'],
    ['op://V/I/bad field', 'bad field'],
  ])(
    'rejects %j eagerly (unsafe characters, not just shape) without echoing the input',
    (ref, badSegment) => {
      let thrown: unknown;
      try {
        parseOpRef(ref);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toMatch(/Invalid 1Password/);
      expect((thrown as Error).message).not.toContain(badSegment);
    }
  );

  it('pins OP_REF_PATTERN to the shared op:// ref literal (mirrored independently in src/ynab/ynab-client.ts, which does not import this module)', () => {
    expect(OP_REF_PATTERN.source).toBe(/^op:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.source);
  });
});
