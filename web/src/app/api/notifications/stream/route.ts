import { requireSameOrigin } from '@/lib/origin-guard';
import { observeRoute } from '@/lib/observed-route';
import { subscribeNotifications } from '@/lib/notifications';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const KEEPALIVE_MS = 25_000;

/**
 * GET /api/notifications/stream
 * Server-Sent Events stream while an app tab is open. Tracks tab presence
 * so the server posts macOS notifications only when no tab is connected.
 */
export function GET(request: Request) {
  const rejected = requireSameOrigin(request);
  if (rejected) return rejected;

  return observeRoute(request, 'GET /api/notifications/stream', () => {
    const encoder = new TextEncoder();
    let cleanup = () => {};

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (request.signal.aborted) {
          controller.close();
          return;
        }
        let closed = false;
        const send = (chunk: string): void => {
          if (closed) return;
          controller.enqueue(encoder.encode(chunk));
        };

        const unsubscribe = subscribeNotifications((notification) => {
          send(`event: notification\ndata: ${JSON.stringify(notification)}\n\n`);
        });

        const keepalive = setInterval(() => {
          send(': keepalive\n\n');
        }, KEEPALIVE_MS);
        // Do not hold the Node event loop open if the process is shutting down.
        if (typeof keepalive.unref === 'function') keepalive.unref();

        cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(keepalive);
          unsubscribe();
          request.signal.removeEventListener('abort', onAbort);
        };

        const onAbort = () => {
          cleanup();
          try {
            controller.close();
          } catch {
            /* silent-ok: stream already closed */
          }
        };

        request.signal.addEventListener('abort', onAbort);
        send(': connected\n\n');
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
  });
}
