import { noteExists, writeNote, readNoteRaw } from './op-note.js';
import { parseCredentialBundle } from './credential-store.js';
import { PRODUCT_NAME } from '../sync/product.js';
import type { CredentialBundle } from './types.js';
import { OpTimeoutError } from './op-exec.js';
import { FAKE_LIST_EXTRA, fakeExec, fakeVault } from './test-support/fake-exec.js';

// Built via `parseCredentialBundle` (not a plain object literal) so this fixture carries the
// SAME redacted, non-enumerable `toJSON` that a real bundle loaded from 1Password has. A plain
// literal typed as `CredentialBundle` would let `serializeBundle` silently degrade to
// `JSON.stringify(bundle)` without any test noticing (a plain literal has no `toJSON`, so
// `JSON.stringify` on it already returns real content) — using the parsed/redacted fixture makes
// that regression provably fail: `JSON.stringify(bundle)` would return the redaction marker.
const BUNDLE: CredentialBundle = parseCredentialBundle(
  JSON.stringify({
    schemaVersion: 1,
    updatedAt: '2026-07-24T00:00:00.000Z',
    ynab: { accessToken: 'ynab-secret-token' },
    banks: {
      Max: { provider: 'max', fields: { username: 'user@example.com', password: 'max-pw' } },
    },
  })
);

describe('readNoteRaw', () => {
  it('reads the same op:// ref shape as the credential store', () => {
    const { exec, calls } = fakeExec(['{"schemaVersion":1}']);
    const raw = readNoteRaw({ vault: 'V', item: 'I', exec });
    expect(raw).toBe('{"schemaVersion":1}');
    expect(calls).toEqual([{ cmd: 'op', args: ['read', 'op://V/I/credentials'] }]);
  });
});

describe('noteExists', () => {
  it('returns exists:true with the id when `op item get` succeeds', () => {
    const { exec, calls } = fakeExec(['{"id":"abc123","title":"YNAB-Sync-Credentials"}']);
    const result = noteExists({ vault: 'V', item: 'YNAB-Sync-Credentials', exec });
    expect(result).toEqual({ exists: true, id: 'abc123' });
    expect(calls).toEqual([
      {
        cmd: 'op',
        args: ['item', 'get', 'YNAB-Sync-Credentials', '--vault', 'V', '--format', 'json'],
      },
    ]);
  });

  it('returns exists:false when op reports the item is not found ("isn\'t an item")', () => {
    const { exec } = fakeExec([new Error('[ERROR] "Foo" isn\'t an item in the "V" vault.')]);
    expect(noteExists({ vault: 'V', item: 'Foo', exec })).toEqual({ exists: false });
  });

  it('returns exists:false on a case-different "not found" message too', () => {
    const { exec } = fakeExec([new Error('Item NOT FOUND')]);
    expect(noteExists({ vault: 'V', item: 'Foo', exec })).toEqual({ exists: false });
  });

  it('rethrows any other failure (auth/locked vault/network) rather than treating it as not-found', () => {
    const { exec } = fakeExec([new Error('authorization prompt dismissed')]);
    expect(() => noteExists({ vault: 'V', item: 'Foo', exec })).toThrow(
      /authorization prompt dismissed/
    );
  });

  it('throws a generic message on truncated/invalid JSON from `op item get`, never the raw output', () => {
    const secretLookingGarbage = '{"id":"abc","credentials":"hunter2-secret-payload'; // truncated
    try {
      noteExists({ vault: 'V', item: 'Foo', exec: fakeExec([secretLookingGarbage]).exec });
      throw new Error('expected noteExists to throw');
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toBe('Unexpected non-JSON output from "op item get"');
      expect(message).not.toContain('hunter2-secret-payload');
      expect(message).not.toContain(secretLookingGarbage);
      // Node's JSON.parse message quotes a snippet of the source — make sure that's not forwarded either.
      expect(message).not.toMatch(/position \d+/);
    }
  });
});

// DECISIONS #130: the write keeps the note under its real name through every single failure.
const ITEM = 'YNAB-Sync-Credentials';
const ASIDE = 'YNAB-Sync-Credentials-previous';
const LEGACY_NEW = 'YNAB-Sync-Credentials-new';
const OLD_CONTENT = '{"old":"note"}';
const SECRETS = ['ynab-secret-token', 'max-pw'];

/** The bundle JSON `writeNote` stores, to tell the new note from the old one. */
const NEW_CONTENT = JSON.stringify({
  schemaVersion: 1,
  updatedAt: '2026-07-24T00:00:00.000Z',
  ynab: { accessToken: 'ynab-secret-token' },
  banks: { Max: { provider: 'max', fields: { username: 'user@example.com', password: 'max-pw' } } },
});

function writeInto(vault: ReturnType<typeof fakeVault>): unknown {
  try {
    writeNote(BUNDLE, { vault: 'V', item: ITEM, exec: vault.exec });
    return undefined;
  } catch (error) {
    return error;
  }
}

/** Every failure message names titles and ids only: never a value from the bundle. */
function expectNoSecret(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  for (const secret of SECRETS) expect(message).not.toContain(secret);
}

function expectNoSecretOnArgv(vault: ReturnType<typeof fakeVault>): void {
  for (const call of vault.calls) {
    for (const arg of call.args) for (const secret of SECRETS) expect(arg).not.toContain(secret);
  }
}

describe('writeNote — a first write', () => {
  it('creates the note from a stdin template, after one listing', () => {
    const vault = fakeVault('V');

    expect(writeInto(vault)).toBeUndefined();

    expect(vault.steps()).toEqual(['list', 'create']);
    expect(vault.calls[0]!.args).toEqual(['item', 'list', '--vault', 'V', '--format', 'json']);
    const createCall = vault.calls[1]!;
    expect(createCall.args).toEqual(['item', 'create', '--vault', 'V', '--template', '/dev/stdin']);
    expect(vault.titles()).toEqual([ITEM]);

    const template = JSON.parse(createCall.input!) as {
      title: string;
      category: string;
      fields: Array<Record<string, string>>;
    };
    expect(template.title).toBe(ITEM);
    expect(template.category).toBe('SECURE_NOTE');
    const credField = template.fields.find((f) => f['id'] === 'credentials');
    expect(credField!['type']).toBe('CONCEALED');
    // Guards against serializeBundle degrading to JSON.stringify(bundle): BUNDLE is a REAL
    // parsed bundle whose toJSON collapses to the redaction marker.
    expect(credField!['value']).not.toContain('REDACTED');
    expect(JSON.parse(credField!['value']!)).toEqual(JSON.parse(NEW_CONTENT));
    expect(vault.credentialsOf(ITEM)).toBe(credField!['value']);

    const notesField = template.fields.find((f) => f['id'] === 'notesPlain');
    expect(notesField!['purpose']).toBe('NOTES');
    expect(notesField!['type']).toBe('STRING');
    expect(notesField!['value']).toContain(`Managed by ${PRODUCT_NAME}`);
    expect(notesField!['value']).toMatch(/Do not hand-edit/);
    expect(notesField!['value']).toContain(
      'npx tsx scripts/migrate-credentials-to-note.ts --force'
    );
    expectNoSecretOnArgv(vault);
  });

  it('a failed create, the vault looked at afterwards: unchanged, and it says so', () => {
    const vault = fakeVault('V', [], { 1: { error: new Error('network error') } });

    const error = writeInto(vault);

    expect((error as Error).message).toBe(
      'Could not create the "YNAB-Sync-Credentials" note in vault "V". op error: network error'
    );
    expect(vault.steps()).toEqual(['list', 'create', 'list']);
    expect(vault.titles()).toEqual([]);
  });

  it('a create that failed after it landed: the note is there, and the write succeeds', () => {
    const vault = fakeVault('V', [], { 1: { error: new Error('exit 1'), when: 'after' } });

    expect(writeInto(vault)).toBeUndefined();

    expect(vault.steps()).toEqual(['list', 'create', 'list']);
    expect(vault.titles()).toEqual([ITEM]);
  });
});

describe('writeNote — replacing the note', () => {
  const existing = (): ReturnType<typeof fakeVault> =>
    fakeVault('V', [{ id: 'old-id', title: ITEM, credentials: OLD_CONTENT }]);

  it('sets the note aside, creates the new one under the real name, then deletes the old one', () => {
    const vault = existing();

    expect(writeInto(vault)).toBeUndefined();

    expect(vault.steps()).toEqual(['list', 'edit', 'create', 'delete']);
    expect(vault.calls[1]!.args).toEqual([
      'item',
      'edit',
      'old-id',
      `title=${ASIDE}`,
      '--vault',
      'V',
    ]);
    expect((JSON.parse(vault.calls[2]!.input!) as { title: string }).title).toBe(ITEM);
    expect(vault.calls[3]!.args).toEqual(['item', 'delete', 'old-id', '--vault', 'V']);
    expect(vault.titles()).toEqual([ITEM]);
    expect(JSON.parse(vault.credentialsOf(ITEM)!)).toEqual(JSON.parse(NEW_CONTENT));
    expectNoSecretOnArgv(vault);
  });

  // Each step failing in turn, alone, op doing nothing: the vault is looked at again before any
  // claim, and the real name holds the old note or the new one.
  const cases: Array<{
    step: number;
    name: string;
    titles: string[];
    holds: 'old' | 'new';
    message: RegExp;
    steps: string[];
  }> = [
    {
      step: 0,
      name: 'the listing',
      titles: [ITEM],
      holds: 'old',
      message: /^op-failure$/,
      steps: ['list'],
    },
    {
      step: 1,
      name: 'setting the note aside',
      titles: [ITEM],
      holds: 'old',
      message:
        /^Nothing was changed: could not set "YNAB-Sync-Credentials" aside to replace it\. op error: op-failure$/,
      steps: ['list', 'edit', 'list'],
    },
    {
      step: 2,
      name: 'the create',
      titles: [ITEM],
      holds: 'old',
      message:
        /^Nothing was changed: could not create the new "YNAB-Sync-Credentials" note, and the old one is back under its name\. op error: op-failure$/,
      steps: ['list', 'edit', 'create', 'list', 'edit'],
    },
    {
      step: 3,
      name: 'the delete',
      titles: [ITEM, ASIDE],
      holds: 'new',
      message:
        /^The new credentials are saved in "YNAB-Sync-Credentials", but the old copy "YNAB-Sync-Credentials-previous" \(id old-id\) could not be deleted\. Delete it in 1Password \(a deleted item stays in Recently Deleted for 30 days; the next save also removes it\)\. op error: op-failure$/,
      steps: ['list', 'edit', 'create', 'delete', 'list'],
    },
  ];
  for (const c of cases) {
    it(`${c.name} failing leaves the ${c.holds} note under the real name`, () => {
      const vault = fakeVault('V', [{ id: 'old-id', title: ITEM, credentials: OLD_CONTENT }], {
        [c.step]: { error: new Error('op-failure') },
      });

      const error = writeInto(vault);

      expect((error as Error).message).toMatch(c.message);
      expectNoSecret(error);
      expect(vault.steps()).toEqual(c.steps);
      expect(vault.titles()).toEqual([...c.titles].sort());
      if (c.holds === 'old') expect(vault.credentialsOf(ITEM)).toBe(OLD_CONTENT);
      else expect(JSON.parse(vault.credentialsOf(ITEM)!)).toEqual(JSON.parse(NEW_CONTENT));
    });
  }

  // Op can exit non-zero AFTER its change reached 1Password, timeout or not.
  it('a set-aside rename that failed after it landed (not a timeout): the write goes on', () => {
    const vault = fakeVault('V', [{ id: 'old-id', title: ITEM, credentials: OLD_CONTENT }], {
      1: { error: new Error('network error'), when: 'after' },
    });

    expect(writeInto(vault)).toBeUndefined();

    expect(vault.steps()).toEqual(['list', 'edit', 'list', 'create', 'delete']);
    expect(vault.titles()).toEqual([ITEM]);
    expect(JSON.parse(vault.credentialsOf(ITEM)!)).toEqual(JSON.parse(NEW_CONTENT));
  });

  it('a create that failed after it landed (not a timeout): no rename back, one note', () => {
    const vault = fakeVault('V', [{ id: 'old-id', title: ITEM, credentials: OLD_CONTENT }], {
      2: { error: new Error('network error'), when: 'after' },
    });

    expect(writeInto(vault)).toBeUndefined();

    expect(vault.steps()).toEqual(['list', 'edit', 'create', 'list', 'delete']);
    expect(vault.titles()).toEqual([ITEM]);
    expect(JSON.parse(vault.credentialsOf(ITEM)!)).toEqual(JSON.parse(NEW_CONTENT));
  });

  it('a rename back that failed after it landed: the old note is back, and it says so', () => {
    const vault = fakeVault('V', [{ id: 'old-id', title: ITEM, credentials: OLD_CONTENT }], {
      2: { error: new Error('create refused') },
      4: { error: new Error('rename reported failure'), when: 'after' },
    });

    const error = writeInto(vault);

    expect((error as Error).message).toBe(
      'Nothing was changed: could not create the new "YNAB-Sync-Credentials" note, and the old ' +
        'one is back under its name. op error: create refused'
    );
    expect(vault.steps()).toEqual(['list', 'edit', 'create', 'list', 'edit', 'list']);
    expect(vault.titles()).toEqual([ITEM]);
    expect(vault.credentialsOf(ITEM)).toBe(OLD_CONTENT);
  });

  it('a delete that failed after it landed: the write succeeds, nothing to report', () => {
    const vault = fakeVault('V', [{ id: 'old-id', title: ITEM, credentials: OLD_CONTENT }], {
      3: { error: new Error('network error'), when: 'after' },
    });

    expect(writeInto(vault)).toBeUndefined();

    expect(vault.steps()).toEqual(['list', 'edit', 'create', 'delete', 'list']);
    expect(vault.titles()).toEqual([ITEM]);
  });

  it('a create that fails and a rename back that fails too: the error says where the note is', () => {
    const vault = fakeVault('V', [{ id: 'old-id', title: ITEM, credentials: OLD_CONTENT }], {
      2: { error: new Error('create refused') },
      4: { error: new Error('rename refused') },
    });

    const error = writeInto(vault);

    expect((error as Error).message).toBe(
      'Could not create the new "YNAB-Sync-Credentials" note (create refused), nor rename the ' +
        'old one back: the credentials are in "YNAB-Sync-Credentials-previous" (id old-id) in ' +
        'vault "V". Rename it to "YNAB-Sync-Credentials" in 1Password, then retry. op error: ' +
        'rename refused'
    );
    expect(vault.titles()).toEqual([ASIDE]);
    expect(vault.credentialsOf(ASIDE)).toBe(OLD_CONTENT);
  });

  it('a failed rename back whose check fails too: the "rename it back" text, said as unchecked', () => {
    const vault = fakeVault('V', [{ id: 'old-id', title: ITEM, credentials: OLD_CONTENT }], {
      2: { error: new Error('create refused') },
      4: { error: new Error('rename refused') },
      5: { error: new Error('list refused') },
    });

    const error = writeInto(vault);

    expect((error as Error).message).toBe(
      'Could not create the new "YNAB-Sync-Credentials" note (create refused), nor rename the ' +
        'old one back (the vault could not be listed to check): the credentials are in ' +
        '"YNAB-Sync-Credentials-previous" (id old-id) in vault "V". If vault "V" has no ' +
        '"YNAB-Sync-Credentials" note, rename "YNAB-Sync-Credentials-previous" to ' +
        '"YNAB-Sync-Credentials" in 1Password, then retry. op error: rename refused'
    );
    expect(vault.titles()).toEqual([ASIDE]);
  });

  it('a create that timed out but landed: no rename back, the old copy is deleted', () => {
    const vault = fakeVault('V', [{ id: 'old-id', title: ITEM, credentials: OLD_CONTENT }], {
      2: { error: new OpTimeoutError(120_000), when: 'after' },
    });

    expect(writeInto(vault)).toBeUndefined();

    expect(vault.steps()).toEqual(['list', 'edit', 'create', 'list', 'delete']);
    expect(vault.titles()).toEqual([ITEM]);
  });

  it('a create that timed out and did not land: the old note is renamed back', () => {
    const vault = fakeVault('V', [{ id: 'old-id', title: ITEM, credentials: OLD_CONTENT }], {
      2: { error: new OpTimeoutError(120_000) },
    });

    const error = writeInto(vault);

    expect((error as Error).message).toMatch(
      /^Nothing was changed: .* 1Password did not answer within 120 seconds/
    );
    expect(vault.steps()).toEqual(['list', 'edit', 'create', 'list', 'edit']);
    expect(vault.credentialsOf(ITEM)).toBe(OLD_CONTENT);
  });

  it('a failed create and a listing that cannot tell: the error says what to do either way', () => {
    const vault = fakeVault('V', [{ id: 'old-id', title: ITEM, credentials: OLD_CONTENT }], {
      2: { error: new OpTimeoutError(120_000) },
      3: { error: new Error('list refused') },
    });

    const error = writeInto(vault);

    expect((error as Error).message).toMatch(
      /^Could not tell whether the new "YNAB-Sync-Credentials" note was created: the old credentials are in "YNAB-Sync-Credentials-previous"\. If vault "V" has no "YNAB-Sync-Credentials" note, rename "YNAB-Sync-Credentials-previous" to "YNAB-Sync-Credentials" in 1Password; if it has one, delete "YNAB-Sync-Credentials-previous"\. op error: 1Password did not answer/
    );
    expect(vault.titles()).toEqual([ASIDE]);
  });

  it('a failed set-aside and a listing that cannot tell: the error says what to do', () => {
    const vault = fakeVault('V', [{ id: 'old-id', title: ITEM, credentials: OLD_CONTENT }], {
      1: { error: new Error('rename refused'), when: 'after' },
      2: { error: new Error('list refused') },
    });

    const error = writeInto(vault);

    expect((error as Error).message).toMatch(
      /^Could not tell whether "YNAB-Sync-Credentials" \(id old-id\) was set aside as "YNAB-Sync-Credentials-previous"\. If vault "V" has no "YNAB-Sync-Credentials" note, rename "YNAB-Sync-Credentials-previous" to "YNAB-Sync-Credentials" in 1Password, then retry\. op error: rename refused$/
    );
    expect(vault.titles()).toEqual([ASIDE]);
  });
});

describe('writeNote — two notes with the real title (two saves at once)', () => {
  it('is refused at the start, naming each copy with its date and how to recover', () => {
    const vault = fakeVault('V', [
      { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaa', title: ITEM, updatedAt: '2026-11-28T09:00:00Z' },
      { id: 'bbbbbbbbbbbbbbbbbbbbbbbbbb', title: ITEM, updatedAt: '2026-11-28T09:00:05Z' },
    ]);

    const error = writeInto(vault);

    expect((error as Error).message).toBe(
      'Found 2 notes titled "YNAB-Sync-Credentials" in vault "V" (id aaaaaaaaaaaaaaaaaaaaaaaaaa, ' +
        'modified 2026-11-28T09:00:00Z; id bbbbbbbbbbbbbbbbbbbbbbbbbb, modified ' +
        '2026-11-28T09:00:05Z). Two saves ran at once (for example the migration script while ' +
        'the app was saving). Nothing was changed. In 1Password, keep the one modified most ' +
        'recently, delete the other (a deleted item stays in Recently Deleted for 30 days), then ' +
        'retry.'
    );
    expect(vault.steps()).toEqual(['list']);
    expect(vault.titles()).toEqual([ITEM, ITEM]);
  });

  // The reviewer's probe, case 4: a second writer runs whole while the first is between its
  // set-aside and its create. There is no lock between processes; the end state is detected.
  it('two writers interleaved end with two notes, and the next write names them', () => {
    const vault = fakeVault('V', [{ id: 'old-id', title: ITEM, credentials: OLD_CONTENT }]);
    let injected = false;
    const execA = (cmd: string, args: string[], input?: string): string => {
      if (!injected && args[1] === 'create') {
        injected = true;
        writeNote(BUNDLE, { vault: 'V', item: ITEM, exec: vault.exec });
      }
      return vault.exec(cmd, args, input);
    };
    try {
      writeNote(BUNDLE, { vault: 'V', item: ITEM, exec: execA });
    } catch {
      // whatever the first writer says, the state is what matters
    }
    expect(vault.titles()).toEqual([ITEM, ITEM]);

    const next = writeInto(vault);
    expect((next as Error).message).toMatch(
      /^Found 2 notes titled "YNAB-Sync-Credentials" in vault "V" \(id .*\)\. Two saves ran at once/
    );
  });
});

describe('writeNote — a copy an interrupted save left behind', () => {
  it('beside the live note, an older "-previous" copy is deleted first, then the write runs', () => {
    const vault = fakeVault('V', [
      { id: 'old-id', title: ITEM, credentials: OLD_CONTENT },
      { id: 'stale-id', title: ASIDE, credentials: '{"older":"note"}' },
    ]);

    expect(writeInto(vault)).toBeUndefined();

    expect(vault.steps()).toEqual(['list', 'delete', 'edit', 'create', 'delete']);
    expect(vault.calls[1]!.args).toEqual(['item', 'delete', 'stale-id', '--vault', 'V']);
    expect(vault.titles()).toEqual([ITEM]);
  });

  it('that first delete failing, the vault looked at again: nothing was changed', () => {
    const vault = fakeVault(
      'V',
      [
        { id: 'old-id', title: ITEM, credentials: OLD_CONTENT },
        { id: 'stale-id', title: ASIDE },
      ],
      { 1: { error: new Error('delete refused') } }
    );

    const error = writeInto(vault);

    expect((error as Error).message).toBe(
      'Nothing was changed: could not delete "YNAB-Sync-Credentials-previous" (id stale-id, ' +
        'modified 2026-01-02T00:00:00Z), an older copy an earlier save left beside ' +
        '"YNAB-Sync-Credentials". op error: delete refused'
    );
    expect(vault.steps()).toEqual(['list', 'delete', 'list']);
    expect(vault.titles()).toEqual([ITEM, ASIDE]);
  });

  it('that first delete failing after it landed: the write goes on', () => {
    const vault = fakeVault(
      'V',
      [
        { id: 'old-id', title: ITEM, credentials: OLD_CONTENT },
        { id: 'stale-id', title: ASIDE },
      ],
      { 1: { error: new Error('delete reported failure'), when: 'after' } }
    );

    expect(writeInto(vault)).toBeUndefined();

    expect(vault.steps()).toEqual(['list', 'delete', 'list', 'edit', 'create', 'delete']);
    expect(vault.titles()).toEqual([ITEM]);
  });

  it('with no live note, a "-previous" copy is replaced: create under the real name, then delete it', () => {
    const vault = fakeVault('V', [{ id: 'aside-id', title: ASIDE, credentials: OLD_CONTENT }]);

    expect(writeInto(vault)).toBeUndefined();

    expect(vault.steps()).toEqual(['list', 'create', 'delete']);
    expect(vault.calls[2]!.args).toEqual(['item', 'delete', 'aside-id', '--vault', 'V']);
    expect(vault.titles()).toEqual([ITEM]);
  });

  it('with no live note, a failed create leaves that copy untouched and names it', () => {
    const vault = fakeVault('V', [{ id: 'aside-id', title: ASIDE, credentials: OLD_CONTENT }], {
      1: { error: new Error('network error') },
    });

    const error = writeInto(vault);

    expect((error as Error).message).toBe(
      'Could not create the "YNAB-Sync-Credentials" note in vault "V". ' +
        '"YNAB-Sync-Credentials-previous" (id aside-id, modified 2026-01-02T00:00:00Z) is ' +
        'untouched. op error: network error'
    );
    expect(vault.titles()).toEqual([ASIDE]);
  });

  // Under the write order before DECISIONS #130, `<item>-new` was the NEWER copy.
  it('a legacy "-new" beside the live note is never deleted: refused, naming both copies', () => {
    const vault = fakeVault('V', [
      { id: 'old-id', title: ITEM, credentials: OLD_CONTENT, updatedAt: '2026-11-01T00:00:00Z' },
      {
        id: 'legacy-id',
        title: LEGACY_NEW,
        credentials: '{"newer":"note"}',
        updatedAt: '2026-11-02T00:00:00Z',
      },
    ]);

    const error = writeInto(vault);

    expect((error as Error).message).toBe(
      'Found "YNAB-Sync-Credentials-new" (id legacy-id, modified 2026-11-02T00:00:00Z) beside ' +
        '"YNAB-Sync-Credentials" (id old-id, modified 2026-11-01T00:00:00Z) in vault "V": a save ' +
        'by an older version of the app was interrupted, and "YNAB-Sync-Credentials-new" may ' +
        'hold newer credentials. Nothing was changed. In 1Password, compare the two, keep the ' +
        'newer one as "YNAB-Sync-Credentials" (rename it if it is the "-new" one) and delete the ' +
        'other (a deleted item stays in Recently Deleted for 30 days), then retry.'
    );
    expect(vault.steps()).toEqual(['list']);
    expect(vault.titles()).toEqual([ITEM, LEGACY_NEW]);
  });

  it('a legacy "-new" with no live note is never deleted: refused, saying to rename it', () => {
    const vault = fakeVault('V', [{ id: 'legacy-id', title: LEGACY_NEW, credentials: 'X' }]);

    const error = writeInto(vault);

    expect((error as Error).message).toBe(
      'No "YNAB-Sync-Credentials" note in vault "V", but "YNAB-Sync-Credentials-new" (id ' +
        'legacy-id, modified 2026-01-02T00:00:00Z) is there: a save by an older version of the ' +
        'app was interrupted. Nothing was changed. Rename "YNAB-Sync-Credentials-new" to ' +
        '"YNAB-Sync-Credentials" in 1Password, then retry.'
    );
    expect(vault.steps()).toEqual(['list']);
    expect(vault.titles()).toEqual([LEGACY_NEW]);
  });

  it('a failure at ANY single step, done or not, timed out or not, leaves exactly one note under the real name', () => {
    const items = [
      { id: 'old-id', title: ITEM, credentials: OLD_CONTENT },
      { id: 'stale-id', title: ASIDE },
    ];
    const clean = fakeVault('V', items);
    writeInto(clean);
    const stepCount = clean.calls.length;
    expect(stepCount).toBe(5); // list, delete stale, edit, create, delete old

    // How one op call can fail: it did nothing, or its change reached 1Password and it still
    // failed; by an error of its own or by the bound.
    const modes = [
      { name: 'refused', failure: () => ({ error: new Error('op-failure') }) },
      {
        name: 'failed after its change',
        failure: () => ({ error: new Error('op-failure'), when: 'after' as const }),
      },
      { name: 'timed out first', failure: () => ({ error: new OpTimeoutError(120_000) }) },
      {
        name: 'timed out after',
        failure: () => ({ error: new OpTimeoutError(120_000), when: 'after' as const }),
      },
    ];
    for (let step = 0; step < stepCount; step++) {
      for (const mode of modes) {
        const vault = fakeVault('V', items, { [step]: mode.failure() });
        writeInto(vault);
        const real = vault.titles().filter((t) => t === ITEM).length;
        expect({ step, mode: mode.name, real }).toEqual({ step, mode: mode.name, real: 1 });
      }
    }
  });
});

describe('writeNote — op output it cannot use', () => {
  it('a listing that is not JSON fails with a fixed text, never the raw output', () => {
    const garbage = '[{"id":"x","credentials":"hunter2-secret-payload'; // truncated
    const { exec, calls } = fakeExec([garbage]);

    expect(() => writeNote(BUNDLE, { vault: 'V', item: ITEM, exec })).toThrow(
      /^Unexpected non-JSON output from "op item list"$/
    );
    expect(calls).toHaveLength(1);
  });

  it('a listing that is not a list fails before anything changes', () => {
    const { exec, calls } = fakeExec(['{"id":"x"}']);
    expect(() => writeNote(BUNDLE, { vault: 'V', item: ITEM, exec })).toThrow(/not a JSON list/);
    expect(calls).toHaveLength(1);
  });

  // A real empty vault prints `[]` (measured 2026-11-28); nothing at all is not an answer.
  it('an empty listing is an error, not an empty vault', () => {
    const { exec, calls } = fakeExec(['']);
    expect(() => writeNote(BUNDLE, { vault: 'V', item: ITEM, exec })).toThrow(
      'Unexpected empty output from "op item list" (an empty vault prints [])'
    );
    expect(calls.map((c) => c.args[1])).toEqual(['list']);
  });

  it('"[]" is an empty vault', () => {
    const { exec, calls } = fakeExec(['[]', 'ok']);
    writeNote(BUNDLE, { vault: 'V', item: ITEM, exec });
    expect(calls.map((c) => c.args[1])).toEqual(['list', 'create']);
  });

  it('entries without an id or title are passed over', () => {
    const { exec, calls } = fakeExec([
      JSON.stringify([{ title: ITEM }, { id: '', title: ITEM }, 7]),
      'ok',
    ]);
    writeNote(BUNDLE, { vault: 'V', item: ITEM, exec });
    expect(calls.map((c) => c.args[1])).toEqual(['list', 'create']);
  });

  it("nothing else from a listing (a login's username in additional_information) reaches a message", () => {
    const vault = fakeVault('V', [
      { id: 'a', title: ITEM },
      { id: 'b', title: ITEM },
    ]);
    const error = writeInto(vault);
    expect((error as Error).message).not.toContain(FAKE_LIST_EXTRA.additional_information);
  });
});
