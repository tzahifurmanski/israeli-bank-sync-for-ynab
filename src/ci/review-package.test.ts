import { expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

it('packs a runnable review server with the project version, licence and notices', () => {
  const destination = fs.mkdtempSync(path.resolve('.review-pack-'));
  try {
    const workspace = 'mcp-servers/review';
    const report = execFileSync(
      'npm',
      ['pack', '--offline', '--json', '--pack-destination', destination],
      {
        cwd: workspace,
        encoding: 'utf8',
        env: { ...process.env, npm_config_cache: path.join(destination, '.npm-cache') },
      }
    );
    const [pack] = JSON.parse(report) as { files: { path: string }[] }[];
    if (!pack) throw new Error('npm pack returned no package');
    const files = pack.files.map((file) => file.path);
    const notices = ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md'];
    expect(files).toEqual(expect.arrayContaining(['package.json', 'dist/index.js', ...notices]));
    expect(files.filter((file) => file.includes('test') || file.startsWith('src/'))).toEqual([]);

    // Stage only what npm included, with the installed SDK available from node_modules.
    for (const file of files) {
      fs.cpSync(path.join(workspace, file), path.join(destination, file));
    }
    const manifest = JSON.parse(
      fs.readFileSync(path.join(destination, 'package.json'), 'utf8')
    ) as {
      name: string;
      version: string;
      bin: Record<string, string>;
    };
    const root = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { version: string };
    expect(manifest.version).toBe(root.version);
    expect(manifest.name).toBe('israeli-bank-sync-review');
    expect(manifest.bin).toEqual({ 'israeli-bank-sync-review': 'dist/index.js' });
    for (const file of notices) {
      expect(fs.readFileSync(path.join(destination, file), 'utf8')).toBe(
        fs.readFileSync(file, 'utf8')
      );
    }

    // Initialize over stdio without calling the app.
    const input = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'pack-test', version: '1' },
      },
    });
    const entry = manifest.bin[manifest.name];
    if (!entry) throw new Error('Missing review bin');
    expect(fs.readFileSync(path.join(destination, entry), 'utf8')).toMatch(
      /^#!\/usr\/bin\/env node\n/
    );
    const output = execFileSync(process.execPath, [entry], {
      cwd: destination,
      input: input + '\n',
      encoding: 'utf8',
      timeout: 5000,
    });
    const response = JSON.parse(output) as { result: { serverInfo: unknown } };
    expect(response.result.serverInfo).toEqual({ name: manifest.name, version: root.version });
  } finally {
    fs.rmSync(destination, { recursive: true, force: true });
  }
}, 30000);
