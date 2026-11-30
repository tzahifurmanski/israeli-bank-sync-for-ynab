import { test, expect } from '@playwright/test';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { E2E_PORT, E2E_REALSYNC_PORT } from './e2e-ports';

/**
 * The request guard against the REAL server.
 *
 * The unit tests call the proxy and the route guard with hand-built requests. That is how
 * the original guard went wrong: its test built a request Next never produces, and the check
 * it "proved" could not fire. So this spec sends real HTTP to the running server and looks at
 * what comes back. It uses Node's `http` and not the page, because a page cannot choose its
 * `Host` or `Sec-Fetch-*` headers, which is the whole point.
 *
 * What is checked:
 *   1. A request addressed to a foreign `Host` is refused everywhere: a GET that returns data,
 *      a mutating route, and a page. This is what DNS rebinding and a device on the network
 *      look like to the server.
 *   2. A request a browser marks as coming from another site is refused, except the owner
 *      opening a page by a link.
 *   3. `/_next/image` does not exist, so it cannot relay a request to a route.
 *   4. Neither e2e server listens on a non-loopback interface.
 *   5. Every response forbids framing, a refusal included.
 *
 * Both servers here are `next dev`. The production server (`next start`) shares the proxy
 * and the routes; its bind flag is covered by `src/ci/loopback-bind.test.ts`.
 */

interface Reply {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

const HOST_REJECTED = { error: 'request rejected: unexpected Host header' };
const CROSS_SITE_REJECTED = { error: 'cross-origin request rejected' };
const FOREIGN_HOST = 'evil.example:3141';

function portOf(baseURL: string | undefined): number {
  return Number(new URL(baseURL ?? 'http://localhost:3141').port);
}

/** One real HTTP request to the server on loopback, with the headers given verbatim. */
function send(
  port: number,
  path: string,
  options: { method?: string; headers: Record<string, string> }
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: options.headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: response.headers,
          })
        );
      }
    );
    request.on('error', reject);
    request.end();
  });
}

/** Resolves to how a TCP connection attempt to `address:port` ended. */
function connect(address: string, port: number): Promise<'connected' | 'refused' | 'unreachable'> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: address, port });
    const finish = (outcome: 'connected' | 'refused' | 'unreachable') => {
      socket.destroy();
      resolve(outcome);
    };
    socket.setTimeout(3000, () => finish('unreachable'));
    socket.once('connect', () => finish('connected'));
    socket.once('error', (error: NodeJS.ErrnoException) =>
      finish(error.code === 'ECONNREFUSED' ? 'refused' : 'unreachable')
    );
  });
}

test.describe('a request addressed to a foreign Host is refused by the proxy', () => {
  // Each case asserts the proxy's OWN body. The route guard answers a foreign Host with a
  // different one, so these fail if the proxy stops running.
  test('a GET route that returns session data', async ({ baseURL }) => {
    const reply = await send(portOf(baseURL), '/api/sessions', { headers: { Host: FOREIGN_HOST } });

    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body)).toEqual(HOST_REJECTED);
  });

  test('a mutating route, even when the request claims to be same-origin', async ({ baseURL }) => {
    const reply = await send(portOf(baseURL), '/api/sync/cancel?job=no-such-job', {
      method: 'POST',
      headers: { Host: FOREIGN_HOST, 'Sec-Fetch-Site': 'same-origin' },
    });

    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body)).toEqual(HOST_REJECTED);
  });

  test('a page', async ({ baseURL }) => {
    const reply = await send(portOf(baseURL), '/', { headers: { Host: FOREIGN_HOST } });

    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body)).toEqual(HOST_REJECTED);
  });

  test('the same GET with the real Host is served', async ({ baseURL }) => {
    const port = portOf(baseURL);
    const reply = await send(port, '/api/credentials/status', {
      headers: { Host: `localhost:${port}` },
    });

    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toMatchObject({ status: 'ready' });
  });
});

test.describe('a request the browser marks as coming from another site', () => {
  test('is refused on an API route', async ({ baseURL }) => {
    const port = portOf(baseURL);
    const reply = await send(port, '/api/sessions', {
      headers: { Host: `localhost:${port}`, 'Sec-Fetch-Site': 'cross-site' },
    });

    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body)).toEqual(CROSS_SITE_REJECTED);
  });

  test('is refused on an API route however the path is spelled', async ({ baseURL }) => {
    const port = portOf(baseURL);
    const reply = await send(port, '/%61pi/sessions', {
      headers: { Host: `localhost:${port}`, 'Sec-Fetch-Site': 'cross-site' },
    });

    expect(reply.status).toBe(403);
  });

  test('is refused on a page when it is not the owner opening it (a fetch, a frame)', async ({
    baseURL,
  }) => {
    const port = portOf(baseURL);
    const reply = await send(port, '/', {
      headers: {
        Host: `localhost:${port}`,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'no-cors',
        'Sec-Fetch-Dest': 'empty',
      },
    });

    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body)).toEqual(CROSS_SITE_REJECTED);
  });

  test('is served when it is the owner following a link to a page', async ({ baseURL }) => {
    const port = portOf(baseURL);
    const reply = await send(port, '/', {
      headers: {
        Host: `localhost:${port}`,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      },
    });

    expect(reply.status).toBe(200);
  });
});

test('/_next/image does not exist, so it cannot relay a request to a route', async ({
  baseURL,
}) => {
  // With Next's image optimizer on, this request made the server call the route itself, with
  // the caller's method and no headers, and the route ran. The optimizer is off. The relay
  // target is a read-only route, so a reused server that still runs an old build (optimizer
  // on) cannot be made to do anything when this runs.
  const port = portOf(baseURL);
  const reply = await send(port, '/_next/image?url=%2Fapi%2Fcredentials%2Fstatus&w=640&q=75', {
    method: 'POST',
    headers: { Host: `localhost:${port}` },
  });

  expect(reply.status).toBe(404);
});

test('neither server listens on a non-loopback interface', async () => {
  const outside = Object.values(os.networkInterfaces())
    .flat()
    .filter((address) => address !== undefined && !address.internal && address.family === 'IPv4')
    .map((address) => address!.address);
  test.skip(outside.length === 0, 'this machine has no non-loopback IPv4 interface to try');

  // Both servers of web/playwright.config.ts are up for the whole run, whichever project a
  // spec belongs to, on the ports it booted them on (E2E_PORT / E2E_REALSYNC_PORT).
  for (const port of [E2E_PORT, E2E_REALSYNC_PORT]) {
    // Control: the server is up and reachable on loopback, so a refusal below means "not
    // bound there", not "nothing is running".
    expect({ port, outcome: await connect('127.0.0.1', port) }).toEqual({
      port,
      outcome: 'connected',
    });

    for (const address of outside) {
      // `refused`, not merely "did not connect": a timeout says nothing about the socket.
      expect({ port, address, outcome: await connect(address, port) }).toEqual({
        port,
        address,
        outcome: 'refused',
      });
    }
  }
});

test('every response forbids framing and does not name the framework', async ({ baseURL }) => {
  const port = portOf(baseURL);
  const served = { Host: `localhost:${port}` };
  const refused = { Host: FOREIGN_HOST };

  for (const [path, headers, status] of [
    ['/', served, 200],
    ['/api/credentials/status', served, 200],
    // A refusal from the proxy carries them too.
    ['/', refused, 403],
  ] as const) {
    const reply = await send(port, path, { headers });

    expect(reply.status).toBe(status);
    expect(reply.headers['x-frame-options']).toBe('DENY');
    expect(reply.headers['content-security-policy']).toBe("frame-ancestors 'none'");
    expect(reply.headers['x-content-type-options']).toBe('nosniff');
    expect(reply.headers['referrer-policy']).toBe('no-referrer');
    expect(reply.headers['x-powered-by']).toBeUndefined();
    // API JSON (bank rows, sessions) stays out of the browser's disk cache.
    if (path.startsWith('/api/')) expect(reply.headers['cache-control']).toBe('no-store');
  }
});
