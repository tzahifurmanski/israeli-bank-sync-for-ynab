import { describe, expect, it } from '@jest/globals';
import { OneZeroClientCertError } from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';
import { CONFIG_GUIDANCE, type ConfigFileReport } from '../sync/config-files.js';
import {
  accountsSummary,
  checkBuild,
  checkConfigFile,
  checkDependencies,
  checkNode,
  checkOneZeroCert,
  checkPort,
  type OneZeroCertDeps,
} from './doctor-checks.js';
import type { InstallState } from './install-state.js';

const INSTALLED: InstallState = { lockfile: { kind: 'match' }, unpatched: [] };
const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

describe('checkNode', () => {
  it('ok when Node meets engines, naming both', () => {
    expect(checkNode({ version: 'v26.1.0', engines: '>=22.0.0', nvmrc: '26' })).toEqual({
      status: 'ok',
      detail: 'Node 26.1.0, and package.json engines asks for >=22.0.0.',
    });
  });

  it('a problem when Node is older than engines, with the version CI tests', () => {
    expect(checkNode({ version: 'v20.11.1', engines: '>=22.0.0', nvmrc: '26' })).toEqual({
      status: 'problem',
      detail: 'Node 20.11.1 is older than this project needs (package.json engines: >=22.0.0).',
      fix: 'install a Node version that >=22.0.0 allows (CI tests Node 26, from .nvmrc), then run npm install again',
    });
  });

  it('without .nvmrc the fix names no tested version', () => {
    expect(checkNode({ version: 'v18.0.0', engines: '>=22', nvmrc: null }).fix).toBe(
      'install a Node version that >=22 allows, then run npm install again'
    );
  });

  it('a warning when package.json names no engines', () => {
    expect(checkNode({ version: 'v26.0.0', engines: null, nvmrc: null })).toEqual({
      status: 'warning',
      detail: 'Node 26.0.0; package.json names no engines.node, so the version was not checked.',
    });
  });
});

describe('checkDependencies', () => {
  it('ok when node_modules matches the lockfile and every patch is in place', () => {
    expect(checkDependencies({ installed: true, install: INSTALLED })).toEqual({
      status: 'ok',
      detail: 'node_modules matches package-lock.json, and every patch in patches/ is applied.',
    });
  });

  it('a problem when nothing is installed', () => {
    expect(checkDependencies({ installed: false, install: INSTALLED })).toEqual({
      status: 'problem',
      detail: 'the dependencies are not installed (no node_modules/.package-lock.json).',
      fix: 'run npm install',
    });
  });

  it('a missing patch: the package folder is removed and installed again', () => {
    const result = checkDependencies({
      installed: true,
      install: {
        lockfile: { kind: 'match' },
        unpatched: [
          {
            packageDir: 'node_modules/israeli-bank-scrapers',
            patchFile: 'patches/israeli-bank-scrapers+6.13.0.patch',
          },
        ],
      },
    });
    expect(result).toEqual({
      status: 'problem',
      detail:
        'node_modules/israeli-bank-scrapers is missing changes from ' +
        'patches/israeli-bank-scrapers+6.13.0.patch (the patch changed after the package was installed).',
      fix: 'run rm -rf node_modules/israeli-bank-scrapers && npm install',
    });
  });

  it('a lockfile mismatch: npm install, naming how many differ and the first', () => {
    expect(
      checkDependencies({
        installed: true,
        install: {
          lockfile: { kind: 'mismatch', count: 3, first: 'node_modules/x' },
          unpatched: [],
        },
      })
    ).toEqual({
      status: 'problem',
      detail:
        'node_modules does not match package-lock.json (3 packages differ, first node_modules/x).',
      fix: 'run npm install',
    });
    expect(
      checkDependencies({
        installed: true,
        install: {
          lockfile: { kind: 'mismatch', count: 1, first: 'node_modules/y' },
          unpatched: [],
        },
      }).detail
    ).toContain('(1 package differs, first node_modules/y)');
  });

  it('both at once: one line, both facts, the one command that fixes both', () => {
    const result = checkDependencies({
      installed: true,
      install: {
        lockfile: { kind: 'mismatch', count: 2, first: 'node_modules/z' },
        unpatched: [{ packageDir: 'node_modules/p', patchFile: 'patches/p+1.0.0.patch' }],
      },
    });
    expect(result.status).toBe('problem');
    expect(result.detail).toContain('does not match package-lock.json');
    expect(result.detail).toContain('node_modules/p is missing changes from patches/p+1.0.0.patch');
    expect(result.fix).toBe('run rm -rf node_modules/p && npm install');
  });

  it('a warning when the lockfiles cannot be compared', () => {
    expect(
      checkDependencies({
        installed: true,
        install: { lockfile: { kind: 'unknown' }, unpatched: [] },
      })
    ).toEqual({
      status: 'warning',
      detail:
        'every patch in patches/ is applied, but node_modules could not be compared with package-lock.json.',
      fix: 'if a command fails, run npm install',
    });
  });

  it('names from files are cleaned of control bytes before they are printed', () => {
    const result = checkDependencies({
      installed: true,
      install: {
        lockfile: { kind: 'mismatch', count: 1, first: 'node_modules/\u001b[31mred' },
        unpatched: [],
      },
    });
    expect(result.detail).not.toContain('\u001b');
  });
});

describe('accountsSummary', () => {
  it('counts the mappings and sees a OneZero one', () => {
    expect(
      accountsSummary({
        mappings: [{ provider: 'max' }, { provider: 'oneZero' }, 'not a mapping'],
      })
    ).toEqual({ mapped: 3, mapsOneZero: true });
    expect(accountsSummary({ mappings: [{ provider: 'max' }] })).toEqual({
      mapped: 1,
      mapsOneZero: false,
    });
  });

  it('anything without a mappings list maps nothing', () => {
    expect(accountsSummary(null)).toEqual({ mapped: 0, mapsOneZero: false });
    expect(accountsSummary({ mappings: 'x' })).toEqual({ mapped: 0, mapsOneZero: false });
  });
});

describe('checkConfigFile', () => {
  const report = (overrides: Partial<ConfigFileReport>): ConfigFileReport => ({
    file: 'config/accounts.json',
    status: 'ok',
    ...overrides,
  });

  it('a valid accounts file says how many accounts it maps', () => {
    expect(checkConfigFile('accounts', report({}), 2)).toEqual({
      status: 'ok',
      detail: 'valid; it maps 2 accounts.',
    });
    expect(checkConfigFile('accounts', report({}), 1).detail).toBe('valid; it maps 1 account.');
  });

  it('a valid accounts file that maps nothing is a warning', () => {
    expect(checkConfigFile('accounts', report({}), 0)).toEqual({
      status: 'warning',
      detail: 'valid, but it maps no accounts, so a sync has nothing to fetch.',
      fix: 'add one mapping per YNAB account; the README section "Find your YNAB account ids" says where the ids are',
    });
  });

  it('another valid file is just valid', () => {
    expect(
      checkConfigFile('provider-rules', report({ file: 'config/provider-rules.json' }))
    ).toEqual({ status: 'ok', detail: 'valid.' });
  });

  it('a missing accounts file is a warning with the copy-me hint', () => {
    expect(
      checkConfigFile(
        'accounts',
        report({ status: 'missing', advice: CONFIG_GUIDANCE.accounts.missing })
      )
    ).toEqual({ status: 'warning', detail: `not there. ${CONFIG_GUIDANCE.accounts.missing}` });
  });

  it('a missing optional file is ok, with what that means', () => {
    for (const kind of ['provider-rules', 'category-rules', 'payee-aliases'] as const) {
      expect(
        checkConfigFile(
          kind,
          report({
            file: `config/${kind}.json`,
            status: 'missing',
            advice: CONFIG_GUIDANCE[kind].missing,
          })
        )
      ).toEqual({ status: 'ok', detail: `not there (optional). ${CONFIG_GUIDANCE[kind].missing}` });
    }
  });

  it('an invalid file is a problem: where and what, then the fix', () => {
    expect(
      checkConfigFile(
        'accounts',
        report({
          status: 'invalid',
          reason: 'is not valid JSON at line 3, column 14: unexpected character',
          advice: CONFIG_GUIDANCE.accounts.fix,
        })
      )
    ).toEqual({
      status: 'problem',
      detail: 'is not valid JSON at line 3, column 14: unexpected character.',
      fix: CONFIG_GUIDANCE.accounts.fix,
    });
  });

  it('a report without its words still reads as a sentence', () => {
    expect(checkConfigFile('accounts', report({ status: 'invalid' }))).toEqual({
      status: 'problem',
      detail: 'cannot be used.',
      fix: undefined,
    });
    expect(checkConfigFile('accounts', report({ status: 'missing' })).detail).toBe('not there.');
    expect(checkConfigFile('category-rules', report({ status: 'missing' })).detail).toBe(
      'not there (optional).'
    );
  });

  it('what the app passes over is a warning that names each place', () => {
    expect(
      checkConfigFile(
        'category-rules',
        report({
          file: 'config/category-rules.json',
          warnings: ['/rules/0: unknown key "colour"', 'and 2 more'],
        })
      )
    ).toEqual({
      status: 'warning',
      detail: 'loads, but the app passes over /rules/0: unknown key "colour"; and 2 more.',
      fix: 'correct or remove what is named; config/category-rules.schema.json says what each place allows',
    });
  });
});

describe('checkOneZeroCert', () => {
  const PEM = '/home/someone/checkout/config/onezero-client.pem';
  function deps(overrides: Partial<OneZeroCertDeps> = {}): OneZeroCertDeps {
    return {
      mapsOneZero: true,
      pemPath: () => PEM,
      load: () => undefined,
      openMode: () => undefined,
      platform: 'darwin',
      ...overrides,
    };
  }

  it('is not needed, and reads nothing, when no OneZero account is mapped', () => {
    let touched = false;
    const result = checkOneZeroCert(
      deps({
        mapsOneZero: false,
        pemPath: () => {
          touched = true;
          return PEM;
        },
      })
    );
    expect(result).toEqual({
      status: 'ok',
      detail: 'not needed: config/accounts.json maps no OneZero account.',
    });
    expect(touched).toBe(false);
  });

  it('is a warning, marked not checked, when the accounts file cannot be read', () => {
    expect(checkOneZeroCert(deps({ mapsOneZero: null }))).toEqual({
      status: 'warning',
      detail: 'not checked, because config/accounts.json cannot be used (its line says why).',
      skipped: 'config/accounts.json cannot be used',
    });
  });

  it('ok when the file loads and only its owner can open it', () => {
    expect(checkOneZeroCert(deps())).toEqual({
      status: 'ok',
      detail: `${PEM} holds a certificate and its matching private key, and only you can open it.`,
    });
  });

  it('on Windows the mode is not judged, and says so', () => {
    expect(checkOneZeroCert(deps({ platform: 'win32' })).detail).toBe(
      `${PEM} holds a certificate and its matching private key (its permissions are not checked on Windows).`
    );
  });

  it('a file other users can open is a warning with the same sentence the app logs', () => {
    expect(checkOneZeroCert(deps({ openMode: () => 0o644 }))).toEqual({
      status: 'warning',
      detail:
        `The OneZero client certificate file ${PEM} is open to other users of this computer ` +
        `(mode 0644), and it holds a private key. Run: chmod 600 "${PEM}"`,
    });
  });

  it("an unusable file is a problem with the loader's own reason and where it looked", () => {
    const result = checkOneZeroCert(
      deps({
        load: () => {
          throw new OneZeroClientCertError('the file is missing', PEM);
        },
      })
    );
    expect(result).toEqual({
      status: 'problem',
      detail: `the file is missing (${PEM}).`,
      fix:
        `put the OneZero app's client certificate and its private key, as one PEM file, at ${PEM}, ` +
        'or set YNAB_SYNC_ONEZERO_CLIENT_PEM to the absolute path of that file ' +
        '(docs/reference/setup-and-integrations.md, "OneZero client certificate")',
    });
  });

  it('an unusable file that is also open names both', () => {
    const result = checkOneZeroCert(
      deps({
        openMode: () => 0o640,
        load: () => {
          throw new OneZeroClientCertError(
            'its private key does not belong to its certificate',
            PEM
          );
        },
      })
    );
    expect(result.status).toBe('problem');
    expect(result.detail).toBe(
      `its private key does not belong to its certificate (${PEM}). The OneZero client ` +
        `certificate file ${PEM} is open to other users of this computer (mode 0640), and it ` +
        `holds a private key. Run: chmod 600 "${PEM}"`
    );
  });

  it('any other failure is a problem that repeats nothing from the file', () => {
    const result = checkOneZeroCert(
      deps({
        load: () => {
          throw new Error('-----BEGIN PRIVATE KEY----- ibs-doctor-key-text');
        },
      })
    );
    expect(result.status).toBe('problem');
    expect(result.detail).toBe(`${PEM} could not be checked (Error).`);
    expect(JSON.stringify(result)).not.toContain('ibs-doctor-key-text');
    const thrown: unknown = 'ibs-doctor-thrown-text';
    const odd = checkOneZeroCert(
      deps({
        load: () => {
          throw thrown;
        },
      })
    );
    expect(odd.detail).toBe(`${PEM} could not be checked (a thrown value).`);
  });
});

describe('checkPort', () => {
  it('ok when free', () => {
    expect(checkPort({ kind: 'free' }, 3141, 3000)).toEqual({
      status: 'ok',
      detail: 'free; npm run app starts the app on it.',
    });
  });

  it('ok when this app answers, with its credentials status', () => {
    expect(checkPort({ kind: 'this-app', status: 'ready' }, 3141, 3000)).toEqual({
      status: 'ok',
      detail: 'this app is already running on it (credentials: ready).',
    });
  });

  it('a problem when something else holds it', () => {
    expect(checkPort({ kind: 'foreign' }, 3141, 3000)).toEqual({
      status: 'problem',
      detail: 'something else is listening on it, not this app, so npm run app cannot start.',
      fix: 'find it with lsof -ti :3141 and stop it (never a process you did not start yourself)',
    });
  });

  it('a warning when a listener accepts and does not answer', () => {
    expect(checkPort({ kind: 'slow' }, 3141, 3000)).toEqual({
      status: 'warning',
      detail:
        'something accepted the connection but did not answer within 3 s: probably this app ' +
        'still starting (waiting for the 1Password prompt in its terminal), or hung.',
      fix: 'wait for it, or find it with lsof -ti :3141',
    });
  });

  it('a warning when it cannot be probed, with the cleaned reason', () => {
    expect(checkPort({ kind: 'unknown', detail: 'EPERM\u001b' }, 3141, 3000)).toEqual({
      status: 'warning',
      detail: 'could not be probed (EPERM); npm run app will say more if it cannot start.',
    });
  });
});

describe('checkBuild', () => {
  const URL = 'http://localhost:3141';

  it('ok when the running app was built from this checkout', () => {
    expect(
      checkBuild({
        running: { url: URL, verdict: { kind: 'current' } },
        install: INSTALLED,
        buildIdMtimeMs: null,
        newestSourceMtimeMs: 0,
      })
    ).toEqual({ status: 'ok', detail: `the app running at ${URL} was built from this checkout.` });
  });

  it('ok for a development server, which builds as it goes', () => {
    expect(
      checkBuild({
        running: { url: URL, verdict: { kind: 'dev' } },
        install: INSTALLED,
        buildIdMtimeMs: null,
        newestSourceMtimeMs: 0,
      }).detail
    ).toBe(`the app at ${URL} is a development server, which builds as it goes.`);
  });

  it('a running app from another commit is a warning with the launcher’s reason and restart', () => {
    const result = checkBuild({
      running: {
        url: URL,
        verdict: { kind: 'other-commit', running: COMMIT_A, checkout: COMMIT_B },
      },
      install: {
        lockfile: { kind: 'match' },
        unpatched: [{ packageDir: 'node_modules/p', patchFile: 'patches/p+1.0.0.patch' }],
      },
      buildIdMtimeMs: null,
      newestSourceMtimeMs: 0,
    });
    expect(result).toEqual({
      status: 'warning',
      detail:
        `the app already running at ${URL} is out of date: it was built from commit aaaaaaaaaaaa, ` +
        'and this checkout is at bbbbbbbbbbbb.',
      fix:
        'stop that app (Ctrl-C in its terminal), then run rm -rf node_modules/p && npm install && ' +
        'npm run app -- --build',
    });
  });

  it('no build yet is a warning: npm run app builds it', () => {
    expect(
      checkBuild({
        running: null,
        install: INSTALLED,
        buildIdMtimeMs: null,
        newestSourceMtimeMs: 5,
      })
    ).toEqual({
      status: 'warning',
      detail: 'there is no web build yet.',
      fix: 'npm run app builds it when it first starts',
    });
  });

  it('a build older than the sources is a warning: npm run app rebuilds it', () => {
    expect(
      checkBuild({ running: null, install: INSTALLED, buildIdMtimeMs: 4, newestSourceMtimeMs: 5 })
    ).toEqual({
      status: 'warning',
      detail: "the web build is older than this checkout's sources.",
      fix: 'npm run app rebuilds it before it starts',
    });
  });

  it('ok when the build is newer than every source', () => {
    expect(
      checkBuild({ running: null, install: INSTALLED, buildIdMtimeMs: 6, newestSourceMtimeMs: 5 })
    ).toEqual({
      status: 'ok',
      detail: 'web/.next is newer than every file it is built from.',
    });
  });
});
