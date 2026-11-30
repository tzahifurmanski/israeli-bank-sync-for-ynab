// @vitest-environment node
/**
 * The boot hook's two exports (`src/instrumentation.ts`): Next calls `register` once at start and
 * `onRequestError` for every request that failed on the server. Both run only in the Node
 * runtime; the work itself is `server-boot.ts`'s, tested beside it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({ bootServer: vi.fn(), logRequestError: vi.fn() }));
vi.mock('./lib/server-boot', () => mocks);

import { onRequestError, register } from './instrumentation';

const request = { path: '/session/x', method: 'GET', headers: {} };
const context = {
  routerKind: 'App Router',
  routePath: '/session/[id]',
  routeType: 'render',
  renderSource: 'server-rendering',
  revalidateReason: undefined,
  renderType: 'dynamic',
} as const;

beforeEach(() => {
  mocks.bootServer.mockReset().mockResolvedValue(undefined);
  mocks.logRequestError.mockReset();
});

afterEach(() => vi.unstubAllEnvs());

describe('instrumentation.ts', () => {
  it('in the Node runtime, register boots the server and onRequestError hands the failure to the log', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    const error = new Error('render failed');

    await register();
    await onRequestError(error, request, context);

    expect(mocks.bootServer).toHaveBeenCalledTimes(1);
    expect(mocks.logRequestError).toHaveBeenCalledWith(error, request, context);
  });

  it('does nothing in any other runtime', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'edge');

    await register();
    await onRequestError(new Error('render failed'), request, context);

    expect(mocks.bootServer).not.toHaveBeenCalled();
    expect(mocks.logRequestError).not.toHaveBeenCalled();
  });
});
