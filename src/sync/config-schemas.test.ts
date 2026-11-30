import { describe, it, expect } from '@jest/globals';
import Ajv, { type AnySchema, type ErrorObject, type ValidateFunction } from 'ajv';
import { readConfigJson as loadJson, readFixtureJson } from './test-support/config-files.js';

/**
 * Schema/seed contract guard.
 *
 * `config/{accounts,provider-rules,category-rules,payee-aliases}.schema.json`
 * exist but nothing validated them against their committed `*.example.json`
 * seeds — a schema typo or a seed that drifted from its schema was invisible.
 * This suite, for each of the four pairs:
 *   1. compiles the schema under draft-07 with `strict: true` (surfaces typos
 *      in the schema itself — ajv refuses to compile a schema it can't fully
 *      reason about in strict mode);
 *   2. asserts the committed `*.example.json` validates against it;
 *   3. asserts one hand-written INVALID document fails, with a hardcoded
 *      literal assertion on the resulting error's `instancePath`/`keyword`
 *      (and `params` where useful) — so the suite cannot pass vacuously by a
 *      validator that always returns true.
 *
 * Pure fs + Ajv, no runtime loader involved (those have their own
 * hand-written validators — see the Configuration, Provider rules and Credentials sections
 * of docs/reference/setup-and-integrations.md). Run via `npm run test:sync -- src/sync/config-schemas.test.ts`.
 *
 * Deliberately NOT covered: cross-file checks (e.g. provider-rules targets
 * against accounts.example.json) — the example accounts carry placeholder
 * names ("Isracard - Mine"), so that check would fail by design. The
 * byte-exact live target pin lives in provider-rules.test.ts instead.
 */

function loadSchema(fileName: string): AnySchema {
  return loadJson(fileName) as AnySchema;
}

function compile(schemaFile: string) {
  const ajv = new Ajv({ strict: true, allErrors: true });
  return ajv.compile(loadSchema(schemaFile));
}

/**
 * Bundles `ok` with `validate.errors` into one comparison, rather than a bare
 * `expect(ok).toBe(true)`, so a red run's Jest diff prints Ajv's own error
 * objects (instancePath/keyword/params) instead of just `false`.
 */
function expectValid(validate: ValidateFunction, doc: unknown): void {
  const ok = validate(doc);
  expect({ ok, errors: validate.errors }).toEqual({ ok: true, errors: null });
}

/** One schema/example pair under test, plus its hand-written negative case. */
interface ConfigPair {
  readonly schemaFile: string;
  readonly exampleFile: string;
  /** The test fixture (`src/sync/test-support/fixtures/`) the engine suites run against, if any. */
  readonly fixtureFile?: string;
  /** Violates exactly the schema rule pinned by expectedError below. */
  readonly invalidDoc: unknown;
  /** Hardcoded literal — never derived from the schema at runtime. */
  readonly expectedError: Partial<ErrorObject>;
}

const PAIRS: readonly ConfigPair[] = [
  {
    schemaFile: 'accounts.schema.json',
    exampleFile: 'accounts.example.json',
    // "owner" is any non-empty name; an empty one is invalid.
    invalidDoc: {
      mappings: [
        {
          ynabAccountId: '12345678-1234-1234-1234-123456789012',
          ynabAccountName: 'Test Account',
          provider: 'hapoalim',
          owner: '',
        },
      ],
    },
    expectedError: {
      instancePath: '/mappings/0/owner',
      keyword: 'minLength',
      params: { limit: 1 },
    },
  },
  {
    schemaFile: 'provider-rules.schema.json',
    exampleFile: 'provider-rules.example.json',
    fixtureFile: 'provider-rules.json',
    // descriptionPattern has minLength: 1 — an empty pattern is invalid.
    invalidDoc: {
      providers: {
        hapoalim: {
          transferRules: [{ descriptionPattern: '', targetAccount: 'Some Account' }],
        },
      },
    },
    expectedError: {
      instancePath: '/providers/hapoalim/transferRules/0/descriptionPattern',
      keyword: 'minLength',
      params: { limit: 1 },
    },
  },
  {
    schemaFile: 'category-rules.schema.json',
    exampleFile: 'category-rules.example.json',
    fixtureFile: 'category-rules.json',
    // categoryConventionRule is additionalProperties: false.
    invalidDoc: {
      rules: [{ pattern: 'foo', categoryName: 'Bar', unknownKey: 'oops' }],
    },
    expectedError: {
      instancePath: '/rules/0',
      keyword: 'additionalProperties',
      params: { additionalProperty: 'unknownKey' },
    },
  },
  {
    schemaFile: 'payee-aliases.schema.json',
    exampleFile: 'payee-aliases.example.json',
    fixtureFile: 'payee-aliases.json',
    // aliases values must be strings.
    invalidDoc: {
      aliases: { פוקס: 123 },
    },
    expectedError: {
      instancePath: '/aliases/פוקס',
      keyword: 'type',
      params: { type: 'string' },
    },
  },
];

describe.each(PAIRS)(
  'config/$schemaFile',
  ({ schemaFile, exampleFile, fixtureFile, invalidDoc, expectedError }) => {
    it('compiles under strict draft-07 (no schema typos)', () => {
      expect(() => compile(schemaFile)).not.toThrow();
    });

    it(`the committed ${exampleFile} validates`, () => {
      const validate = compile(schemaFile);

      expectValid(validate, loadJson(exampleFile));
    });

    if (fixtureFile) {
      it(`the test fixture ${fixtureFile} validates`, () => {
        expectValid(compile(schemaFile), readFixtureJson(fixtureFile));
      });
    }

    it(`an invalid document fails at ${expectedError.instancePath}`, () => {
      const validate = compile(schemaFile);

      const ok = validate(invalidDoc);

      expect(ok).toBe(false);
      expect(validate.errors).toMatchObject([expectedError]);
    });

    it('the example declares its sibling schema in $schema', () => {
      expect((loadJson(exampleFile) as { $schema?: string }).$schema).toBe(`./${schemaFile}`);
    });
  }
);

describe('config/accounts.schema.json — dashboard fields', () => {
  it('accepts owner / kind / budgetName (fields the dashboard loader relies on)', () => {
    const validate = compile('accounts.schema.json');

    expectValid(validate, {
      budgetName: 'My Budget',
      mappings: [
        {
          ynabAccountId: '12345678-1234-1234-1234-123456789012',
          ynabAccountName: 'Test Account',
          provider: 'hapoalim',
          owner: 'Alex',
          kind: 'bank',
        },
      ],
    });
  });
});
