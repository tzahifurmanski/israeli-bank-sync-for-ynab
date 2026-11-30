/**
 * The app's real request path on a real loopback socket, for a scenario that drives the app the
 * way an outside program on this machine does (the review MCP server, DECISIONS #131).
 *
 * An HTTP server on 127.0.0.1 with an ephemeral port (never 3141) turns each request into a web
 * `Request` carrying the headers exactly as the client sent them (`Host` included), runs it through
 * the real `proxy` (`web/src/proxy.ts`), and, when the proxy lets it pass, through the real route
 * handler, whose first statement is `requireSameOrigin`. So a request that arrives here is judged
 * by both guards on the headers the client really sends. Only the three routes the review server
 * uses are mounted; anything else is a 404, recorded like every other request.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';
import { GET as sessionsRoute } from '@/app/api/sessions/route';
import { GET as sessionRoute } from '@/app/api/sessions/[id]/route';
import { PATCH as rowRoute } from '@/app/api/sessions/[id]/transaction/[rowId]/route';

export interface LoopbackRequest {
  method: string;
  path: string;
  status: number;
  /** True when `proxy` let the request through to a route. */
  passedProxy: boolean;
}

export interface LoopbackApp {
  url: string;
  requests: LoopbackRequest[];
  close(): Promise<void>;
}

async function route(request: Request, method: string, pathname: string): Promise<Response> {
  if (method === 'GET' && pathname === '/api/sessions') return sessionsRoute(request);
  const one = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && one?.[1]) {
    return sessionRoute(request, { params: Promise.resolve({ id: one[1] }) });
  }
  const row = /^\/api\/sessions\/([^/]+)\/transaction\/([^/]+)$/.exec(pathname);
  if (method === 'PATCH' && row?.[1] && row[2]) {
    return rowRoute(request, { params: Promise.resolve({ id: row[1], rowId: row[2] }) });
  }
  return Response.json({ error: 'Not mounted in this scenario' }, { status: 404 });
}

export async function serveRoutesOnLoopback(): Promise<LoopbackApp> {
  const requests: LoopbackRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        const method = req.method ?? 'GET';
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (typeof value === 'string') headers.set(name, value);
          else if (Array.isArray(value)) headers.set(name, value.join(', '));
        }
        const body = Buffer.concat(chunks);
        // The review server sends JSON text only, so the body is passed on as that text.
        const init: { method: string; headers: Headers; body?: string } = {
          method,
          headers,
          ...(body.length > 0 ? { body: body.toString('utf8') } : {}),
        };
        // Next builds `request.url` from its own configured host, never from the header (see
        // `web/src/lib/host-guard.ts`); the guards read the header, which is the client's own.
        const url = `http://127.0.0.1${req.url ?? '/'}`;
        const gate = proxy(new NextRequest(url, init));
        const passedProxy = gate.headers.get('x-middleware-next') === '1';
        const response = passedProxy
          ? await route(new Request(url, init), method, new URL(url).pathname)
          : gate;
        requests.push({ method, path: req.url ?? '', status: response.status, passedProxy });
        res.writeHead(response.status, { 'content-type': 'application/json' });
        res.end(Buffer.from(await response.arrayBuffer()));
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
