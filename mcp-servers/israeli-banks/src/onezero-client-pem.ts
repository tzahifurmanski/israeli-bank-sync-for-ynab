/**
 * Which file holds OneZero's mTLS client certificate and key, for every process that talks to
 * OneZero (DECISIONS #119).
 *
 * The patched library (`lib/scrapers/one-zero-client-cert.js`) carries no certificate: it reads
 * one local PEM file, the path in `YNAB_SYNC_ONEZERO_CLIENT_PEM` when set, else
 * `config/onezero-client.pem` under its WORKING DIRECTORY. The processes that reach OneZero run
 * from different directories (the web server from `web/`, the MCP server from wherever Claude
 * Code starts it), so each one pins the variable from its own project root before its first
 * OneZero call. The rule for the value (the user's own setting, else the default) is the
 * library's `oneZeroClientPemPath`; this module only writes it into the environment.
 *
 * The root app re-exports this from `src/sync/onezero-client-pem.ts`, so there is one copy.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ONE_ZERO_CLIENT_PEM_ENV,
  oneZeroClientPemPath,
} from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';

export { ONE_ZERO_CLIENT_PEM_ENV };

/** `process.env`, or a child's environment being built (structural, as `project-root.ts`'s). */
export type EnvLike = Record<string, string | undefined>;

/**
 * Sets `YNAB_SYNC_ONEZERO_CLIENT_PEM` in `env` to the file this process uses: the value already
 * there when it is set (the user's override, or an earlier pin), else
 * `<projectRoot>/config/onezero-client.pem`. Reads no file. Returns the path.
 */
export function pinOneZeroClientPemPath(projectRoot: string, env: EnvLike = process.env): string {
  const pemPath = oneZeroClientPemPath(env, projectRoot);
  env[ONE_ZERO_CLIENT_PEM_ENV] = pemPath;
  return pemPath;
}

/**
 * The repository root, for a module at `<root>/mcp-servers/israeli-banks/{src,dist}/<file>`:
 * the MCP server runs from either, with any working directory.
 */
export function repoRootOfServerModule(moduleUrl: string): string {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), '..', '..', '..');
}
