/**
 * Shared recording fake for the injectable `OpExec` (`src/credentials/op-exec.ts`), driven by a
 * queue of canned responses/throws. Used by `op-note.test.ts`, `op-item-field.test.ts`, and
 * `op-read.test.ts` so all three don't carry identical copies. Not a `.test.ts` file itself —
 * excluded from coverage via `src/jest.config.js`'s `!**\/test-support/**`.
 */

export interface RecordedCall {
  cmd: string;
  args: string[];
  input?: string;
}

export function fakeExec(responses: Array<string | Error>): {
  exec: (cmd: string, args: string[], input?: string) => string;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  let i = 0;
  return {
    calls,
    exec: (cmd: string, args: string[], input?: string): string => {
      calls.push(input === undefined ? { cmd, args } : { cmd, args, input });
      const response = responses[i];
      i += 1;
      if (response === undefined) {
        throw new Error(`fakeExec: no canned response for call #${i} (${cmd} ${args.join(' ')})`);
      }
      if (response instanceof Error) {
        throw response;
      }
      return response;
    },
  };
}

export interface FakeVaultItem {
  id: string;
  title: string;
  /** The value of the note's `credentials` field. */
  credentials?: string;
  /** What `op item list` shows as `updated_at` (an ISO time). */
  updatedAt?: string;
}

/**
 * What one `op item list --format json` entry carries besides the id and title, as measured
 * against op 2.x on 2026-11-28: `additional_information` can hold a login's username, so a
 * listing must be parsed for the id and title only and never shown.
 */
export const FAKE_LIST_EXTRA = {
  additional_information: 'alex@listing.invalid',
  category: 'SECURE_NOTE',
  version: 3,
  created_at: '2026-01-01T00:00:00Z',
};

/** How the n-th `op` call fails: `before` = op did nothing; `after` = it did its work, then failed (a timeout after the work). */
export interface FakeVaultFailure {
  error: Error;
  when?: 'before' | 'after';
}

export interface FakeVault {
  exec: (cmd: string, args: string[], input?: string) => string;
  calls: RecordedCall[];
  /** Every title in the vault, sorted (a title held by two items appears twice). */
  titles(): string[];
  /** The `credentials` field of the one item with this title, or undefined. */
  credentialsOf(title: string): string | undefined;
  /** The first word after `op item` of each call (`list`, `edit`, `create`, `delete`), in order. */
  steps(): string[];
}

/**
 * A STATEFUL fake of one 1Password vault for `writeNote` (DECISIONS #130): it applies the
 * `op item list|get|create|edit|delete` calls the note code makes, so a test can
 * assert which titles exist after any call fails. `failures` makes the n-th call (0-based) fail.
 * Any other command, or a call aimed at another vault, throws (the test is wrong, not op).
 */
export function fakeVault(
  vault: string,
  items: FakeVaultItem[] = [],
  failures: Record<number, FakeVaultFailure> = {}
): FakeVault {
  const state: FakeVaultItem[] = items.map((i) => ({ ...i }));
  const calls: RecordedCall[] = [];
  let created = 0;

  const byTitle = (title: string): FakeVaultItem[] => state.filter((i) => i.title === title);
  const byId = (id: string): FakeVaultItem => {
    const found = state.find((i) => i.id === id);
    if (!found) throw new Error(`[ERROR] "${id}" isn't an item in the "${vault}" vault.`);
    return found;
  };
  const vaultOf = (args: string[]): string | undefined => args[args.indexOf('--vault') + 1];

  function apply(args: string[], input: string | undefined): string {
    if (args[0] !== 'item' || vaultOf(args) !== vault) {
      throw new Error(`fakeVault: unexpected call op ${args.join(' ')}`);
    }
    switch (args[1]) {
      case 'list':
        // A real empty vault prints `[]`.
        return JSON.stringify(
          state.map((i) => ({
            id: i.id,
            title: i.title,
            ...FAKE_LIST_EXTRA,
            vault: { id: 'vaultid0000000000000000000', name: vault },
            updated_at: i.updatedAt ?? '2026-01-02T00:00:00Z',
          }))
        );
      case 'get': {
        const hits = byTitle(args[2]!);
        if (hits.length === 0) {
          throw new Error(`[ERROR] "${args[2]}" isn't an item in the "${vault}" vault.`);
        }
        if (hits.length > 1) throw new Error(`[ERROR] More than one item matches "${args[2]}".`);
        return JSON.stringify({ id: hits[0]!.id, title: hits[0]!.title });
      }
      case 'create': {
        const template = JSON.parse(input ?? '') as {
          title: string;
          fields: Array<{ id: string; value: string }>;
        };
        created += 1;
        const id = `created-${created}`;
        const credentials = template.fields.find((f) => f.id === 'credentials')?.value;
        state.push({
          id,
          title: template.title,
          ...(credentials !== undefined && { credentials }),
        });
        return JSON.stringify({ id, title: template.title });
      }
      case 'edit': {
        const title = /^title=(.*)$/.exec(args[3] ?? '');
        if (!title) throw new Error(`fakeVault: unexpected edit ${args.join(' ')}`);
        byId(args[2]!).title = title[1]!;
        return '{}';
      }
      case 'delete': {
        const target = byId(args[2]!);
        state.splice(state.indexOf(target), 1);
        return '';
      }
      default:
        throw new Error(`fakeVault: unexpected call op ${args.join(' ')}`);
    }
  }

  return {
    calls,
    exec: (cmd, args, input): string => {
      if (cmd !== 'op') throw new Error(`fakeVault: unexpected command ${cmd}`);
      calls.push(input === undefined ? { cmd, args } : { cmd, args, input });
      const failure = failures[calls.length - 1];
      if (failure && failure.when !== 'after') throw failure.error;
      const out = apply(args, input);
      if (failure) throw failure.error;
      return out;
    },
    titles: () => state.map((i) => i.title).sort(),
    credentialsOf: (title): string | undefined => {
      const hits = byTitle(title);
      return hits.length === 1 ? hits[0]!.credentials : undefined;
    },
    steps: () => calls.map((c) => c.args[1] ?? ''),
  };
}
