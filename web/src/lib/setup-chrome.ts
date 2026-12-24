/** How long a Chrome that started counts as working, so a reload of Setup starts no other. */
export const CHROME_OK_FOR_MS = 60_000;

const KEY = '__ynabSyncSetupChrome';

interface ChromeState {
  running?: Promise<void> | undefined;
  startedAt?: number;
}

/** On `globalThis`: one Chrome for every bundle Next makes of this module. */
function chromeState(): ChromeState {
  const g = globalThis as typeof globalThis & { [KEY]?: ChromeState };
  return (g[KEY] ??= {});
}

/**
 * Setup's Chrome check, the one place where the web server starts Chrome (DECISIONS #1075).
 * Requests that overlap share one launch. A failure is not kept, so a repaired Chrome shows at the
 * next load.
 */
export function launchChromeForSetup(launch: () => Promise<void>): Promise<void> {
  const state = chromeState();
  if (state.running) return state.running;
  const age = Date.now() - (state.startedAt ?? -Infinity);
  // A clock set back makes the age negative: check again.
  if (age >= 0 && age < CHROME_OK_FOR_MS) return Promise.resolve();
  state.running = Promise.resolve()
    .then(launch)
    .then(() => {
      state.startedAt = Date.now();
    })
    .finally(() => {
      state.running = undefined;
    });
  return state.running;
}

/** Tests only: forget what was started. */
export function __resetSetupChromeForTests(): void {
  delete (globalThis as typeof globalThis & { [KEY]?: ChromeState })[KEY];
}
