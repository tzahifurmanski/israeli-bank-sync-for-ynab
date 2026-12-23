/**
 * Many 1Password fields in one `op` call (DECISIONS #175): one `op inject` over a template that
 * holds references only, given on standard input.
 *
 * `--in-file /dev/stdin`, not plain `op inject`: `execFileSync` connects the child's standard
 * input to a socket, and op reads its implicit template only from a pipe ("expected data on stdin
 * but none found", measured with op 2.44.0).
 *
 * op is all or nothing here: with any reference it cannot resolve it exits 1, prints nothing and
 * names that one. The values come back in one text, so each sits between two marker lines with an
 * ID made for this call, and is taken exactly as it is whatever characters it holds.
 */
import { randomUUID } from 'node:crypto';
import type { OpExec } from './op-exec.js';

const INJECT_ARGS = ['inject', '--in-file', '/dev/stdin'];

/** Fixed: op's output holds secrets, so nothing of it is ever quoted. */
function unexpectedAnswer(): Error {
  return new Error(
    "1Password's answer was not in the expected form, so no credential was read. Check that the " +
      '1Password command line tool is up to date (op --version), then retry.'
  );
}

/**
 * The value of each reference, in order and untrimmed. Every reference must come from
 * `opFieldRef` or `loginFieldRef`, which check its parts. Throws the runner's error unchanged:
 * the caller words it, and must never attach it as a `cause`.
 */
export function injectRefs(refs: readonly string[], exec: OpExec): string[] {
  if (refs.length === 0) return [];
  const id = randomUUID();
  const marker = (index: number): string => `${id}:${index}`;
  const template =
    refs.map((ref, i) => `${marker(i)}\n{{ ${ref} }}\n`).join('') + `${marker(refs.length)}\n`;

  const output = exec('op', INJECT_ARGS, template);

  let at = `${marker(0)}\n`.length;
  if (!output.startsWith(`${marker(0)}\n`)) throw unexpectedAnswer();
  return refs.map((_ref, i) => {
    const next = `\n${marker(i + 1)}\n`;
    const end = output.indexOf(next, at);
    if (end === -1) throw unexpectedAnswer();
    const value = output.slice(at, end);
    at = end + next.length;
    return value;
  });
}
