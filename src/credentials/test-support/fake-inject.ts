/**
 * A fake `op inject` over a set of 1Password fields, for the modules that read every login in one
 * call (DECISIONS #174). Like op 2.44.0, it fills each `{{ op://… }}` of the template it is given
 * on standard input, or prints nothing and throws op's own wording for the first thing missing.
 * Refuses any other command: the test is wrong, not op.
 */
import type { RecordedCall } from './fake-exec.js';

const REFERENCE = /\{\{ (op:\/\/([^/]+)\/([^/]+)\/([^/]+)) \}\}/g;

/** A 1Password ID: 26 lower-case letters and digits. */
const ID = /^[a-z0-9]{26}$/;

/** What `execFileSync` throws when op exits 1: the command line, then op's standard error. */
export function opError(stderr: string): Error {
  return Object.assign(
    new Error(
      `Command failed: op inject --in-file /dev/stdin\n[ERROR] 2026/12/23 06:46:44 ${stderr}`
    ),
    { stdout: 'exec-stdout-marker', stderr: 'exec-stderr-marker' }
  );
}

/** op's wording for an item it cannot find, which differs for a name and an ID. */
export function missingItemText(item: string): string {
  return ID.test(item)
    ? `could not find items: ${item} in batch vault item response for vault vaultid0000000000000000000`
    : `could not resolve item UUID for item ${item}: could not find item ${item} in vault vaultid0000000000000000000`;
}

export function fakeInject(fields: Readonly<Record<string, string>>): {
  exec: (cmd: string, args: string[], input?: string) => string;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const items = new Set(Object.keys(fields).map((ref) => ref.slice(0, ref.lastIndexOf('/'))));
  return {
    calls,
    exec: (cmd, args, input): string => {
      calls.push(input === undefined ? { cmd, args } : { cmd, args, input });
      if (cmd !== 'op' || args.join(' ') !== 'inject --in-file /dev/stdin' || input === undefined) {
        throw new Error(`fakeInject: unexpected call ${cmd} ${args.join(' ')}`);
      }
      return input.replace(REFERENCE, (_all, ref: string, vault: string, item: string, field) => {
        if (!items.has(`op://${vault}/${item}`)) throw opError(missingItemText(item));
        const value = fields[ref];
        if (value === undefined) {
          throw opError(`item '${vault}/${item}' does not have a field '${String(field)}'`);
        }
        return value;
      });
    },
  };
}
