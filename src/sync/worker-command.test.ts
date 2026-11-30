import { describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { workerCommand } from './worker-command.js';

// `npm run test:sync` runs from the repo root (as the other root suites assume).
const ROOT = process.cwd();

describe('workerCommand', () => {
  it('runs the worker script on this Node binary, with tsx loaded by --import (DECISIONS #81)', () => {
    expect(workerCommand('/srv/app')).toEqual({
      command: process.execPath,
      args: [
        '--import',
        'file:///srv/app/node_modules/tsx/dist/loader.mjs',
        '/srv/app/scripts/sync-cli.ts',
      ],
    });
  });

  it("loads the module Node resolves for `tsx` from the project root (the package's own entry)", () => {
    const resolved = createRequire(path.join(ROOT, 'package.json')).resolve('tsx');
    const script = path.join(ROOT, 'scripts', 'sync-cli.ts');
    expect(workerCommand(ROOT).args).toEqual(['--import', pathToFileURL(resolved).href, script]);
    expect(fs.existsSync(script)).toBe(true);
  });

  it('percent-encodes a project root with spaces (a file URL, not a raw path)', () => {
    expect(workerCommand('/Users/a b/app').args).toContain(
      'file:///Users/a%20b/app/node_modules/tsx/dist/loader.mjs'
    );
  });
});
