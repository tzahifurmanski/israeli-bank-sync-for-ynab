import { setOpItemField } from './op-item-field.js';
import { fakeExec } from './test-support/fake-exec.js';

const ITEM_JSON =
  '{"id":"abc","title":"OneZero","fields":[' +
  '{"id":"email","label":"email","type":"STRING","value":"e@x"},' +
  '{"id":"otpLongTermToken","label":"otpLongTermToken","type":"CONCEALED","value":"old"}]}';

describe('setOpItemField', () => {
  it('delivers the value ONLY via stdin to `op item edit --template /dev/stdin` — never argv', () => {
    const { exec, calls } = fakeExec([ITEM_JSON, '']);
    setOpItemField(
      { vault: 'V', item: 'OneZero', field: 'otpLongTermToken', value: 'NEW-hunter2' },
      exec
    );

    expect(calls[0]).toEqual({
      cmd: 'op',
      args: ['item', 'get', 'OneZero', '--vault', 'V', '--format', 'json'],
    });
    expect(calls[1]!.args).toEqual([
      'item',
      'edit',
      'OneZero',
      '--vault',
      'V',
      '--template',
      '/dev/stdin',
    ]);
    for (const c of calls) for (const a of c.args) expect(a).not.toContain('hunter2');

    const sent = JSON.parse(calls[1]!.input!) as {
      id: string;
      fields: Array<Record<string, string>>;
    };
    expect(sent.fields).toContainEqual({
      id: 'otpLongTermToken',
      label: 'otpLongTermToken',
      type: 'CONCEALED',
      value: 'NEW-hunter2',
    });
    expect(sent.fields).toContainEqual({
      id: 'email',
      label: 'email',
      type: 'STRING',
      value: 'e@x',
    });
    expect(sent.id).toBe('abc');
  });

  it('adds the field when the item lacks it', () => {
    const { exec, calls } = fakeExec(['{"id":"abc","title":"OneZero","fields":[]}', '']);
    setOpItemField({ vault: 'V', item: 'OneZero', field: 'otpLongTermToken', value: 'T' }, exec);
    const sent = JSON.parse(calls[1]!.input!) as { fields: Array<Record<string, string>> };
    expect(sent.fields).toEqual([
      { id: 'otpLongTermToken', label: 'otpLongTermToken', type: 'CONCEALED', value: 'T' },
    ]);
  });

  it('throws a generic message on non-JSON `op item get` output, never echoing it', () => {
    const garbage = '{"id":"abc","fields":[{"value":"leaked-secret';
    const { exec, calls } = fakeExec([garbage]);
    let message = '';
    try {
      setOpItemField({ vault: 'V', item: 'OneZero', field: 'f', value: 'v' }, exec);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe('Unexpected non-JSON output from "op item get"');
    expect(message).not.toContain('leaked-secret');
    expect(calls).toHaveLength(1); // no edit attempted
  });

  it('throws when the item JSON has no fields array', () => {
    const { exec } = fakeExec(['{"id":"abc"}']);
    expect(() =>
      setOpItemField({ vault: 'V', item: 'OneZero', field: 'f', value: 'v' }, exec)
    ).toThrow(/did not return an item with a "fields" array/);
  });

  it('rethrows an op failure message-only (no stdout/stderr buffers), never the value', () => {
    const err = Object.assign(new Error('op: not signed in'), { stdout: 'buf' });
    const { exec } = fakeExec([err]);
    let caught: unknown;
    try {
      setOpItemField({ vault: 'V', item: 'OneZero', field: 'f', value: 'SECRET-v' }, exec);
    } catch (e) {
      caught = e;
    }
    expect((caught as Error).message).toBe('op: not signed in');
    expect(caught).not.toHaveProperty('stdout');
  });

  it('fails loud instead of silently taking the first match when the field is ambiguous', () => {
    const dupeItemJson =
      '{"id":"abc","title":"OneZero","fields":[' +
      '{"id":"otpLongTermToken","label":"otpLongTermToken","type":"CONCEALED","value":"old1","section":{"id":"A"}},' +
      '{"id":"otpLongTermToken2","label":"otpLongTermToken","type":"CONCEALED","value":"old2","section":{"id":"B"}}]}';
    const { exec, calls } = fakeExec([dupeItemJson]);
    expect(() =>
      setOpItemField({ vault: 'V', item: 'OneZero', field: 'otpLongTermToken', value: 'NEW' }, exec)
    ).toThrow(/Ambiguous 1Password field/);
    expect(calls).toHaveLength(1); // no edit attempted
  });

  it('validates vault/item/field names before any exec', () => {
    const { exec, calls } = fakeExec([]);
    expect(() => setOpItemField({ vault: 'V;x', item: 'I', field: 'f', value: 'v' }, exec)).toThrow(
      /Invalid 1Password/
    );
    expect(() => setOpItemField({ vault: 'V', item: 'I/x', field: 'f', value: 'v' }, exec)).toThrow(
      /Invalid 1Password/
    );
    expect(() =>
      setOpItemField({ vault: 'V', item: 'I', field: 'bad field', value: 'v' }, exec)
    ).toThrow(/Invalid 1Password/);
    expect(calls).toHaveLength(0);
  });
});
