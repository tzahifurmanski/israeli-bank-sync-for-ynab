/**
 * Secret redaction for the real-sync progress channel.
 *
 * The scraper and YNAB clients throw errors that embed `op://vault/item/field`
 * credential references, and provider libraries can log arbitrary text. Every
 * message that crosses the CLI stdout → job-state → browser channel is passed
 * through `redact()` so secrets never reach logs, error surfaces, or the UI.
 *
 * Dependency-free; the only state is the explicit secret-value registry
 * (registerSecretValues) → unit-tested by `npm run test:sync`.
 */

/** Keys whose value must never be shown, in `key: value` / `key=value` / `"key":"value"`. */
// otpCode/otpContext (OneZero in-app OTP refresh): these ephemeral values
// are never part of a credential bundle, so they never reach the registered-value
// registry below — this key-based pass is the only cover they get.
// Any key that ENDS in token, secret or password counts (`idToken`, `otpToken`,
// `sessionToken`, `refresh_token`, `clientSecret`, `userPassword`; matched case-insensitively,
// DECISIONS #125): OneZero's long-lived idToken and an OTP token travel under those names. The
// key must end there (`tokenExpired`, `tokens`, `passwordless` are ordinary words) and be
// followed by `:` or `=`, so prose such as "the token is not valid" is left alone.
const SENSITIVE_KEYS =
  '[a-z0-9_]*(?:token|secret|password)|api[_-]?key|card6Digits|nationalID|otpCode|otpContext';

const SENSITIVE_KV = new RegExp(
  `\\b(${SENSITIVE_KEYS})\\b(\\s*["']?\\s*[:=]\\s*["']?)([^\\s"',}]+)`,
  'gi'
);
const BEARER = /Bearer\s+[\w.~+/=-]+/gi;
const OP_REF = /op:\/\/[^\s"')]+/g;

/**
 * Minimum length for a registered secret value. Once the CLI worker (a later
 * task) receives RAW credential values directly instead of `op://` refs, a
 * value like a 2-3 char PIN digit or a common short field would blow up into
 * a false-positive storm — redacting innocuous substrings of ordinary log
 * text. 4 chars is a pragmatic floor: short enough to catch real secrets,
 * long enough to avoid nuking benign text.
 */
const MIN_SECRET_VALUE_LENGTH = 4;

/**
 * The registry of raw secret values (credential fields, tokens, etc.) to scrub verbatim from any
 * text passed through `redact()`. Populated via `registerSecretValues()`.
 *
 * ONE per process, on `globalThis` (like the job registry, the session locks and the log queue):
 * Next bundles the boot hook and each route separately, so a server can hold several copies of
 * this module. The credentials are registered once, at boot, through the boot hook's copy; a
 * module-level set left every route's copy empty, and a route's log line carried a password in
 * clear (DECISIONS #125).
 */
const REGISTRY_KEY = '__ynabSyncRedactSecretValues';

function registeredSecretValues(): Set<string> {
  const g = globalThis as typeof globalThis & { [REGISTRY_KEY]?: Set<string> };
  g[REGISTRY_KEY] ??= new Set<string>();
  return g[REGISTRY_KEY];
}

/**
 * Register raw secret values (e.g. from `collectSecretValues(bundle)` in
 * `src/credentials/credential-store.ts`) so `redact()` scrubs every exact
 * occurrence of them from text, even when they appear with no `key=`/`key:`
 * prefix (e.g. echoed verbatim inside a scraper library's error message).
 *
 * Values shorter than `MIN_SECRET_VALUE_LENGTH` (4 chars) are ignored — see
 * that constant's doc comment. Additive and idempotent: call it repeatedly
 * (e.g. once per credential bundle) without needing to dedupe first.
 */
export function registerSecretValues(values: string[]): void {
  for (const value of values) {
    if (value.length >= MIN_SECRET_VALUE_LENGTH) {
      registeredSecretValues().add(value);
    }
  }
}

/**
 * Clear all registered secret values, for every copy of this module in the process. Test
 * isolation only — production code has no reason to call this; registered values live for the
 * process lifetime.
 */
export function clearRegisteredSecretValues(): void {
  registeredSecretValues().clear();
}

/**
 * `JSON.parse` quotes what it could not parse, up to some 40 characters, in its error's message.
 * Of a session file or a bank's answer that can be a payee or an amount. Taken out here, where
 * the worker's error output passes before it is split into lines, and the log's texts too.
 */
const QUOTED_JSON = /(?:\.\.\.)?"[\s\S]{0,120}?"(?:\.\.\.)? is not valid JSON/g;

/**
 * Replace each secret-bearing fragment with a `[redacted]` marker, and a quoted piece of a file
 * that is not valid JSON with a note, preserving the surrounding text.
 */
export function redact(text: string): string {
  let result = text
    .replace(QUOTED_JSON, '[quoted text left out] is not valid JSON')
    .replace(OP_REF, (match) => {
      // Don't swallow trailing sentence punctuation (e.g. the "." in "…/password.").
      const core = match.replace(/[.,;:]+$/, '');
      return 'op://[redacted]' + match.slice(core.length);
    })
    .replace(BEARER, 'Bearer [redacted]')
    .replace(SENSITIVE_KV, '$1$2[redacted]');

  // Longest-first: if one registered value is a substring of another (e.g.
  // 'abcd12' inside 'abcd1234'), redacting the shorter one first would
  // consume part of the longer occurrence and leave a plaintext remnant
  // (e.g. '[redacted]34') instead of a single clean '[redacted]'.
  const sortedValues = Array.from(registeredSecretValues()).sort((a, b) => b.length - a.length);
  for (const value of sortedValues) {
    if (result.includes(value)) {
      // split/join, not a regex: registered values may contain regex
      // metacharacters (e.g. a password like 'p@$$(word)+').
      result = result.split(value).join('[redacted]');
    }
  }

  return result;
}

/**
 * `text`, which ends where a cut was made, without the start of a registered value the cut went
 * through: `redact` matches whole values only. A start shorter than the registry's own minimum
 * is left, like a value of that length.
 */
export function redactCutEnd(text: string): string {
  let longest = 0;
  for (const value of registeredSecretValues()) {
    for (let n = value.length - 1; n >= MIN_SECRET_VALUE_LENGTH && n > longest; n--) {
      if (text.endsWith(value.slice(0, n))) longest = n;
    }
  }
  return longest === 0 ? text : `${text.slice(0, -longest)}[redacted]`;
}

/**
 * The ONE way a caught `unknown` becomes text that is stored, logged or shown: its message
 * (or `String(error)` for a non-Error throw), redacted — never raw. Shared by the web
 * routes' per-row error text, the credentials status projection and the job registry.
 */
export function describeError(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}
