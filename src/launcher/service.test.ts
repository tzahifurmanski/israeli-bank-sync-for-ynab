import { describe, expect, it } from '@jest/globals';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentPlist, parseServiceArgs, plistWorkingDirectory } from './service.js';

const ROOT = '/work/Alex & <Sam>/checkout';

/** Every `<string>` of the agent file, unescaped. */
function strings(plist: string): string[] {
  return [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((m) =>
    (m[1] ?? '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
  );
}

const valueOf = (plist: string, key: string): string | undefined =>
  strings(plist.slice(plist.indexOf(`<key>${key}</key>`)))[0];

describe('the agent file install would write', () => {
  const plist = agentPlist(ROOT);

  it('sends its output and errors to the app log folder', () => {
    const log = path.join(ROOT, 'data', 'logs', 'service.log');

    expect(valueOf(plist, 'StandardOutPath')).toBe(log);
    expect(valueOf(plist, 'StandardErrorPath')).toBe(log);
  });

  it('names no path outside the checkout', () => {
    const paths = strings(plist)
      .map((value) => (value.startsWith('file:') ? fileURLToPath(value) : value))
      .filter((value) => value.includes('/'));

    expect(paths.length).toBeGreaterThanOrEqual(5);
    expect(paths.filter((p) => p !== ROOT && !p.startsWith(`${ROOT}/`))).toEqual([]);
  });

  it('starts node --import with the tsx loader, never the tsx CLI', () => {
    const list = plist.slice(plist.indexOf('<array>'), plist.indexOf('</array>'));
    const [node, flag, loader, script, ...rest] = strings(list);

    expect(node).toBe(path.join(ROOT, 'data', 'service', 'bin', 'node'));
    expect(flag).toBe('--import');
    expect(fileURLToPath(loader ?? '')).toBe(
      path.join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')
    );
    expect(script).toBe(path.join(ROOT, 'scripts', 'service-start.ts'));
    expect(rest).toEqual([]);
    expect(plist).not.toContain('.bin/tsx');
  });

  it('starts at login, restarts only after a failure, and keeps its files private', () => {
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(plist).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(plist).toMatch(/<key>Umask<\/key>\s*<integer>63<\/integer>/);
  });

  it('gives back the checkout it was written for', () => {
    expect(plistWorkingDirectory(plist)).toBe(ROOT);
    expect(plistWorkingDirectory('<plist/>')).toBeNull();
  });
});

describe('parseServiceArgs', () => {
  it.each(['install', 'uninstall', 'status'] as const)('takes %s', (action) => {
    expect(parseServiceArgs([action])).toEqual({ kind: 'run', action });
  });

  it('asks for help', () => {
    expect(parseServiceArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parseServiceArgs(['-h'])).toEqual({ kind: 'help' });
  });

  it.each([[[]], [['load']], [['install', '--yes']]])('refuses %j', (argv) => {
    expect(parseServiceArgs(argv).kind).toBe('error');
  });
});
