/**
 * The sync worker's environment: an allow-list, not the server's whole environment
 * (DECISIONS #130).
 *
 * The worker gets its credentials on stdin, never from the environment. But it runs third-party
 * code (the scraper library, Puppeteer) and a browser, and until DECISIONS #130 it inherited everything
 * set in the shell that started the app: a cloud key, a service-account token, an API key for
 * another tool. {@link workerEnv} passes only what the worker, Node and the browser need. The
 * guard `src/ci/worker-env.test.ts` parses the worker's code and the patched library and fails
 * when either reads a variable this list drops.
 *
 * Names are matched without regard to case (Windows spells them `SystemRoot`, proxies are set
 * as both `HTTPS_PROXY` and `https_proxy`). A name that looks like a secret never passes, even
 * one a prefix below admits.
 */

/** Exact names the worker keeps, grouped by who needs them. */
export const WORKER_ENV_NAMES: readonly string[] = [
  // The process itself: where programs are, whose session it is, where to write temp files.
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  // Time and language: the scrapers stamp a row with the host's LOCAL midnight, so TZ matters.
  'TZ',
  'LANG',
  'LANGUAGE',
  // Terminal output of the worker's diagnostics (read back as stderr lines).
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  // A visible browser on Linux (Hapoalim, Isracard and Amex sign in in a window): the display,
  // its X authority file, the session bus, Chromium's setuid sandbox helper, and fontconfig.
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'DBUS_SESSION_BUS_ADDRESS',
  'CHROME_DEVEL_SANDBOX',
  'FONTCONFIG_FILE',
  'FONTCONFIG_PATH',
  // Where a Linux Chromium (or a Node built against them) finds its shared libraries.
  'LD_LIBRARY_PATH',
  // macOS CoreFoundation's text encoding, which a GUI-started process carries.
  '__CF_USER_TEXT_ENCODING',
  // Windows: what Node and Chromium need to start there (the app is not tested on Windows).
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'SYSTEMDRIVE',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  // A proxy, and the certificates a proxy that inspects TLS needs trusted. Read by Chromium and
  // by Node's fetch under NODE_USE_ENV_PROXY. A proxy URL can carry a user name and password;
  // a user behind such a proxy needs it in the worker all the same.
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'AUTO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  // Node, deliberately chosen. NOT NODE_OPTIONS: the worker's loader comes from its own command
  // line (`workerCommand`: `node --import <tsx>`), and NODE_OPTIONS can preload any code
  // (`--require`, `--import`) or open a debugger port (`--inspect`) in the one process that
  // holds every bank credential. NOT NODE_PATH (redirects module resolution) and NOT
  // NODE_TLS_REJECT_UNAUTHORIZED (switches off certificate checks on the bank connections).
  'NODE_ENV',
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_SYSTEM_CA',
  'NODE_USE_ENV_PROXY',
  'NODE_NO_WARNINGS',
  'NODE_DISABLE_COLORS',
  'NODE_ICU_DATA',
  'NODE_V8_COVERAGE',
  // The app's own knobs that the WORKER reads (the guard lists every read):
  // the OneZero client certificate file (the patched library; DECISIONS #119) …
  'YNAB_SYNC_ONEZERO_CLIENT_PEM',
  // … and the test-only loopback YNAB (validated loopback-only by `ynab-base-url.ts`).
  'YNAB_SYNC_TEST_YNAB_BASE_URL',
  // Demo mode (DECISIONS #129): its one switch, and the loopback stand-in YNAB the demo worker
  // must use, both read only through `src/sync/demo-mode.ts`. Without them a demo sync would run
  // as a real one (and refuse, since it has no real YNAB).
  'YNAB_SYNC_DEMO',
  'YNAB_SYNC_DEMO_YNAB_URL',
];

/**
 * Prefixes the worker keeps: the locale categories (`LC_ALL`, `LC_CTYPE`, …), Puppeteer's own
 * settings (`PUPPETEER_EXECUTABLE_PATH`, and the per-job `PUPPETEER_TMP_DIR` the server sets,
 * DECISIONS #86), and the XDG base directories a Linux browser uses.
 *
 * NOT `DEBUG` or `DEBUG_*`: with `DEBUG=puppeteer:*` (or `*`) Puppeteer logs every browser
 * protocol message, and a typed password goes out one character per event, which redacting whole
 * values cannot catch, into the server's log file. Scraper debug output is for a fallback script
 * run by hand in your own terminal, never for the app's worker.
 */
export const WORKER_ENV_PREFIXES: readonly string[] = ['LC_', 'PUPPETEER_', 'XDG_'];

/** Words that mark a secret, anywhere in a name. */
const SECRET_WORDS =
  /TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY/;

/** Prefixes of whole families never passed: 1Password's service accounts and connect server, and cloud credentials. */
const SECRET_PREFIXES = ['OP_', 'AWS_', 'AZURE_', 'GOOGLE_', 'GCP_', 'GCLOUD_'];

const NAMES = new Set(WORKER_ENV_NAMES.map((n) => n.toUpperCase()));

/** True for a name that looks like it holds a secret: such a name never reaches the worker. */
export function isSecretLikeEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return SECRET_WORDS.test(upper) || SECRET_PREFIXES.some((p) => upper.startsWith(p));
}

/** True when the worker keeps a variable of this name. */
export function isWorkerEnvName(name: string): boolean {
  if (isSecretLikeEnvName(name)) return false;
  const upper = name.toUpperCase();
  return NAMES.has(upper) || WORKER_ENV_PREFIXES.some((p) => upper.startsWith(p));
}

/**
 * The worker's environment: the allowed variables of `source` (the server's environment), then
 * `set`, the values the server sets for this worker (`PUPPETEER_TMP_DIR`). A name in `set` must
 * be one the list allows, or this throws: the list is the only door. Returns a new object.
 */
export function workerEnv(
  source: Readonly<Record<string, string | undefined>>,
  set: Readonly<Record<string, string>> = {}
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && isWorkerEnvName(name)) env[name] = value;
  }
  for (const [name, value] of Object.entries(set)) {
    if (!isWorkerEnvName(name)) {
      throw new Error(`workerEnv: ${name} is not on the worker's environment allow-list`);
    }
    env[name] = value;
  }
  return env;
}
