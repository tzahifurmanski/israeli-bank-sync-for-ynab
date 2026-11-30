# 127. Describe the API routes in OpenAPI, held equal to the route files

- **Status:** Active
- **Date:** 2026-11-27
- **Area:** Documentation

**Context.** YNA-193. The repository is about to be published, and it is meant to be easy for AI clients and agents to work with ([#123](0123-annotate-every-mcp-tool-and-let-the-ynab-server-run-read-only.md) did that for the MCP servers). The local app's own HTTP routes were described in two places: the route table in `docs/ARCHITECTURE.md`, which gives a method, a path and a phrase, and the 17 route handlers themselves. A client that wanted to call the running app had to read each handler and the parser behind it to learn a body or a response. Nothing said in one machine-readable place that the server binds 127.0.0.1 only, that every request must be same-origin with a loopback `Host`, that there is no authentication, and that approving and importing rows is meant for the review screen.

**Decision.**
- `docs/openapi.yaml`, in OpenAPI 3.1, describes every route under `web/src/app/api`: its methods, path and query parameters, request body, responses and status codes, read from the handlers, the parsers they use (`parseJsonBody`, `parseJsonObjectBody`, `sanitizeRowUpdate`, `applyRowPatch`) and the types they return. Shared shapes are described once under `components`: the session, the review rows, the job state, the error bodies and the request guard's 403. A large shape (the session file) describes the fields a client needs and is marked `additionalProperties: true`; no field is invented.
- `info.description`, and each operation where it matters, says plainly: the server binds 127.0.0.1 only; every request must be same-origin with a loopback `Host` (`web/src/proxy.ts` and `requireSameOrigin`); there is no authentication, because this is single-user local software; no route returns a credential value; approve and import are meant for the review screen, where a person approves every row, and a client that calls them takes that responsibility. The one server entry is `http://127.0.0.1:3141`, and `security` is empty.
- YAML, not JSON: `yaml` is already a direct dev dependency of the root (the workflow guards parse with it), so the document needs no new dependency. Prettier formats it like the code.
- `src/ci/openapi-guard.test.ts` holds the document to the code:
  - the set of (path, method) pairs equals what the route files export, in both directions, with Next's `[id]` read as `{id}`. A file's methods are read from its syntax tree with the TypeScript compiler, already a dev dependency, so a method named in a comment does not count;
  - the document parses as YAML with duplicate keys refused;
  - it holds together: a 3.1.x version, a title and a version, a unique `operationId` and at least one response keyed by a status code on every operation, every path parameter declared and none extra, and every `$ref` a local reference that resolves;
  - every operation answers 403 with the guard's shared response, the servers are exactly the loopback URL, `security` is empty, and the description keeps the five rules above.
- The route discovery moved out of `src/ci/docs-guards.test.ts` into `src/ci/api-routes.ts`, so the architecture doc's route check and this guard read the routes the same way. The rules are pure functions in `src/ci/openapi-check.ts`, each with cases of its own, and the four failures that matter most (a route missing, an extra route, a method missing, a dangling `$ref`) are also run on a changed copy of the real document.

**Alternatives considered.**
- Generate the document from the code. Rejected: the routes parse their bodies by hand and return plain TypeScript types, so generating would need a schema library or a type-to-schema tool as a new dependency, and it would still not write the prose that matters (the guards, and who approves a row).
- JSON. Not needed: it was the fallback had no YAML parser been a direct dependency.
- A published OpenAPI validator or linter. Rejected: a new dependency. The checks here cover what drifts in practice in this repository: a route or a method added or removed, a schema renamed.
- Comparing each schema with what its handler returns. Not done: it needs type-level tooling. It stays a review job.
- Bodies and responses in the architecture doc's table. Rejected: a Markdown table cannot hold a shape, and a client cannot read it.

**Consequences.**
- Adding, renaming or deleting a route, or a method on one, fails CI until `docs/openapi.yaml` changes in the same diff. `CLAUDE.md` carries the rule.
- A change to a request or response shape is not caught. Whoever changes a route updates its schema, and the reviewer checks it.
- The document describes a local app's API at the commit it ships with. `info.version` is the package version, not a compatibility promise.
- The server's behaviour and the security model did not change, so `SECURITY.md` did not.
