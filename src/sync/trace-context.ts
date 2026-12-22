/**
 * Which operation the running code belongs to (DECISIONS #170). A trace is one thing a person did
 * (a click, a sync, the server's start); a span is one step of it. The log writer stamps both on
 * every record, so everything one click caused is found by one id.
 *
 * The ids and the header are W3C Trace Context (`traceparent`), so the files can be read by a
 * tracing tool later. There is no OpenTelemetry package: this file is the whole mechanism.
 *
 * Server and worker only: it needs `node:async_hooks`. A module the browser also loads must never
 * import it. The store lives on `globalThis` like the log's queue, because Next bundles one copy
 * of this module per route and they must all see the same context.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

export interface TraceContext {
  /** 32 lower-case hex digits, never all zero. */
  readonly traceId: string;
  /** 16 lower-case hex digits, never all zero. */
  readonly spanId: string;
  readonly parentSpanId?: string;
}

const STORE_KEY = '__ynabSyncTraceContext';

function store(): AsyncLocalStorage<TraceContext> {
  const g = globalThis as typeof globalThis & { [STORE_KEY]?: AsyncLocalStorage<TraceContext> };
  g[STORE_KEY] ??= new AsyncLocalStorage<TraceContext>();
  return g[STORE_KEY];
}

/** `bytes` random bytes in hex. All zero is not a valid W3C id, so it is drawn again. */
function randomId(bytes: number): string {
  for (;;) {
    const id = randomBytes(bytes).toString('hex');
    if (/[^0]/.test(id)) return id;
  }
}

export const newSpanId = (): string => randomId(8);

/** A new operation, with its first span. */
export function newTrace(): TraceContext {
  return { traceId: randomId(16), spanId: newSpanId() };
}

/** A step inside `parent`: the same trace, a span of its own. */
export function childOf(parent: TraceContext): TraceContext {
  return { traceId: parent.traceId, spanId: newSpanId(), parentSpanId: parent.spanId };
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/** The `traceparent` header naming `context` as the caller. */
export function formatTraceparent(context: TraceContext): string {
  return `00-${context.traceId}-${context.spanId}-01`;
}

/**
 * The span a request opens: a child of the caller its `traceparent` names, or a new trace when the
 * header is absent or is not exactly a version 00 header with ids that are not all zero. The
 * header comes from outside, so nothing of a malformed one is kept.
 */
export function traceFromHeader(header: string | null | undefined): TraceContext {
  const match = TRACEPARENT.exec(header ?? '');
  const traceId = match?.[1];
  const spanId = match?.[2];
  if (!traceId || !spanId || !/[^0]/.test(traceId) || !/[^0]/.test(spanId)) return newTrace();
  return childOf({ traceId, spanId });
}

/** Run `fn`, and everything it awaits or starts, inside `context`. */
export function runWithTrace<T>(context: TraceContext, fn: () => T): T {
  return store().run(context, fn);
}

/** The context the running code is in, or undefined outside every trace. */
export function currentTrace(): TraceContext | undefined {
  return store().getStore();
}
