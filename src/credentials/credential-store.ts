/**
 * What protects a loaded credential bundle: the guard that keeps it out of a log, and the list of
 * its values that `redact()` hides. Loading it is `credential-load.ts`.
 */

import type { CredentialBundle } from './types.js';

/**
 * Make the bundle print a marker instead of its values, under `JSON.stringify` and under
 * `console.log`/`util.inspect` (which never call `toJSON`). Returns the same object.
 *
 * A backstop, not the control: that is the redaction by value (`collectSecretValues`). It covers
 * the root reference only. A copy (`{ ...bundle }`, `structuredClone`) does not inherit it, and
 * `bundle.banks` and `bundle.ynab` were never guarded.
 */
export function guardBundle(bundle: CredentialBundle): CredentialBundle {
  const REDACTED_MARKER = '[REDACTED CredentialBundle]';
  for (const key of ['toJSON', Symbol.for('nodejs.util.inspect.custom')]) {
    Object.defineProperty(bundle, key, {
      value: () => REDACTED_MARKER,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
  return bundle;
}

/**
 * Every secret value in the bundle (each bank field's value and the YNAB access token), deduped:
 * the log redactor's value list. An empty value is skipped, because the redactor would otherwise
 * treat every empty string in a log line as a secret.
 */
export function collectSecretValues(bundle: CredentialBundle): string[] {
  const values = new Set<string>();
  values.add(bundle.ynab.accessToken);
  for (const entry of Object.values(bundle.banks)) {
    for (const value of Object.values(entry.fields)) {
      if (value.length > 0) {
        values.add(value);
      }
    }
  }
  return Array.from(values);
}
