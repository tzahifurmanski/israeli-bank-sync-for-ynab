import { parseMigrationArgs, runMigration, type MigrationDeps } from './migrate-cli.js';
import type { NoteLocation } from './op-location.js';
import type { CredentialBundle } from './types.js';
import { oneZeroJwt } from '../sync/test-support/onezero-tokens.js';

describe('parseMigrationArgs', () => {
  it('returns run with force:false for no flags', () => {
    expect(parseMigrationArgs([])).toEqual({ kind: 'run', force: false });
  });

  it('returns run with force:true for --force', () => {
    expect(parseMigrationArgs(['--force'])).toEqual({ kind: 'run', force: true });
  });

  it('returns help for --help', () => {
    expect(parseMigrationArgs(['--help'])).toEqual({ kind: 'help' });
  });

  it('returns help for -h', () => {
    expect(parseMigrationArgs(['-h'])).toEqual({ kind: 'help' });
  });

  it('returns error naming unrecognized flag(s)', () => {
    expect(parseMigrationArgs(['--bogus'])).toEqual({ kind: 'error', unrecognized: ['--bogus'] });
  });

  it('returns help when --force precedes --help (help short-circuits, ignoring --force)', () => {
    expect(parseMigrationArgs(['--force', '--help'])).toEqual({ kind: 'help' });
  });
});

describe('runMigration', () => {
  const NOW = '2026-08-31T00:00:00.000Z';
  const LOC: NoteLocation = {
    vault: 'TestVault',
    item: 'TestItem',
    ref: 'op://TestVault/TestItem/credentials',
  };
  const CONFIG_JSON = JSON.stringify({ mappings: [{ provider: 'max' }] });

  interface Recorder {
    /** Only the deps that actually shell out / touch fs — NOT log/warn/error. */
    opCalls: string[];
    logs: string[];
    warns: string[];
    errors: string[];
  }

  function makeRecorder(): Recorder {
    return { opCalls: [], logs: [], warns: [], errors: [] };
  }

  /**
   * Default happy-path fakes: config has one `max` mapping, every field read
   * succeeds, no note exists yet, write/read-back round-trip cleanly.
   * `rec.opCalls` records every op-touching call IN ORDER; `log`/`warn`/
   * `error` go to their own arrays so "zero op-touching calls" assertions
   * don't need to filter out expected error/log text.
   */
  function makeDeps(rec: Recorder, overrides: Partial<MigrationDeps> = {}): MigrationDeps {
    return {
      readConfigFile: () => {
        rec.opCalls.push('readConfigFile');
        return CONFIG_JSON;
      },
      readField: (vault, itemName, field) => {
        rec.opCalls.push(`readField:${vault}:${itemName}:${field}`);
        if (itemName === 'ynab_api_token') return 'ynab-secret-token';
        return `${itemName}-${field}-value`;
      },
      opUnlocked: () => {
        rec.opCalls.push('opUnlocked');
        return true;
      },
      noteExists: () => {
        rec.opCalls.push('noteExists');
        return { exists: false };
      },
      writeNote: () => {
        rec.opCalls.push('writeNote');
      },
      readNoteRaw: () => {
        rec.opCalls.push('readNoteRaw');
        return JSON.stringify({
          schemaVersion: 1,
          updatedAt: NOW,
          ynab: { accessToken: 'ynab-secret-token' },
          banks: {
            Max: {
              provider: 'max',
              fields: { username: 'Max-username-value', password: 'Max-password-value' },
            },
          },
        });
      },
      nowIso: () => {
        rec.opCalls.push('nowIso');
        return NOW;
      },
      log: (line) => rec.logs.push(line),
      warn: (line) => rec.warns.push(line),
      error: (line) => rec.errors.push(line),
      ...overrides,
    };
  }

  it('1. missing config file: returns no-config with zero op-touching calls', () => {
    const rec = makeRecorder();
    const deps = makeDeps(rec, {
      readConfigFile: () => {
        rec.opCalls.push('readConfigFile');
        return null;
      },
    });

    const outcome = runMigration(false, LOC, deps);

    expect(outcome).toEqual({ ok: false, reason: 'no-config' });
    expect(rec.opCalls).toEqual(['readConfigFile']);
    expect(rec.errors.some((e) => e.includes('config/accounts.json not found'))).toBe(true);
  });

  it('2. invalid config JSON: returns bad-config-json with zero op-touching calls, message distinguishes syntax from missing', () => {
    const rec = makeRecorder();
    const deps = makeDeps(rec, {
      readConfigFile: () => {
        rec.opCalls.push('readConfigFile');
        return '{ this is not valid json';
      },
    });

    const outcome = runMigration(false, LOC, deps);

    expect(outcome).toEqual({ ok: false, reason: 'bad-config-json' });
    expect(rec.opCalls).toEqual(['readConfigFile']);
    expect(rec.errors.some((e) => e.includes('syntax error'))).toBe(true);
    expect(rec.errors.some((e) => e.includes('not found'))).toBe(false);
  });

  it('3. config with no migratable accounts: returns no-migratable with zero op-touching calls', () => {
    const rec = makeRecorder();
    const deps = makeDeps(rec, {
      readConfigFile: () => {
        rec.opCalls.push('readConfigFile');
        return JSON.stringify({ mappings: [] });
      },
    });

    const outcome = runMigration(false, LOC, deps);

    expect(outcome).toEqual({ ok: false, reason: 'no-migratable' });
    expect(rec.opCalls).toEqual(['readConfigFile']);
    expect(rec.errors.some((e) => e.includes('No migratable accounts found'))).toBe(true);
  });

  it('4. op locked: returns op-locked with an "op signin" hint, and noteExists is never called', () => {
    const rec = makeRecorder();
    const deps = makeDeps(rec, {
      opUnlocked: () => {
        rec.opCalls.push('opUnlocked');
        return false;
      },
    });

    const outcome = runMigration(false, LOC, deps);

    expect(outcome).toEqual({ ok: false, reason: 'op-locked' });
    expect(rec.opCalls).toEqual(['readConfigFile', 'opUnlocked']);
    expect(rec.errors.some((e) => e.includes('op signin'))).toBe(true);
  });

  it('5. note exists + no force: returns note-exists with a --force hint, and no readField calls happen', () => {
    const rec = makeRecorder();
    const deps = makeDeps(rec, {
      noteExists: () => {
        rec.opCalls.push('noteExists');
        return { exists: true, id: 'existing-id' };
      },
    });

    const outcome = runMigration(false, LOC, deps);

    expect(outcome).toEqual({ ok: false, reason: 'note-exists' });
    expect(rec.opCalls).toEqual(['readConfigFile', 'opUnlocked', 'noteExists']);
    expect(rec.errors.some((e) => e.includes('--force'))).toBe(true);
  });

  // DECISIONS #130: a missing note beside the copy an interrupted save left. Writing would
  // replace that copy without reading the fields only it holds (the OneZero phone and idToken).
  for (const leftover of [`${LOC.item}-previous`, `${LOC.item}-new`]) {
    it(`5b. no note but "${leftover}" left by an interrupted save: refuses, even with --force`, () => {
      for (const force of [false, true]) {
        const rec = makeRecorder();
        const asked: string[] = [];
        const deps = makeDeps(rec, {
          noteExists: (loc) => {
            rec.opCalls.push('noteExists');
            asked.push(loc.item);
            return { exists: loc.item === leftover };
          },
        });

        const outcome = runMigration(force, LOC, deps);

        expect(outcome).toEqual({ ok: false, reason: 'interrupted-save' });
        expect(asked[0]).toBe(LOC.item);
        expect(rec.opCalls).not.toContain('writeNote');
        expect(rec.opCalls.some((c) => c.startsWith('readField'))).toBe(false);
        expect(rec.errors).toEqual([
          `✗ No "${LOC.item}" note, but "${leftover}" is in vault "${LOC.vault}": an earlier save ` +
            `was interrupted. Rename "${leftover}" to "${LOC.item}" in 1Password, then re-run ` +
            `with --force (it keeps the fields only that note holds).`,
        ]);
      }
    });
  }

  // A legacy `<item>-new` beside the live note may be the NEWER copy (under the
  // write order before DECISIONS #130), so --force refuses rather than replace both unread.
  it('5c. note exists + force, with a legacy "-new" beside it: refuses before any read', () => {
    const rec = makeRecorder();
    const asked: string[] = [];
    const deps = makeDeps(rec, {
      noteExists: (loc) => {
        rec.opCalls.push('noteExists');
        asked.push(loc.item);
        return loc.item === LOC.item
          ? { exists: true, id: 'live-id' }
          : { exists: loc.item === `${LOC.item}-new` };
      },
    });

    const outcome = runMigration(true, LOC, deps);

    expect(outcome).toEqual({ ok: false, reason: 'interrupted-save' });
    expect(asked).toEqual([LOC.item, `${LOC.item}-new`]);
    expect(rec.opCalls).not.toContain('writeNote');
    expect(rec.opCalls.some((c) => c.startsWith('readField'))).toBe(false);
    expect(rec.errors).toEqual([
      `✗ "${LOC.item}-new" is beside "${LOC.item}" in vault "${LOC.vault}": a save by an older ` +
        `version of the app was interrupted, and "${LOC.item}-new" may hold newer credentials. ` +
        `In 1Password, keep the newer one as "${LOC.item}" and delete the other (a deleted ` +
        `item stays in Recently Deleted for 30 days), then re-run.`,
    ]);
  });

  it('5d. note exists + force, with only a stale "-previous" beside it: goes ahead (the write replaces it)', () => {
    const rec = makeRecorder();
    const deps = makeDeps(rec, {
      noteExists: (loc) => {
        rec.opCalls.push('noteExists');
        return loc.item === LOC.item
          ? { exists: true, id: 'live-id' }
          : { exists: loc.item === `${LOC.item}-previous` };
      },
    });

    expect(runMigration(true, LOC, deps)).toEqual({ ok: true });
  });

  it('6. note exists + force: proceeds past the check to a successful migration', () => {
    const rec = makeRecorder();
    const deps = makeDeps(rec, {
      noteExists: (loc) => {
        rec.opCalls.push('noteExists');
        // The note, and no copy an interrupted save left beside it.
        return loc.item === LOC.item ? { exists: true, id: 'existing-id' } : { exists: false };
      },
    });

    const outcome = runMigration(true, LOC, deps);

    expect(outcome).toEqual({ ok: true });
    // The app reads each login from its own item now, so a password changed here changes nothing.
    expect(rec.logs.join('\n')).toContain('the app no longer reads this note');
    expect(rec.opCalls).toContain('noteExists');
    expect(rec.opCalls).toContain('writeNote');
    expect(rec.opCalls.indexOf('noteExists')).toBeLessThan(rec.opCalls.indexOf('writeNote'));
  });

  it('7. a planned field read returns null: reports it via log, returns bundle-missing-fields, writeNote is never called', () => {
    const rec = makeRecorder();
    const deps = makeDeps(rec, {
      readField: (vault, itemName, field) => {
        rec.opCalls.push(`readField:${vault}:${itemName}:${field}`);
        if (itemName === 'ynab_api_token') return 'ynab-secret-token';
        if (field === 'password') return null;
        return `${itemName}-${field}-value`;
      },
    });

    const outcome = runMigration(false, LOC, deps);

    expect(outcome).toEqual({ ok: false, reason: 'bundle-missing-fields' });
    expect(rec.opCalls).not.toContain('writeNote');
    expect(rec.opCalls).not.toContain('readNoteRaw');
    expect(rec.logs.some((l) => l.includes('password:MISSING'))).toBe(true);
    expect(rec.errors.some((e) => e.includes('Bundle not assembled'))).toBe(true);
  });

  it('8. happy path: reads every planned field plus the YNAB token, writes the assembled bundle, reads back, resolves ok', () => {
    const rec = makeRecorder();
    const writeNoteCalls: Array<{ bundle: CredentialBundle; loc: NoteLocation }> = [];
    const deps = makeDeps(rec, {
      writeNote: (bundle, loc) => {
        rec.opCalls.push('writeNote');
        writeNoteCalls.push({ bundle, loc });
      },
    });

    const outcome = runMigration(false, LOC, deps);

    expect(outcome).toEqual({ ok: true });
    expect(rec.opCalls).toEqual([
      'readConfigFile',
      'opUnlocked',
      'noteExists',
      // No note: the two titles an interrupted save can leave (DECISIONS #130).
      'noteExists',
      'noteExists',
      'readField:TestVault:Max:username',
      'readField:TestVault:Max:password',
      'readField:TestVault:ynab_api_token:password',
      'nowIso',
      'writeNote',
      'readNoteRaw',
    ]);
    expect(writeNoteCalls).toHaveLength(1);
    expect(writeNoteCalls[0]!.loc).toEqual(LOC);
    expect(writeNoteCalls[0]!.bundle).toEqual({
      schemaVersion: 1,
      updatedAt: NOW,
      ynab: { accessToken: 'ynab-secret-token' },
      banks: {
        Max: {
          provider: 'max',
          fields: { username: 'Max-username-value', password: 'Max-password-value' },
        },
      },
    });
  });

  it('9. readNoteRaw throws: returns readback-failed', () => {
    const rec = makeRecorder();
    const deps = makeDeps(rec, {
      readNoteRaw: () => {
        rec.opCalls.push('readNoteRaw');
        throw new Error('op read failed: item locked mid-read');
      },
    });

    const outcome = runMigration(false, LOC, deps);

    expect(outcome).toEqual({ ok: false, reason: 'readback-failed' });
    expect(rec.errors.some((e) => e.includes('could not read back'))).toBe(true);
    expect(rec.errors.some((e) => e.includes('item locked mid-read'))).toBe(true);
  });

  it('10. verifyRoundTrip mismatch: returns roundtrip-mismatch with mismatch lines on error output, and no secret value ever appears in captured output', () => {
    const rec = makeRecorder();
    const SECRET_PASSWORD = 'sekrit-pw-zzz-999-do-not-print';
    const deps = makeDeps(rec, {
      readField: (vault, itemName, field) => {
        rec.opCalls.push(`readField:${vault}:${itemName}:${field}`);
        if (itemName === 'ynab_api_token') return 'ynab-secret-token';
        if (field === 'password') return SECRET_PASSWORD;
        return `${itemName}-${field}-value`;
      },
      readNoteRaw: () => {
        rec.opCalls.push('readNoteRaw');
        // The reparsed note's password differs from what was written (corruption) —
        // triggers a roundtrip mismatch without ever including the real secret.
        return JSON.stringify({
          schemaVersion: 1,
          updatedAt: NOW,
          ynab: { accessToken: 'ynab-secret-token' },
          banks: {
            Max: {
              provider: 'max',
              fields: { username: 'Max-username-value', password: 'CORRUPTED-VALUE' },
            },
          },
        });
      },
    });

    const outcome = runMigration(false, LOC, deps);

    expect(outcome).toEqual({ ok: false, reason: 'roundtrip-mismatch' });
    expect(
      rec.errors.some((e) => e.includes('banks["Max"].fields["password"]: value differs'))
    ).toBe(true);

    const allOutput = [...rec.logs, ...rec.warns, ...rec.errors].join('\n');
    expect(allOutput).not.toContain(SECRET_PASSWORD);
    expect(allOutput).not.toContain('CORRUPTED-VALUE');
  });

  it('reads the YNAB token from the injected ref instead of the hardcoded item', () => {
    const rec = makeRecorder();
    // Route the injected ref's (item, field) to the same token value the default
    // readNoteRaw fake expects, so the round-trip verify still lines up — only the
    // SOURCE of the read is under test here, not the token value itself.
    const deps = makeDeps(rec, {
      readField: (vault, itemName, field) => {
        rec.opCalls.push(`readField:${vault}:${itemName}:${field}`);
        if (itemName === 'YNAB' && field === 'api_token') return 'ynab-secret-token';
        return `${itemName}-${field}-value`;
      },
    });

    const outcome = runMigration(false, LOC, deps, {
      ynabTokenRef: { vault: 'Other', item: 'YNAB', field: 'api_token' },
    });

    expect(outcome).toEqual({ ok: true });
    expect(rec.opCalls).toContain('readField:Other:YNAB:api_token');
    expect(rec.opCalls).not.toContain(`readField:${LOC.vault}:ynab_api_token:password`);
  });

  it('11. two providers share one item name: returns bundle-conflict (not bundle-missing-fields), names the conflict, writeNote is never called', () => {
    const rec = makeRecorder();
    const deps = makeDeps(rec, {
      readConfigFile: () => {
        rec.opCalls.push('readConfigFile');
        return JSON.stringify({
          mappings: [
            { provider: 'max', itemName: 'Shared' },
            { provider: 'visaCal', itemName: 'Shared' },
          ],
        });
      },
    });

    const outcome = runMigration(false, LOC, deps);

    expect(outcome).toEqual({ ok: false, reason: 'bundle-conflict' });
    expect(rec.opCalls).not.toContain('writeNote');
    expect(rec.errors.some((e) => /claimed by more than one provider/.test(e))).toBe(true);
  });

  describe('--force over an existing note keeps the fields the per-item entries lack', () => {
    const PHONE = '+972501234567';
    const ONEZERO_CONFIG = JSON.stringify({ mappings: [{ provider: 'oneZero' }] });
    const PREVIOUS_NOTE = JSON.stringify({
      schemaVersion: 1,
      updatedAt: NOW,
      ynab: { accessToken: 'ynab-secret-token' },
      banks: {
        OneZero: {
          provider: 'oneZero',
          fields: {
            email: 'old-email',
            password: 'old-password',
            otpLongTermToken: 'old-token',
            phone: PHONE,
          },
        },
      },
    });

    /**
     * A note store: `noteExists` says yes, the first `readNoteRaw` returns `previousRaw` (or
     * throws when it is an Error), and every read after a `writeNote` returns what was written,
     * so the post-write round-trip check sees the real bundle.
     */
    function noteStoreDeps(rec: Recorder, previousRaw: string | Error) {
      const written: CredentialBundle[] = [];
      const deps = makeDeps(rec, {
        readConfigFile: () => {
          rec.opCalls.push('readConfigFile');
          return ONEZERO_CONFIG;
        },
        noteExists: (loc) => {
          rec.opCalls.push('noteExists');
          return loc.item === LOC.item ? { exists: true, id: 'existing-id' } : { exists: false };
        },
        writeNote: (bundle) => {
          rec.opCalls.push('writeNote');
          written.push(bundle);
        },
        readNoteRaw: () => {
          rec.opCalls.push('readNoteRaw');
          const last = written.at(-1);
          if (last) return JSON.stringify(last);
          if (previousRaw instanceof Error) throw previousRaw;
          return previousRaw;
        },
      });
      return { deps, written };
    }

    const allOutput = (rec: Recorder) => [...rec.logs, ...rec.warns, ...rec.errors].join('\n');

    it('copies the OneZero phone from the replaced note into the new one, naming but never printing it', () => {
      const rec = makeRecorder();
      const { deps, written } = noteStoreDeps(rec, PREVIOUS_NOTE);

      const outcome = runMigration(true, LOC, deps);

      expect(outcome).toEqual({ ok: true });
      expect(written).toHaveLength(1);
      expect(written[0]!.banks.OneZero!.fields).toEqual({
        email: 'OneZero-email-value',
        password: 'OneZero-password-value',
        otpLongTermToken: 'OneZero-otpLongTermToken-value',
        phone: PHONE,
      });
      // The replaced note is read BEFORE the write, the new one after it.
      expect(rec.opCalls.filter((c) => c === 'readNoteRaw')).toHaveLength(2);
      expect(rec.opCalls.indexOf('readNoteRaw')).toBeLessThan(rec.opCalls.indexOf('writeNote'));
      expect(
        rec.logs.some((l) => l.includes('Kept "phone" on OneZero from the existing note'))
      ).toBe(true);
      expect(allOutput(rec)).not.toContain(PHONE);
      expect(allOutput(rec)).not.toContain('old-password');
    });

    it("keeps the idToken the app saved in the note over the per-item entry's spent token", () => {
      const ID_TOKEN = oneZeroJwt();
      const rec = makeRecorder();
      const previous = JSON.parse(PREVIOUS_NOTE) as CredentialBundle;
      previous.banks.OneZero!.fields.otpLongTermToken = ID_TOKEN;
      const { deps, written } = noteStoreDeps(rec, JSON.stringify(previous));

      expect(runMigration(true, LOC, deps)).toEqual({ ok: true });

      expect(written[0]!.banks.OneZero!.fields.otpLongTermToken).toBe(ID_TOKEN);
      expect(written[0]!.banks.OneZero!.fields.password).toBe('OneZero-password-value');
      expect(
        rec.logs.some((l) =>
          l.includes('Kept "otpLongTermToken" on OneZero from the existing note')
        )
      ).toBe(true);
      expect(allOutput(rec)).not.toContain(ID_TOKEN);
    });

    it('quotes a carried field name, so one from a hand-edited note cannot fake a log line', () => {
      const rec = makeRecorder();
      const { deps } = noteStoreDeps(
        rec,
        JSON.stringify({
          banks: {
            OneZero: { provider: 'oneZero', fields: { 'x\nPASS — all good': 'v' } },
          },
        })
      );

      expect(runMigration(true, LOC, deps)).toEqual({ ok: true });

      expect(rec.logs.some((l) => l.includes('Kept "x\\nPASS — all good" on OneZero'))).toBe(true);
      // The raw name (with its real line break) never reaches the terminal.
      expect(rec.logs.every((l) => !l.includes('x\nPASS'))).toBe(true);
    });

    it('keeps the phone even when the old note fails the strict loader (a required field is missing)', () => {
      const rec = makeRecorder();
      const { deps, written } = noteStoreDeps(
        rec,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: NOW,
          ynab: { accessToken: 'ynab-secret-token' },
          banks: { OneZero: { provider: 'oneZero', fields: { email: 'old-email', phone: PHONE } } },
        })
      );

      const outcome = runMigration(true, LOC, deps);

      expect(outcome).toEqual({ ok: true });
      expect(written[0]!.banks.OneZero!.fields.phone).toBe(PHONE);
      expect(rec.warns).toEqual([]);
    });

    it.each([
      ['unparseable', '{ not json old-password'],
      ['unreadable', new Error('op read failed for old-password and more')],
    ])(
      'an %s existing note is warned about, never printed, and still replaced',
      (_label, previous) => {
        const rec = makeRecorder();
        const { deps, written } = noteStoreDeps(rec, previous);

        const outcome = runMigration(true, LOC, deps);

        expect(outcome).toEqual({ ok: true });
        expect(written).toHaveLength(1);
        expect(written[0]!.banks.OneZero!.fields).not.toHaveProperty('phone');
        expect(rec.warns.some((w) => w.includes('could not read the existing note'))).toBe(true);
        expect(allOutput(rec)).not.toContain('old-password');
      }
    );
  });
});
