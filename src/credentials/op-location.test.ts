import { parseOpRef, OP_REF_PATTERN } from './op-location.js';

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

  it('pins OP_REF_PATTERN to the shared op:// ref literal (mirrored independently in mcp-servers/ynab/src/ynab-client.ts, which cannot import this cross-workspace module without dragging child_process into its Jest ESM mock setup)', () => {
    expect(OP_REF_PATTERN.source).toBe(/^op:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.source);
  });
});
