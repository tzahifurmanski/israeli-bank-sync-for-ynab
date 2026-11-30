import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { OpTimeoutError, __opExecWithTimeoutForTests, type OpExec } from './op-exec.js';
import {
  parseCredentialBundle,
  loadCredentialBundle,
  collectSecretValues,
} from './credential-store.js';
import { CredentialBundleParseError, CredentialReadError } from './types.js';
import { fakeVault } from './test-support/fake-exec.js';

const VALID_BUNDLE = {
  schemaVersion: 1,
  updatedAt: '2026-07-24T00:00:00.000Z',
  ynab: { accessToken: 'ynab-secret-token' },
  banks: {
    Max: { provider: 'max', fields: { username: 'user@example.com', password: 'max-pw' } },
    'Isracard-Alex': {
      provider: 'isracard',
      fields: { id: '123456789', card6Digits: '123456', password: 'isracard-pw' },
    },
  },
};

function validJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...VALID_BUNDLE, ...overrides });
}

/** A recording fake for the injectable `exec` — mirrors the manual-fake style used across src/sync/*.test.ts. */
function fakeExec(returnValue: string | (() => string)): {
  exec: (cmd: string, args: string[]) => string;
  calls: Array<{ cmd: string; args: string[] }>;
} {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  return {
    calls,
    exec: (cmd, args) => {
      calls.push({ cmd, args });
      return typeof returnValue === 'function' ? returnValue() : returnValue;
    },
  };
}

describe('parseCredentialBundle', () => {
  it('parses a valid bundle', () => {
    const bundle = parseCredentialBundle(validJson());
    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.ynab.accessToken).toBe('ynab-secret-token');
    expect(bundle.banks['Max']?.provider).toBe('max');
    expect(bundle.banks['Max']?.fields.username).toBe('user@example.com');
    expect(bundle.banks['Isracard-Alex']?.fields.card6Digits).toBe('123456');
  });

  it('throws a generic message on bad JSON, never echoing the raw input or JSON.parse internals', () => {
    const secretLookingGarbage = 'this is not json password=hunter2 {{{';
    try {
      parseCredentialBundle(secretLookingGarbage);
      throw new Error('expected parseCredentialBundle to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(CredentialBundleParseError);
      const message = (error as Error).message;
      expect(message).not.toContain('hunter2');
      expect(message).not.toContain(secretLookingGarbage);
      // Node's JSON.parse message quotes a snippet of the source ("Unexpected token ... in JSON
      // at position N") — make sure we never forward that either.
      expect(message).not.toMatch(/position \d+/);
    }
  });

  it('rejects an unparseable-as-object root value (e.g. a bare JSON string)', () => {
    expect(() => parseCredentialBundle('"just a string"')).toThrow(CredentialBundleParseError);
  });

  it('rejects the wrong schemaVersion without echoing its value (a corrupted bundle could carry a secret there)', () => {
    const secretLookingValue = 'hunter2-not-a-real-schema-version';
    expect(() => parseCredentialBundle(validJson({ schemaVersion: secretLookingValue }))).toThrow(
      CredentialBundleParseError
    );
    try {
      parseCredentialBundle(validJson({ schemaVersion: secretLookingValue }));
      throw new Error('expected parseCredentialBundle to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(CredentialBundleParseError);
      const message = (error as Error).message;
      expect(message).toMatch(/schemaVersion/);
      expect(message).not.toContain(secretLookingValue);
    }
  });

  it('rejects a missing ynab.accessToken', () => {
    expect(() => parseCredentialBundle(validJson({ ynab: {} }))).toThrow(
      CredentialBundleParseError
    );
  });

  it('rejects an empty ynab.accessToken', () => {
    expect(() => parseCredentialBundle(validJson({ ynab: { accessToken: '' } }))).toThrow(
      CredentialBundleParseError
    );
  });

  it('rejects a missing updatedAt', () => {
    const noStamp = Object.fromEntries(
      Object.entries(VALID_BUNDLE).filter(([k]) => k !== 'updatedAt')
    );
    expect(() => parseCredentialBundle(JSON.stringify(noStamp))).toThrow(
      '"updatedAt" is missing or not a parseable timestamp'
    );
  });

  it('rejects a non-timestamp updatedAt', () => {
    expect(() => parseCredentialBundle(validJson({ updatedAt: 'yesterday' }))).toThrow(
      '"updatedAt" is missing or not a parseable timestamp'
    );
  });

  it.each<{ name: string; overrides: Record<string, unknown> }>([
    { name: '"banks" is a string, not an object', overrides: { banks: 'not-an-object' } },
    { name: '"banks" is an array, not an object', overrides: { banks: [] } },
    { name: '"banks" is null', overrides: { banks: null } },
  ])('rejects when $name', ({ overrides }) => {
    expect(() => parseCredentialBundle(validJson(overrides))).toThrow(CredentialBundleParseError);
    try {
      parseCredentialBundle(validJson(overrides));
      throw new Error('expected parseCredentialBundle to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(CredentialBundleParseError);
      expect((error as Error).message).toMatch(/"banks" is not a JSON object/);
    }
  });

  it.each<{ name: string; entry: unknown }>([
    { name: 'a string', entry: 'not-an-object' },
    { name: 'an array', entry: [] },
    { name: 'null', entry: null },
  ])('rejects a bank entry that is $name, naming the itemName', ({ entry }) => {
    const json = validJson({ banks: { Bogus: entry } });
    try {
      parseCredentialBundle(json);
      throw new Error('expected parseCredentialBundle to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(CredentialBundleParseError);
      const message = (error as Error).message;
      expect(message).toContain('Bogus');
      expect(message).toMatch(/is not a JSON object/);
    }
  });

  it('rejects a bank entry with an unknown provider, naming the itemName and provider', () => {
    const json = validJson({
      banks: { Bogus: { provider: 'not-a-real-provider', fields: {} } },
    });
    try {
      parseCredentialBundle(json);
      throw new Error('expected parseCredentialBundle to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(CredentialBundleParseError);
      const message = (error as Error).message;
      expect(message).toContain('Bogus');
      expect(message).toContain('not-a-real-provider');
    }
  });

  it('rejects a bank entry missing a required field, naming the itemName and field', () => {
    const json = validJson({
      banks: { Max: { provider: 'max', fields: { username: 'user@example.com' } } }, // missing password
    });
    try {
      parseCredentialBundle(json);
      throw new Error('expected parseCredentialBundle to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(CredentialBundleParseError);
      const message = (error as Error).message;
      expect(message).toContain('Max');
      expect(message).toContain('password');
    }
  });

  it('rejects a bank entry with an empty-string required field', () => {
    const json = validJson({
      banks: { Max: { provider: 'max', fields: { username: 'user@example.com', password: '' } } },
    });
    expect(() => parseCredentialBundle(json)).toThrow(CredentialBundleParseError);
  });

  it('preserves extra fields beyond what CREDENTIAL_FIELDS requires', () => {
    const json = validJson({
      banks: {
        Max: {
          provider: 'max',
          fields: { username: 'u', password: 'p', someFutureField: 'kept' },
        },
      },
    });
    const bundle = parseCredentialBundle(json);
    expect(bundle.banks['Max']?.fields.someFutureField).toBe('kept');
  });

  it('redacts an accidental JSON.stringify(bundle) via a non-enumerable toJSON', () => {
    const bundle = parseCredentialBundle(validJson());
    expect(JSON.stringify(bundle)).toBe('"[REDACTED CredentialBundle]"');
    // Non-enumerable: doesn't leak into Object.keys/for-in, and a *copy* of the bundle's own
    // enumerable properties (spread / Object.assign) does NOT inherit the redaction — proving
    // the guard is a defense-in-depth backstop, not the primary control.
    expect(Object.keys(bundle)).not.toContain('toJSON');
    expect(JSON.stringify({ ...bundle })).not.toBe('"[REDACTED CredentialBundle]"');
  });

  it('redacts console.log/util.inspect(bundle) too, which bypass toJSON entirely', () => {
    const bundle = parseCredentialBundle(validJson());
    // util.inspect (what console.log uses under the hood) never calls toJSON — only the
    // well-known `Symbol.for('nodejs.util.inspect.custom')` symbol controls its output — so this
    // is a distinct guard from the JSON.stringify one above and needs its own regression test.
    expect(inspect(bundle)).toBe('[REDACTED CredentialBundle]');
    expect(inspect(bundle)).not.toContain('ynab-secret-token');
    expect(inspect(bundle)).not.toContain('max-pw');
    // Same backstop-not-primary-control property as toJSON: a plain copy doesn't inherit it.
    expect(inspect({ ...bundle })).not.toBe('[REDACTED CredentialBundle]');
  });
});

describe('loadCredentialBundle', () => {
  it('issues exactly one `op read` call with the vault/item ref, and returns the parsed bundle', () => {
    const { exec, calls } = fakeExec(validJson());
    const bundle = loadCredentialBundle({ vault: 'MyVault', item: 'MyItem', exec });

    expect(calls).toEqual([{ cmd: 'op', args: ['read', 'op://MyVault/MyItem/credentials'] }]);
    expect(bundle.ynab.accessToken).toBe('ynab-secret-token');
  });

  it('falls back to YNAB_SYNC_OP_VAULT / YNAB_SYNC_OP_ITEM env vars, then hardcoded defaults', () => {
    const originalVault = process.env.YNAB_SYNC_OP_VAULT;
    const originalItem = process.env.YNAB_SYNC_OP_ITEM;
    try {
      delete process.env.YNAB_SYNC_OP_VAULT;
      delete process.env.YNAB_SYNC_OP_ITEM;
      const defaults = fakeExec(validJson());
      loadCredentialBundle({ exec: defaults.exec });
      expect(defaults.calls).toEqual([
        { cmd: 'op', args: ['read', 'op://YNAB-Automation/YNAB-Sync-Credentials/credentials'] },
      ]);

      process.env.YNAB_SYNC_OP_VAULT = 'EnvVault';
      process.env.YNAB_SYNC_OP_ITEM = 'EnvItem';
      const withEnv = fakeExec(validJson());
      loadCredentialBundle({ exec: withEnv.exec });
      expect(withEnv.calls).toEqual([
        { cmd: 'op', args: ['read', 'op://EnvVault/EnvItem/credentials'] },
      ]);
    } finally {
      if (originalVault === undefined) delete process.env.YNAB_SYNC_OP_VAULT;
      else process.env.YNAB_SYNC_OP_VAULT = originalVault;
      if (originalItem === undefined) delete process.env.YNAB_SYNC_OP_ITEM;
      else process.env.YNAB_SYNC_OP_ITEM = originalItem;
    }
  });

  it('throws a clear, actionable CredentialReadError on op failure, pointing at op signin + the note location', () => {
    const exec = (): string => {
      throw new Error('isn\'t an item in the "YNAB-Automation" vault');
    };
    expect(() => loadCredentialBundle({ exec })).toThrow(/unlock 1password/i);
    try {
      loadCredentialBundle({ exec });
      throw new Error('expected loadCredentialBundle to throw');
    } catch (error) {
      // Typed distinctly from CredentialBundleParseError so a caller (e.g. a web boot gate) can
      // branch positively: op-failure (this) → "unlock 1Password"; parse-failure → "note is
      // malformed" — rather than string-matching the message.
      expect(error).toBeInstanceOf(CredentialReadError);
      expect(error).not.toBeInstanceOf(CredentialBundleParseError);
      const message = (error as Error).message;
      expect(message).toMatch(/op signin/);
      expect(message).toMatch(/YNAB-Sync-Credentials/);
    }
  });

  // DECISIONS #130: two failures in a row during a save can leave the note only under the title
  // the write set it aside as; the reader's error says how to put it back.
  // At boot the reader looks (one listing, only after a missing or ambiguous note)
  // and names what it finds. It never reads the credentials from a copy.
  describe('after a read that found no single note, it lists the vault once and names what is there', () => {
    const ITEM = 'YNAB-Sync-Credentials';
    function readingFrom(
      vault: ReturnType<typeof fakeVault>,
      readError: string
    ): { exec: OpExec; steps: string[] } {
      const steps: string[] = [];
      const exec: OpExec = (cmd, args, input) => {
        steps.push(args[0] === 'read' ? 'read' : (args[1] ?? ''));
        if (args[0] === 'read') throw new Error(readError);
        return vault.exec(cmd, args, input);
      };
      return { exec, steps };
    }
    const message = (exec: OpExec): string => {
      try {
        loadCredentialBundle({ vault: 'V', item: ITEM, exec });
      } catch (error) {
        expect(error).toBeInstanceOf(CredentialReadError);
        return (error as Error).message;
      }
      throw new Error('expected a CredentialReadError');
    };

    it('two notes with the real title: which to keep, by date, and how', () => {
      const vault = fakeVault('V', [
        { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaa', title: ITEM, updatedAt: '2026-11-28T09:00:00Z' },
        { id: 'bbbbbbbbbbbbbbbbbbbbbbbbbb', title: ITEM, updatedAt: '2026-11-28T09:00:05Z' },
      ]);
      const { exec, steps } = readingFrom(
        vault,
        '[ERROR] More than one item matches "YNAB-Sync-Credentials". Try again and specify the item by its ID'
      );

      expect(message(exec)).toBe(
        'Found 2 notes titled "YNAB-Sync-Credentials" in vault "V" (id ' +
          'aaaaaaaaaaaaaaaaaaaaaaaaaa, modified 2026-11-28T09:00:00Z; id ' +
          'bbbbbbbbbbbbbbbbbbbbbbbbbb, modified 2026-11-28T09:00:05Z). Two saves ran at once (for ' +
          'example the migration script while the app was saving). In 1Password, keep the one ' +
          'modified most recently, delete the other (a deleted item stays in Recently Deleted ' +
          'for 30 days), then retry.'
      );
      expect(steps).toEqual(['read', 'list']);
    });

    it('two notes, and a listing that fails too: the same advice, without the ids', () => {
      const { exec } = readingFrom(fakeVault('X'), 'More than one item matches "I".');
      expect(message(exec)).toMatch(
        /^Found more than one note titled "YNAB-Sync-Credentials" in vault "V"\. Two saves ran at once/
      );
    });

    it('a missing note beside a lone "-previous": names it and says to rename it back', () => {
      const vault = fakeVault('V', [
        { id: 'prev-id', title: `${ITEM}-previous`, updatedAt: '2026-11-28T09:00:00Z' },
      ]);
      const { exec, steps } = readingFrom(vault, `"${ITEM}" isn't an item in the "V" vault.`);

      expect(message(exec)).toBe(
        'No "YNAB-Sync-Credentials" note in vault "V", but "YNAB-Sync-Credentials-previous" (id ' +
          'prev-id, modified 2026-11-28T09:00:00Z) is there: a save was interrupted (two failures ' +
          'in a row, or the app stopped in the middle of a save). Rename it to ' +
          '"YNAB-Sync-Credentials" in 1Password, then retry.'
      );
      expect(steps).toEqual(['read', 'list']);
    });

    it('a missing note beside both copies: names both and says which to keep', () => {
      const vault = fakeVault('V', [
        { id: 'prev-id', title: `${ITEM}-previous`, updatedAt: '2026-11-28T09:00:00Z' },
        { id: 'new-id', title: `${ITEM}-new`, updatedAt: '2026-11-01T00:00:00Z' },
      ]);
      const { exec } = readingFrom(vault, `"${ITEM}" isn't an item in the "V" vault.`);

      expect(message(exec)).toBe(
        'No "YNAB-Sync-Credentials" note in vault "V", but "YNAB-Sync-Credentials-previous" (id ' +
          'prev-id, modified 2026-11-28T09:00:00Z) and "YNAB-Sync-Credentials-new" (id new-id, ' +
          'modified 2026-11-01T00:00:00Z) are there: a save was interrupted (two failures in a ' +
          'row, or the app stopped in the middle of a save). Rename the one modified most ' +
          'recently to "YNAB-Sync-Credentials" in 1Password and delete the other (a deleted item ' +
          'stays in Recently Deleted for 30 days), then retry.'
      );
    });

    it('a missing note and no copy either: says so, having looked', () => {
      const { exec, steps } = readingFrom(
        fakeVault('V'),
        `"${ITEM}" isn't an item in the "V" vault.`
      );
      expect(message(exec)).toMatch(
        /^Failed to read credentials from 1Password at op:\/\/V\/YNAB-Sync-Credentials\/credentials\. .* No copy an interrupted save leaves \("YNAB-Sync-Credentials-previous", "YNAB-Sync-Credentials-new"\) is in vault "V" either\. op error: /
      );
      expect(steps).toEqual(['read', 'list']);
    });

    it('a locked 1Password is not listed (no second prompt): the general guidance', () => {
      const { exec, steps } = readingFrom(fakeVault('V'), 'authorization prompt dismissed');
      expect(message(exec)).toMatch(/If it is missing but "YNAB-Sync-Credentials-previous"/);
      expect(steps).toEqual(['read']);
    });
  });

  it('names the copy an interrupted save leaves, and what to do with it', () => {
    const exec = (): string => {
      throw new Error('"YNAB-Sync-Credentials" isn\'t an item in the "YNAB-Automation" vault');
    };
    expect(() => loadCredentialBundle({ vault: 'YNAB-Automation', exec })).toThrow(
      'If it is missing but "YNAB-Sync-Credentials-previous" or "YNAB-Sync-Credentials-new" is ' +
        'there, a save was interrupted: rename that note (the newer one, if both are there) to ' +
        '"YNAB-Sync-Credentials" in 1Password, then retry. op error: "YNAB-Sync-Credentials" ' +
        "isn't an item"
    );
  });

  it('a timed-out read leads with the timeout and names the note, as a CredentialReadError', () => {
    const exec = (): string => {
      throw new OpTimeoutError(120_000);
    };
    let caught: unknown;
    try {
      loadCredentialBundle({ vault: 'V', item: 'I', exec });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CredentialReadError);
    expect((caught as Error).message).toBe(
      '1Password did not answer within 120 seconds, so the app stopped waiting. If 1Password ' +
        'asked you to approve access, approve it (or unlock the 1Password app), then retry. ' +
        '(The app was reading the "I" note in vault "V".)'
    );
  });
});

// The bound end to end, on a REAL child: the production runner (with the test seam's short bound)
// running a stub that never answers. The stub is called by its ABSOLUTE path, never by the bare
// name `op` (under Jest a PATH set here does not reach the child, so `op` would be the real CLI).
(process.platform === 'win32' ? describe.skip : describe)(
  'loadCredentialBundle — an op that hangs',
  () => {
    let dir = '';
    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibs-op-hang-'));
      fs.writeFileSync(
        path.join(dir, 'op'),
        '#!/bin/sh\nif [ "$1" = warm ]; then exit 0; fi\ntrap \'\' TERM\nexec sleep 30\n',
        { mode: 0o755 }
      );
      // Run once first: macOS checks a new executable on its first run, slower than the bound.
      __opExecWithTimeoutForTests(10_000)(path.join(dir, 'op'), ['warm']);
    });
    afterAll(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('fails within the bound with the timeout text, never hanging the caller', () => {
      const bounded = __opExecWithTimeoutForTests(300);
      const exec: OpExec = (cmd, args, input) => {
        expect(cmd).toBe('op');
        return bounded(path.join(dir, 'op'), args, input);
      };

      const began = performance.now();
      expect(() => loadCredentialBundle({ vault: 'V', item: 'I', exec })).toThrow(
        /^1Password did not answer within 0\.3 seconds/
      );
      expect(performance.now() - began).toBeLessThan(2000);
    });
  }
);

describe('collectSecretValues', () => {
  it('returns every bank field value plus the ynab access token, deduped', () => {
    const bundle = parseCredentialBundle(
      validJson({
        banks: {
          Max: { provider: 'max', fields: { username: 'shared-value', password: 'max-pw' } },
          VisaCal: {
            provider: 'visaCal',
            fields: { username: 'shared-value', password: 'visa-pw' },
          },
        },
      })
    );

    const values = collectSecretValues(bundle);
    expect(values.sort()).toEqual(
      ['ynab-secret-token', 'shared-value', 'max-pw', 'visa-pw'].sort()
    );
    // dedup: 'shared-value' appears twice in the bundle but once in the output
    expect(values.filter((v) => v === 'shared-value')).toHaveLength(1);
  });

  it('skips an empty-string value on an extra (non-required) field, so it never poisons the redactor', () => {
    const bundle = parseCredentialBundle(
      validJson({
        banks: {
          Max: {
            provider: 'max',
            fields: { username: 'u', password: 'max-pw', someFutureField: '' },
          },
        },
      })
    );

    const values = collectSecretValues(bundle);
    expect(values).not.toContain('');
    expect(values.sort()).toEqual(['ynab-secret-token', 'u', 'max-pw'].sort());
  });
});
