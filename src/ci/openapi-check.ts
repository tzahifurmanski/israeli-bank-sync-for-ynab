/**
 * The checks `openapi-guard.test.ts` makes on `docs/openapi.yaml`, as pure functions
 * over the parsed document, so each rule has cases of its own and a loosened rule fails even
 * while the real document passes.
 *
 * What is checked: the document describes exactly the operations the route files serve, and it
 * holds together (an OpenAPI 3.1 version, every operation with an id and responses, every path
 * parameter declared, every `$ref` resolving inside the document). What is not: whether a
 * schema matches what a handler returns. That stays a review job.
 */

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The operation keys of an OpenAPI path item. */
export const OPENAPI_METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
];

/** The other keys a path item may carry. Anything else is a typo, such as `pots:`. */
const PATH_ITEM_KEYS = new Set(['$ref', 'summary', 'description', 'servers', 'parameters']);

/** A response key: a status code, a range such as `4XX`, or `default`. */
const RESPONSE_KEY = /^(?:[1-5](?:\d\d|XX)|default)$/;

/**
 * A Next route path, or an operation naming one, in OpenAPI's spelling:
 * `/api/sessions/[id]` → `/api/sessions/{id}`, `GET /api/sessions/[id]` → `GET /api/sessions/{id}`.
 */
export function openApiPath(route: string): string {
  return route.replace(/\[([^\]/]+)\]/g, '{$1}');
}

/** The document's path items, or none when it has no `paths` mapping. */
function pathItems(doc: unknown): [string, JsonObject][] {
  if (!isObject(doc) || !isObject(doc.paths)) return [];
  return Object.entries(doc.paths).flatMap(([route, item]) =>
    isObject(item) ? [[route, item] as [string, JsonObject]] : []
  );
}

interface Operation {
  /** `GET /api/sessions/{id}` */
  where: string;
  operation: unknown;
}

/** The operations of one path item. */
function itemOperations(route: string, item: JsonObject): Operation[] {
  return OPENAPI_METHODS.filter((method) => method in item).map((method) => ({
    where: `${method.toUpperCase()} ${route}`,
    operation: item[method],
  }));
}

/** Every operation in the document. */
function operations(doc: unknown): Operation[] {
  return pathItems(doc).flatMap(([route, item]) => itemOperations(route, item));
}

/** Every operation the document describes, as `METHOD /path`, sorted. */
export function documentedOperations(doc: unknown): string[] {
  return operations(doc)
    .map(({ where }) => where)
    .sort();
}

/**
 * What differs between the operations the document describes and the ones the route files
 * serve (both in OpenAPI's spelling), in both directions: a route or a method the document
 * lacks, and one it names that no route file serves.
 */
export function operationProblems(documented: string[], served: string[]): string[] {
  const inDocument = new Set(documented);
  const onDisk = new Set(served);
  return [
    ...served.filter((op) => !inDocument.has(op)).map((op) => `missing from the document: ${op}`),
    ...documented.filter((op) => !onDisk.has(op)).map((op) => `not served by any route: ${op}`),
  ];
}

/** What a local reference (`#/components/schemas/Session`) points at, or undefined. */
export function resolveRef(doc: unknown, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  let node: unknown = doc;
  for (const segment of ref.slice(2).split('/')) {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObject(node) || !Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

/** One key as a JSON pointer segment: `/api/sessions` → `~1api~1sessions`. */
function pointerSegment(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** Every `$ref` under `node`, with the JSON pointer of the object that holds it. */
function refsIn(node: unknown, at: string): { at: string; ref: unknown }[] {
  if (Array.isArray(node)) return node.flatMap((child, index) => refsIn(child, `${at}/${index}`));
  if (!isObject(node)) return [];
  return Object.entries(node).flatMap(([key, child]) =>
    key === '$ref' ? [{ at, ref: child }] : refsIn(child, `${at}/${pointerSegment(key)}`)
  );
}

/** Every `$ref` that is not a local reference to something the document holds. */
export function refProblems(doc: unknown): string[] {
  return refsIn(doc, '#').flatMap(({ at, ref }) =>
    typeof ref === 'string' && resolveRef(doc, ref) !== undefined
      ? []
      : [`${at}: $ref ${JSON.stringify(ref)} does not resolve inside this document`]
  );
}

/** The names of the required `in: path` parameters in a parameter list, references resolved. */
function pathParameterNames(doc: unknown, parameters: unknown): string[] {
  if (!Array.isArray(parameters)) return [];
  return parameters.flatMap((entry: unknown) => {
    const parameter =
      isObject(entry) && typeof entry.$ref === 'string' ? resolveRef(doc, entry.$ref) : entry;
    return isObject(parameter) &&
      parameter.in === 'path' &&
      parameter.required === true &&
      typeof parameter.name === 'string'
      ? [parameter.name]
      : [];
  });
}

/** The template variables of a path: `/api/sessions/{id}/transaction/{rowId}` → `id`, `rowId`. */
function templateNames(route: string): string[] {
  return route
    .split('/')
    .filter((segment) => segment.startsWith('{') && segment.endsWith('}'))
    .map((segment) => segment.slice(1, -1));
}

/** What is wrong with one operation: its id, its responses and its path parameters. */
function operationShapeProblems(
  doc: unknown,
  route: string,
  item: JsonObject,
  { where, operation }: Operation,
  operationIds: Map<string, string>
): string[] {
  if (!isObject(operation)) return [`${where}: must be a mapping`];
  const problems: string[] = [];

  const id = operation.operationId;
  if (typeof id !== 'string' || id === '') {
    problems.push(`${where}: needs an operationId`);
  } else if (operationIds.has(id)) {
    problems.push(`${where}: operationId "${id}" is already used by ${operationIds.get(id)}`);
  } else {
    operationIds.set(id, where);
  }

  const { responses } = operation;
  if (!isObject(responses) || Object.keys(responses).length === 0) {
    problems.push(`${where}: needs at least one response`);
  } else {
    for (const key of Object.keys(responses).filter((code) => !RESPONSE_KEY.test(code))) {
      problems.push(`${where}: "${key}" is not a response code`);
    }
  }

  const template = templateNames(route);
  const declared = new Set([
    ...pathParameterNames(doc, item.parameters),
    ...pathParameterNames(doc, operation.parameters),
  ]);
  for (const name of template.filter((name) => !declared.has(name))) {
    problems.push(`${where}: path parameter "${name}" is not declared (in: path, required: true)`);
  }
  for (const name of [...declared].filter((name) => !template.includes(name))) {
    problems.push(`${where}: declares path parameter "${name}", which the path does not have`);
  }
  return problems;
}

/**
 * What keeps the document from holding together as OpenAPI 3.1: its version and `info`, the
 * shape of `paths`, and every operation's id (present and unique), responses (at least one, each
 * keyed by a status code) and path parameters (each template variable declared, nothing more).
 */
export function structureProblems(doc: unknown): string[] {
  if (!isObject(doc)) return ['the document is not a mapping'];
  const problems: string[] = [];
  if (typeof doc.openapi !== 'string' || !/^3\.1\.\d+$/.test(doc.openapi)) {
    problems.push('openapi: must be a 3.1.x version');
  }
  if (!isObject(doc.info) || typeof doc.info.title !== 'string') {
    problems.push('info: needs a title');
  }
  if (!isObject(doc.info) || typeof doc.info.version !== 'string') {
    problems.push('info: needs a version');
  }
  if (!isObject(doc.paths)) return [...problems, 'paths: must be a mapping'];

  const operationIds = new Map<string, string>();
  for (const [route, item] of Object.entries(doc.paths)) {
    if (!route.startsWith('/')) problems.push(`${route}: a path must start with "/"`);
    if (!isObject(item)) {
      problems.push(`${route}: must be a mapping`);
      continue;
    }
    for (const key of Object.keys(item)) {
      if (!OPENAPI_METHODS.includes(key) && !PATH_ITEM_KEYS.has(key)) {
        problems.push(`${route}: "${key}" is neither an HTTP method nor a path item field`);
      }
    }
    for (const entry of itemOperations(route, item)) {
      problems.push(...operationShapeProblems(doc, route, item, entry, operationIds));
    }
  }
  return problems;
}

/**
 * The operations that do not answer `status` with a reference to `ref`, as `METHOD /path`. The
 * guard asks this of the 403: every route handler opens with the same-origin check, so every
 * operation can be refused by it.
 */
export function operationsWithoutResponse(doc: unknown, status: string, ref: string): string[] {
  return operations(doc)
    .filter(({ operation }) => {
      const responses = isObject(operation) ? operation.responses : undefined;
      const response = isObject(responses) ? responses[status] : undefined;
      return !isObject(response) || response.$ref !== ref;
    })
    .map(({ where }) => where)
    .sort();
}
