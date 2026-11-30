import { describe, it, expect } from '@jest/globals';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ONE_ZERO_CLIENT_PEM_ENV,
  pinOneZeroClientPemPath,
  repoRootOfServerModule,
} from './onezero-client-pem.js';

// DECISIONS #119: every process that talks to OneZero names its certificate file in
// the variable the patched library reads, from its own project root.
describe('pinOneZeroClientPemPath', () => {
  it('names <root>/config/onezero-client.pem when the variable is unset, and returns it', () => {
    const env: Record<string, string | undefined> = {};
    const pemPath = pinOneZeroClientPemPath('/repo', env);
    expect(pemPath).toBe(join('/repo', 'config', 'onezero-client.pem'));
    expect(env).toEqual({ YNAB_SYNC_ONEZERO_CLIENT_PEM: pemPath });
  });

  it("keeps the user's own path, trimmed", () => {
    const env = { [ONE_ZERO_CLIENT_PEM_ENV]: '  /secure/onezero.pem ' };
    expect(pinOneZeroClientPemPath('/repo', env)).toBe('/secure/onezero.pem');
    expect(env[ONE_ZERO_CLIENT_PEM_ENV]).toBe('/secure/onezero.pem');
  });

  it('treats a blank value as unset', () => {
    const env = { [ONE_ZERO_CLIENT_PEM_ENV]: '   ' };
    expect(pinOneZeroClientPemPath('/repo', env)).toBe(
      join('/repo', 'config', 'onezero-client.pem')
    );
  });

  it('keeps a relative path as given: the library refuses it with its own readable error', () => {
    const env = { [ONE_ZERO_CLIENT_PEM_ENV]: 'config/onezero-client.pem' };
    expect(pinOneZeroClientPemPath('/repo', env)).toBe('config/onezero-client.pem');
  });

  it("writes this process's own environment by default", () => {
    const saved = process.env[ONE_ZERO_CLIENT_PEM_ENV];
    delete process.env[ONE_ZERO_CLIENT_PEM_ENV];
    try {
      const pemPath = pinOneZeroClientPemPath('/repo');
      expect(process.env[ONE_ZERO_CLIENT_PEM_ENV]).toBe(pemPath);
    } finally {
      if (saved === undefined) delete process.env[ONE_ZERO_CLIENT_PEM_ENV];
      else process.env[ONE_ZERO_CLIENT_PEM_ENV] = saved;
    }
  });

  it('is the variable the patched library reads', () => {
    expect(ONE_ZERO_CLIENT_PEM_ENV).toBe('YNAB_SYNC_ONEZERO_CLIENT_PEM');
  });
});

describe('repoRootOfServerModule', () => {
  it.each(['src/index.ts', 'dist/index.js'])('finds the repository root from %s', (file) => {
    const url = pathToFileURL(join('/repo', 'mcp-servers', 'israeli-banks', file)).href;
    expect(repoRootOfServerModule(url)).toBe('/repo');
  });

  it('is this checkout for this very file', () => {
    expect(repoRootOfServerModule(import.meta.url)).toBe(
      join(import.meta.dirname, '..', '..', '..')
    );
  });
});
