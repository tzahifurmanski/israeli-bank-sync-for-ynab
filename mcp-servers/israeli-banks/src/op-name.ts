/**
 * The ONE charset rule for 1Password vault and item names that reach an `op` argv.
 *
 * `op read "op://<vault>/<item>/<field>"` used to be built as a SHELL STRING from a
 * caller-supplied item name (MCP tool input / config/accounts.json), which was a
 * command-injection vector. Every `op` call is now argv-only (`execFileSync`), and
 * names are additionally validated here so a `/` can never split the `op://` ref,
 * a leading `-` can never be read as a flag, and control characters never reach op.
 *
 * Allowed: letters/digits in any script (Hebrew item names are real), space, `.`,
 * `_`, `(`, `)`, `-` (not leading), 1–128 chars.
 */
export const OP_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,127}$/u;

export type OpNameKind = 'vault' | 'item';

/** Throws (without echoing the value) when `value` is not a safe 1Password name. */
export function assertSafeOpName(kind: OpNameKind, value: string): void {
  if (typeof value !== 'string' || !OP_NAME_PATTERN.test(value)) {
    throw new Error(
      `Invalid 1Password ${kind} name: only letters, digits, spaces, ".", "_", "(", ")" and "-" ` +
        `(not leading) are allowed, 1–128 characters.`
    );
  }
}
