import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { LOOPBACK_HOST } from '../launcher/server-args.js';
import { PROVIDER_KEYS } from '../sync/dashboard-view.js';
import { apiOperations, apiRoutes, exportedMethods, routeFiles } from './api-routes.js';
import {
  documentedOperations,
  openApiPath,
  operationProblems,
  operationsWithoutResponse,
  refProblems,
  resolveRef,
  structureProblems,
} from './openapi-check.js';

/**
 * OpenAPI guard (DECISIONS #127).
 *
 * `docs/openapi.yaml` describes the local app's HTTP routes for a client or an agent. It is
 * only worth having while it names the routes that exist, so this suite holds it to the route
 * files:
 *
 *   1. It parses as YAML, duplicate keys refused, into an OpenAPI 3.1 document.
 *   2. Its (path, method) pairs are exactly the ones the `route.ts` files under
 *      `web/src/app/api` export, in both directions. The routes come from `./api-routes.ts`,
 *      the same discovery the architecture doc's route check uses.
 *   3. It holds together: every operation has an id and at least one response, every path
 *      parameter is declared, and every `$ref` resolves inside the document.
 *   4. It says what the guards do: one loopback server, no authentication, and the
 *      same-origin check's 403 on every operation (every handler opens with
 *      `requireSameOrigin`, which `web/src/lib/route-guard-coverage.test.ts` pins).
 *
 * The rules are pure functions in `./openapi-check.ts`, each with cases of its own below, so a
 * loosened rule fails here even while the real document passes. What this suite cannot check
 * is whether a schema matches what a handler returns. That stays a review job.
 *
 * Pure fs, repo root = `process.cwd()`. Run via
 * `npm run test:sync -- src/ci/openapi-guard.test.ts`.
 */

const ROOT = process.cwd();
const DOCUMENT_FILE = 'docs/openapi.yaml';
const FORBIDDEN = '#/components/responses/Forbidden';

/** The one place the app listens: the launcher's bind address, and the port of `scripts/app.ts`
 *  and `web/package.json`. */
const SERVER_URL = `http://${LOOPBACK_HOST}:3141`;

/**
 * What `info.description` must keep saying, whitespace-normalised. A client or an agent reads
 * these before it calls a route; the wording around them is free.
 */
const STATED_RULES = [
  'The server binds 127.0.0.1 only',
  'There is no authentication',
  'Every request must be same-origin, with a loopback Host',
  'No route returns a credential value',
  'A person approves every row',
];

type JsonObject = Record<string, unknown>;

function loadDocument(): JsonObject {
  const doc: unknown = parseYaml(fs.readFileSync(path.join(ROOT, DOCUMENT_FILE), 'utf8'), {
    uniqueKeys: true,
  });
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new Error(`${DOCUMENT_FILE}: must be a YAML mapping`);
  }
  return doc as JsonObject;
}

/** A node of `doc` by JSON pointer, as an object to change in a test. */
function nodeAt(doc: unknown, pointer: string): JsonObject {
  const node = resolveRef(doc, pointer);
  if (typeof node !== 'object' || node === null) throw new Error(`no object at ${pointer}`);
  return node as JsonObject;
}

/** The operations the route files serve, in OpenAPI's spelling. */
function servedOperations(): string[] {
  return apiOperations(ROOT).map(openApiPath).sort();
}

describe(`the OpenAPI description (${DOCUMENT_FILE})`, () => {
  it('parses as YAML into an OpenAPI 3.1 document', () => {
    expect(loadDocument().openapi).toMatch(/^3\.1\.\d+$/);
  });

  it('describes exactly the routes and methods the route files serve', () => {
    // Vacuity guards: discovery found the routes, and every route file exports a handler.
    expect(apiRoutes(ROOT).length).toBeGreaterThan(10);
    const silent = routeFiles(ROOT).filter(
      ({ file }) => exportedMethods(fs.readFileSync(path.join(ROOT, file), 'utf8')).length === 0
    );
    expect(silent).toEqual([]);

    // Both directions: a route or a method missing here fails, and so does one that no route
    // file serves. The fix is in the message: add or remove that operation in the document.
    expect(operationProblems(documentedOperations(loadDocument()), servedOperations())).toEqual([]);
  });

  it('holds together: ids, responses, path parameters and every $ref', () => {
    const doc = loadDocument();
    expect(structureProblems(doc)).toEqual([]);
    expect(refProblems(doc)).toEqual([]);
  });

  it("answers 403 with the request guard's response on every operation", () => {
    expect(operationsWithoutResponse(loadDocument(), '403', FORBIDDEN)).toEqual([]);
  });

  it('names the one loopback server and asks for no authentication', () => {
    const doc = loadDocument();
    expect(doc.servers).toEqual([{ url: SERVER_URL, description: expect.any(String) }]);
    expect(doc.security).toEqual([]);
  });

  it('states the rules a client must know before it calls a route', () => {
    const { description: text } = nodeAt(loadDocument(), '#/info');
    const description = (typeof text === 'string' ? text : '').replace(/\s+/g, ' ');
    expect(STATED_RULES.filter((rule) => !description.includes(rule))).toEqual([]);
  });

  // One shape no route test reads: the provider tiles follow the providers the app syncs
  // (DECISIONS #147), so the documented enum must follow them too.
  it('lists exactly the dashboard provider keys in ProviderKey', () => {
    const { enum: keys } = nodeAt(loadDocument(), '#/components/schemas/ProviderKey');
    expect(keys).toEqual([...new Set(Object.values(PROVIDER_KEYS))]);
  });
});

describe('the route discovery (./api-routes.ts)', () => {
  it('maps a route file to its URL path, keeping the dynamic segments', () => {
    expect(routeFiles(ROOT)).toContainEqual({
      route: '/api/sessions/[id]/import',
      file: 'web/src/app/api/sessions/[id]/import/route.ts',
    });
    // The same order a plain sort gives, which the architecture doc's check compares against.
    expect(apiRoutes(ROOT)).toEqual([...apiRoutes(ROOT)].sort());
  });

  it('reads every exported method, in each way a file can export one', () => {
    const source = [
      'export async function POST(request: Request) {}',
      'export function GET() {}',
      'export const PATCH = async () => new Response();',
      'const remove = () => new Response();',
      'export { remove as DELETE };',
      "export { PUT } from './elsewhere';",
    ].join('\n');
    expect(exportedMethods(source)).toEqual(['DELETE', 'GET', 'PATCH', 'POST', 'PUT']);
  });

  it('ignores what is not an exported handler', () => {
    const source = [
      '// export function GET() {}',
      "const text = 'export function POST() {}';",
      'function PATCH() {}',
      'export function helper() {}',
      'export const runtime = "nodejs";',
      'export const { PUT } = handlers;',
      'export default function () {}',
      "export * from './a';",
      "export * as DELETE from './b';",
      'export function GET() {}',
      'export { GET as OPTIONS, OPTIONS as GET };',
    ].join('\n');
    expect(exportedMethods(source)).toEqual(['GET', 'OPTIONS']);
  });
});

describe('the OpenAPI rules (./openapi-check.ts)', () => {
  /** A minimal valid document around `paths`. */
  const docWith = (paths: unknown, extra: JsonObject = {}): JsonObject => ({
    openapi: '3.1.0',
    info: { title: 'x', version: '1' },
    paths,
    ...extra,
  });
  const operation = (id: string, extra: JsonObject = {}): JsonObject => ({
    operationId: id,
    responses: { '200': { description: 'ok' } },
    ...extra,
  });

  it('spells a Next route the OpenAPI way', () => {
    expect(openApiPath('/api/sessions/[id]/transaction/[rowId]')).toBe(
      '/api/sessions/{id}/transaction/{rowId}'
    );
    expect(openApiPath('PATCH /api/sessions/[id]/transaction/bulk')).toBe(
      'PATCH /api/sessions/{id}/transaction/bulk'
    );
  });

  describe('on the real document, changed one way at a time', () => {
    const problemsAfter = (change: (doc: JsonObject) => void): string[] => {
      const doc = structuredClone(loadDocument());
      change(doc);
      return [
        ...operationProblems(documentedOperations(doc), servedOperations()),
        ...structureProblems(doc),
        ...refProblems(doc),
      ];
    };

    it('fails when a route is missing from the document', () => {
      expect(problemsAfter((doc) => delete nodeAt(doc, '#/paths')['/api/sync/cancel'])).toEqual([
        'missing from the document: POST /api/sync/cancel',
      ]);
    });

    it('fails when the document names a route no file serves', () => {
      const extra = (doc: JsonObject): void => {
        nodeAt(doc, '#/paths')['/api/sessions/{id}/export'] = {
          parameters: [{ $ref: '#/components/parameters/SessionId' }],
          get: operation('exportSession'),
        };
      };
      expect(problemsAfter(extra)).toEqual([
        'not served by any route: GET /api/sessions/{id}/export',
      ]);
    });

    it('fails when a method is missing, even while its path stays', () => {
      const bulk = '#/paths/~1api~1sessions~1{id}~1transaction~1bulk';
      expect(problemsAfter((doc) => delete nodeAt(doc, bulk).patch)).toEqual([
        'missing from the document: PATCH /api/sessions/{id}/transaction/bulk',
      ]);
      // A route with two methods, one documented: the other is reported on its own.
      expect(operationProblems(['GET /x'], ['GET /x', 'POST /x'])).toEqual([
        'missing from the document: POST /x',
      ]);
    });

    it('fails on a dangling $ref', () => {
      // One session's schema: a `$ref` that object keys alone reach (the session list's answer
      // became a `oneOf` with the waiting view, `?waiting=1`, DECISIONS #131).
      const items =
        '#/paths/~1api~1sessions~1{id}/get/responses/200/content/application~1json/schema';
      const dangle = (doc: JsonObject): void => {
        nodeAt(doc, items).$ref = '#/components/schemas/NoSuchSchema';
      };
      // The place is a JSON pointer, so it can be looked up as it is printed.
      expect(problemsAfter(dangle)).toEqual([
        `${items}: $ref "#/components/schemas/NoSuchSchema" does not resolve inside this document`,
      ]);
    });
  });

  it('lists the operations of a document, and none of one without paths', () => {
    const doc = docWith({
      '/b': { post: operation('b'), parameters: [] },
      '/a': { get: operation('a'), patch: operation('a2') },
      '/c': 'not a path item',
    });
    expect(documentedOperations(doc)).toEqual(['GET /a', 'PATCH /a', 'POST /b']);
    expect(documentedOperations(null)).toEqual([]);
    expect(documentedOperations({ openapi: '3.1.0' })).toEqual([]);
  });

  it('resolves only local references to something the document holds', () => {
    const doc = { components: { schemas: { 'a/b': { type: 'string' }, 'c~d': 1, leaf: 'x' } } };
    expect(resolveRef(doc, '#/components/schemas/a~1b')).toEqual({ type: 'string' });
    expect(resolveRef(doc, '#/components/schemas/c~0d')).toBe(1);
    expect(resolveRef(doc, '#/components/schemas/missing')).toBeUndefined();
    expect(resolveRef(doc, '#/components/schemas/leaf/deeper')).toBeUndefined();
    expect(resolveRef(doc, 'other.yaml#/components/schemas/leaf')).toBeUndefined();
    expect(resolveRef(doc, '#/toString')).toBeUndefined();

    expect(
      refProblems({ ...doc, a: [{ $ref: '#/components/schemas/leaf' }, { $ref: 7 }] })
    ).toEqual(['#/a/1: $ref 7 does not resolve inside this document']);
    expect(refProblems({ ...doc, a: { $ref: 'other.yaml#/x' } })).toEqual([
      '#/a: $ref "other.yaml#/x" does not resolve inside this document',
    ]);
  });

  it('accepts a minimal valid document', () => {
    const doc = docWith(
      {
        '/s/{id}': {
          parameters: [{ $ref: '#/components/parameters/Id' }],
          get: operation('one', { responses: { '200': {}, '4XX': {}, default: {} } }),
          post: operation('two', {
            parameters: [{ name: 'q', in: 'query' }, 'not a parameter'],
          }),
          summary: 'x',
        },
        '/t/{key}': {
          get: operation('three', { parameters: [{ name: 'key', in: 'path', required: true }] }),
        },
      },
      { components: { parameters: { Id: { name: 'id', in: 'path', required: true } } } }
    );
    expect(structureProblems(doc)).toEqual([]);
    expect(refProblems(doc)).toEqual([]);
  });

  it('refuses a document that is not OpenAPI 3.1 with a title, a version and paths', () => {
    expect(structureProblems(null)).toEqual(['the document is not a mapping']);
    expect(structureProblems([])).toEqual(['the document is not a mapping']);
    expect(structureProblems({ openapi: '3.0.3', info: { title: 'x' } })).toEqual([
      'openapi: must be a 3.1.x version',
      'info: needs a version',
      'paths: must be a mapping',
    ]);
    expect(structureProblems({ openapi: 3.1, info: { version: '1' }, paths: {} })).toEqual([
      'openapi: must be a 3.1.x version',
      'info: needs a title',
    ]);
    expect(structureProblems({ openapi: '3.1.0', paths: [] })).toEqual([
      'info: needs a title',
      'info: needs a version',
      'paths: must be a mapping',
    ]);
  });

  it('refuses a malformed path, path item or operation', () => {
    const doc = docWith({
      'api/x': { get: operation('a') },
      '/y': 'not a path item',
      '/z': { pots: operation('b'), post: 'not an operation' },
      '/w': {
        get: { responses: { '200': {} } },
        put: operation(''),
        patch: operation('a'),
        delete: { operationId: 'c' },
        head: operation('d', { responses: {} }),
        options: operation('e', { responses: { '20x': {}, '200': {} } }),
      },
    });
    expect(structureProblems(doc)).toEqual([
      'api/x: a path must start with "/"',
      '/y: must be a mapping',
      '/z: "pots" is neither an HTTP method nor a path item field',
      'POST /z: must be a mapping',
      'GET /w: needs an operationId',
      'PUT /w: needs an operationId',
      'DELETE /w: needs at least one response',
      'OPTIONS /w: "20x" is not a response code',
      'HEAD /w: needs at least one response',
      'PATCH /w: operationId "a" is already used by GET api/x',
    ]);
  });

  it('refuses a path parameter that is not declared, or one the path does not have', () => {
    const doc = docWith({
      '/s/{id}/{rowId}': {
        parameters: [{ name: 'id', in: 'path', required: false }],
        get: operation('a', { parameters: [{ name: 'other', in: 'path', required: true }] }),
      },
      '/t/{id}': { get: operation('b', { parameters: [{ name: 7, in: 'path', required: true }] }) },
    });
    expect(structureProblems(doc)).toEqual([
      'GET /s/{id}/{rowId}: path parameter "id" is not declared (in: path, required: true)',
      'GET /s/{id}/{rowId}: path parameter "rowId" is not declared (in: path, required: true)',
      'GET /s/{id}/{rowId}: declares path parameter "other", which the path does not have',
      'GET /t/{id}: path parameter "id" is not declared (in: path, required: true)',
    ]);
  });

  it('lists every operation that does not answer a status with the given response', () => {
    const forbidden = { $ref: FORBIDDEN };
    const doc = docWith({
      '/a': {
        get: operation('a', { responses: { '403': forbidden } }),
        post: operation('b', { responses: { '403': { $ref: '#/components/responses/Other' } } }),
        put: operation('c'),
        patch: operation('d', { responses: { '403': 'not a response' } }),
        delete: 'not an operation',
        head: { operationId: 'e' },
      },
    });
    expect(operationsWithoutResponse(doc, '403', FORBIDDEN)).toEqual([
      'DELETE /a',
      'HEAD /a',
      'PATCH /a',
      'POST /a',
      'PUT /a',
    ]);
  });
});
