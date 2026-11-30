import { describe, expect, it } from '@jest/globals';
import {
  WORKER_ENV_NAMES,
  WORKER_ENV_PREFIXES,
  isSecretLikeEnvName,
  isWorkerEnvName,
  workerEnv,
} from './worker-env.js';

// DECISIONS #130: the worker's environment is an allow-list. Invented values throughout.
const SHELL_ENV: Record<string, string | undefined> = {
  PATH: '/usr/bin:/bin',
  HOME: '/home/alex',
  USER: 'alex',
  LOGNAME: 'alex',
  SHELL: '/bin/zsh',
  TMPDIR: '/tmp/alex',
  TZ: 'Asia/Jerusalem',
  LANG: 'he_IL.UTF-8',
  LC_ALL: 'he_IL.UTF-8',
  LC_CTYPE: 'UTF-8',
  DISPLAY: ':0',
  WAYLAND_DISPLAY: 'wayland-0',
  XAUTHORITY: '/home/alex/.Xauthority',
  XDG_RUNTIME_DIR: '/run/user/1000',
  HTTPS_PROXY: 'http://proxy.invalid:3128',
  https_proxy: 'http://proxy.invalid:3128',
  NO_PROXY: 'localhost,127.0.0.1',
  no_proxy: 'localhost',
  NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem',
  PUPPETEER_EXECUTABLE_PATH: '/opt/chrome/chrome',
  YNAB_SYNC_ONEZERO_CLIENT_PEM: '/home/alex/onezero.pem',
  YNAB_SYNC_TEST_YNAB_BASE_URL: 'http://127.0.0.1:4010',
  YNAB_SYNC_DEMO: '1',
  YNAB_SYNC_DEMO_YNAB_URL: 'http://127.0.0.1:4011',
  TSX_DISABLE_CACHE: '1',
  ESBUILD_WORKER_THREADS: '0',
  // Dropped: secrets, and everything nobody listed.
  SOME_API_TOKEN: 'invented-token-1',
  GITHUB_TOKEN: 'invented-token-2',
  NODE_AUTH_TOKEN: 'invented-token-3',
  OP_SERVICE_ACCOUNT_TOKEN: 'invented-token-4',
  OP_CONNECT_HOST: 'http://op-connect.invalid',
  AWS_ACCESS_KEY_ID: 'invented-key-id',
  AWS_SECRET_ACCESS_KEY: 'invented-key',
  GOOGLE_APPLICATION_CREDENTIALS: '/home/alex/gcp.json',
  AZURE_CLIENT_SECRET: 'invented-secret',
  STRIPE_API_KEY: 'invented-api-key',
  DB_PASSWORD: 'invented-password',
  NODE_OPTIONS: '--require /home/alex/hook.js',
  NODE_PATH: '/home/alex/modules',
  NODE_TLS_REJECT_UNAUTHORIZED: '0',
  YNAB_SYNC_FAKE_CREDENTIALS: '1',
  SYNC_STAGGER_MS: '0',
  ISRAELI_BANKS_VAULT: 'Finance',
  YNAB_SYNC_OP_ITEM: 'YNAB-Sync-Credentials',
  EDITOR: 'vim',
  UNSET_ONE: undefined,
};

describe('workerEnv', () => {
  it('keeps what the worker, Node and the browser need, and nothing else', () => {
    expect(workerEnv(SHELL_ENV)).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/home/alex',
      USER: 'alex',
      LOGNAME: 'alex',
      SHELL: '/bin/zsh',
      TMPDIR: '/tmp/alex',
      TZ: 'Asia/Jerusalem',
      LANG: 'he_IL.UTF-8',
      LC_ALL: 'he_IL.UTF-8',
      LC_CTYPE: 'UTF-8',
      DISPLAY: ':0',
      WAYLAND_DISPLAY: 'wayland-0',
      XAUTHORITY: '/home/alex/.Xauthority',
      XDG_RUNTIME_DIR: '/run/user/1000',
      HTTPS_PROXY: 'http://proxy.invalid:3128',
      https_proxy: 'http://proxy.invalid:3128',
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem',
      PUPPETEER_EXECUTABLE_PATH: '/opt/chrome/chrome',
      YNAB_SYNC_ONEZERO_CLIENT_PEM: '/home/alex/onezero.pem',
      YNAB_SYNC_TEST_YNAB_BASE_URL: 'http://127.0.0.1:4010',
      YNAB_SYNC_DEMO: '1',
      YNAB_SYNC_DEMO_YNAB_URL: 'http://127.0.0.1:4011',
    });
  });

  it('adds the values the server sets for this worker, over the inherited ones', () => {
    const env = workerEnv(
      { PATH: '/bin', PUPPETEER_TMP_DIR: '/tmp/stale' },
      { PUPPETEER_TMP_DIR: '/tmp/ynab-sync-browser-AbC123' }
    );
    expect(env).toEqual({ PATH: '/bin', PUPPETEER_TMP_DIR: '/tmp/ynab-sync-browser-AbC123' });
  });

  it('refuses to set a name the list does not allow: the list is the only door', () => {
    expect(() => workerEnv({}, { SOME_API_TOKEN: 'x' })).toThrow(
      "workerEnv: SOME_API_TOKEN is not on the worker's environment allow-list"
    );
    expect(() => workerEnv({}, { EDITOR: 'vim' })).toThrow(/EDITOR is not on/);
  });

  it('returns a new object and never changes its inputs', () => {
    const source = { PATH: '/bin', SOME_API_TOKEN: 'x' };
    const env = workerEnv(source);
    env.PATH = '/changed';
    expect(source).toEqual({ PATH: '/bin', SOME_API_TOKEN: 'x' });
  });

  it('matches names without regard to case (Windows spells them SystemRoot)', () => {
    expect(
      workerEnv({ SystemRoot: 'C:\\Windows', Path: 'C:\\bin', userprofile: 'C:\\Users\\alex' })
    ).toEqual({
      SystemRoot: 'C:\\Windows',
      Path: 'C:\\bin',
      userprofile: 'C:\\Users\\alex',
    });
  });
});

// What a Linux Chromium and a proxy auto-config setup need.
describe('the Linux and proxy names', () => {
  it.each([
    'CHROME_DEVEL_SANDBOX',
    'FONTCONFIG_FILE',
    'FONTCONFIG_PATH',
    'LD_LIBRARY_PATH',
    'AUTO_PROXY',
    'auto_proxy',
  ])('%s passes', (name) => {
    expect(workerEnv({ [name]: '/invented' })).toEqual({ [name]: '/invented' });
  });
});

describe('a name that looks like a secret never passes', () => {
  it.each([
    'SOME_API_TOKEN',
    'some_api_token',
    'GITHUB_TOKEN',
    'NODE_AUTH_TOKEN',
    'NPM_TOKEN',
    'OP_SERVICE_ACCOUNT_TOKEN',
    'OP_CONNECT_TOKEN',
    'OP_SESSION_my',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AZURE_CLIENT_SECRET',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GCP_SA_KEY',
    'STRIPE_APIKEY',
    'DB_PASSWORD',
    'GPG_PASSPHRASE',
    'SSH_PRIVATE_KEY',
    // Even under a prefix the list admits.
    'PUPPETEER_API_TOKEN',
    'LC_SECRET',
    'XDG_PASSWORD_STORE',
    'DEBUG_TOKEN',
  ])('%s', (name) => {
    expect(isSecretLikeEnvName(name)).toBe(true);
    expect(isWorkerEnvName(name)).toBe(false);
    expect(workerEnv({ [name]: 'invented' })).toEqual({});
  });

  it('no listed name and no prefix looks like a secret itself', () => {
    for (const name of [...WORKER_ENV_NAMES, ...WORKER_ENV_PREFIXES]) {
      expect({ name, secretLike: isSecretLikeEnvName(name) }).toEqual({ name, secretLike: false });
    }
  });
});

describe('what is deliberately left out', () => {
  it.each([
    // Code injection or a debugger port in the process holding the credentials.
    'NODE_OPTIONS',
    'NODE_PATH',
    // Certificate checks off on the bank connections.
    'NODE_TLS_REJECT_UNAUTHORIZED',
    // Server-side knobs: the server reads them and hands the worker the result in the JobSpec.
    'SYNC_STAGGER_MS',
    'SYNC_DEFAULT_MONTHS',
    'ISRAELI_BANKS_SHOW_BROWSER',
    'YNAB_BUDGET_ID',
    'YNAB_SYNC_PROJECT_ROOT',
    'YNAB_SYNC_FAKE_CREDENTIALS',
    'YNAB_SYNC_SESSION_RETENTION_DAYS',
    // Puppeteer's and the scraper library's debug output: with DEBUG=puppeteer:* every browser
    // protocol message is logged, a typed password one character per event, which redacting
    // whole values cannot catch.
    'DEBUG',
    'DEBUG_COLORS',
    'DEBUG_DEPTH',
    // Test tooling: the demo's real-process tests set them on the processes they spawn
    // themselves; no production worker needs them.
    'TSX_DISABLE_CACHE',
    'ESBUILD_WORKER_THREADS',
    // The worker never calls op.
    'ISRAELI_BANKS_VAULT',
    'YNAB_SYNC_OP_VAULT',
    'YNAB_SYNC_OP_ITEM',
  ])('%s', (name) => {
    expect(isWorkerEnvName(name)).toBe(false);
  });
});
