import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  compileCategoryRules,
  matchCategoryRule,
  resolveCategoryRule,
  validateCategoryRules,
  findCategoryByName,
  normalizeCategoryName,
  upsertPayeeCategoryRule,
  type CategoryRules,
  type CompiledCategoryRules,
} from './category-rules.js';
import { loadCategoryRules, updateCategoryRulesStore } from './category-rules-io.js';
import { CONFIG_GUIDANCE } from './config-files.js';
import { readFixtureJson } from './test-support/config-files.js';
import type { SyncSessionCategory } from './types.js';

// --- fixtures ---

const rules = (rs: CategoryRules['rules']): CategoryRules => ({ rules: rs });
/** Compile a rule list straight to the batch form the matcher consumes. */
const compiled = (rs: CategoryRules['rules']): CompiledCategoryRules =>
  compileCategoryRules(rules(rs));

/** Small snapshot for the engine unit tests (names match the sample snapshot's). */
const snapshot: SyncSessionCategory[] = [
  {
    groupName: 'Variable Expenses',
    groupId: 'grp-var',
    categories: [
      {
        id: 'cat-dining',
        name: 'Going out/Dining Out',
        fullName: 'Variable Expenses / Going out/Dining Out',
      },
      { id: 'cat-groc', name: '🍎 Groceries', fullName: 'Variable Expenses / 🍎 Groceries' },
      { id: 'cat-fuel', name: '🚗 Fuel', fullName: 'Variable Expenses / 🚗 Fuel' },
      {
        id: 'cat-var',
        name: 'Variable Expenses',
        fullName: 'Variable Expenses / Variable Expenses',
      },
    ],
  },
  {
    groupName: 'Fixed Expenses',
    groupId: 'grp-fix',
    categories: [
      {
        id: 'cat-edu',
        name: '🎓 Education/Learning',
        fullName: 'Fixed Expenses / 🎓 Education/Learning',
      },
    ],
  },
];

/**
 * A 55-category sample snapshot shaped like a typical budget — category NAMES ONLY (no ids,
 * amounts, or any other session data), including the card-payment category YNAB auto-creates
 * for each card account. Every name is generic or invented, and the
 * count and the shape are what the tests rely on (DECISIONS #107, #121).
 * Ids here are synthetic; the seed tests therefore assert on resolved NAMES,
 * not ids.
 */
const SAMPLE_CATEGORY_NAMES: ReadonlyArray<readonly [string, readonly string[]]> = [
  [
    'Internal Master Category',
    ['Inflow: Ready to Assign', 'Deferred Income SubCategory', 'Uncategorized'],
  ],
  [
    'Fixed Expenses',
    [
      'Loan Payments',
      '🏡 Housing',
      'Office',
      '🏡 Property Tax',
      '🚗 Car Maintenance',
      '⚡ Electric (Monthly)',
      '💧 Water (Bi-Monthly)',
      '📶 Internet',
      '📱 Communications',
      '🎓 Education/Learning',
      '🕊 Giving',
      'Insurance',
      'Subscriptions',
    ],
  ],
  [
    'Variable Expenses',
    [
      'Going out/Dining Out',
      '🍎 Groceries',
      '🚗 Fuel',
      '👸 Beauty / 💈🧔🏻‍♂️ Grooming',
      '🩺 Medical',
      '🧥🧣🎒 Apparel / Footwear / Luggage / Extras',
      'Work Reimbursements',
      'Variable Expenses',
      'Hobbies',
    ],
  ],
  [
    'Outside of Budget',
    [
      'One-Time Payments',
      'Monthly - Bought for someone else',
      'Yearly - Bought for someone else',
      'Large Purchases',
      'Vacation',
    ],
  ],
  ['Outside of Budget - Savings', ['Emergency Fund', 'Investment - Bonds', 'Investment - Stocks']],
  [
    'Outside of Budget - Upcoming Expenses',
    [
      'Yearly - Apartment Insurance',
      'Yearly Subscription - Service A',
      'Yearly Subscription - Service B',
      'Yearly Subscription - Service C',
      'Yearly Subscription - Service D',
      'Yearly Subscription - Service E',
      'Yearly Subscription - Service F',
      'Yearly Subscription - Service G',
      'Yearly Subscription - Service H',
      'Yearly Subscription - Service I',
      'Yearly Subscription - Service J',
      'Yearly Subscription - Service K',
      'Yearly Subscription - Service L',
    ],
  ],
  [
    'Credit Card Payments',
    [
      'Isracard - 7107 (OZ)',
      'Isracard - 7108 (OZ)',
      'Isracard - 7105 (A)',
      'Isracard - 7106 (A)',
      'VISA - 7103 (A)',
      'VISA - 7102 (A)',
      'Cal - 7104 (A)',
      'Isracard - 7109 (A)',
      'Max - 7101 (A)',
    ],
  ],
];

const sampleSnapshot: SyncSessionCategory[] = SAMPLE_CATEGORY_NAMES.map(
  ([groupName, names], g) => ({
    groupName,
    groupId: `grp-sample-${g}`,
    categories: names.map((name, c) => ({
      id: `sample-${g}-${c}`,
      name,
      fullName: `${groupName} / ${name}`,
    })),
  })
);

const restaurantFirst = compiled([
  { pattern: 'רולדין', categoryName: 'Going out/Dining Out' },
  { pattern: 'מאפה', categoryName: '🍎 Groceries', note: 'bakeries' },
]);

// --- matchCategoryRule (pure matching) ---

describe('matchCategoryRule', () => {
  it('first match wins: a רולדין row matching both the restaurant and bakery rules → restaurant', () => {
    // The description matches BOTH patterns; the earlier (restaurant) rule must win.
    const hit = matchCategoryRule('רולדין - מאפה בוטיק', 'רולדין - מאפה בוטיק', restaurantFirst);
    expect(hit?.categoryName).toBe('Going out/Dining Out');
  });

  it('matches the raw description OR the resolved payee name', () => {
    const parking = compiled([{ pattern: 'חניון', categoryName: 'Variable Expenses' }]);
    // description matches, payee does not
    expect(matchCategoryRule('חניון הכרמל', 'הכרמל', parking)?.pattern).toBe('חניון');
    // payee matches, description does not (post-alias rename)
    expect(matchCategoryRule('תשלום 1234', 'חניון הנמל', parking)?.pattern).toBe('חניון');
    // neither matches
    expect(matchCategoryRule('שופרסל', 'שופרסל', parking)).toBeNull();
  });

  it('is case-insensitive (the iu flags)', () => {
    const gym = compiled([{ pattern: 'IRON PEAK', categoryName: '🎓 Education/Learning' }]);
    expect(matchCategoryRule('Iron Peak Ltd', 'Iron Peak Ltd', gym)).not.toBeNull();
    expect(matchCategoryRule('משהו אחר', 'iron peak', gym)).not.toBeNull();
  });

  it('returns null when nothing matches or the rule list is empty', () => {
    expect(matchCategoryRule('מסתורין בע"מ', 'מסתורין', restaurantFirst)).toBeNull();
    expect(matchCategoryRule('רולדין', 'רולדין', compileCategoryRules({ rules: [] }))).toBeNull();
  });
});

// --- resolveCategoryRule (match + snapshot resolution) ---

describe('resolveCategoryRule', () => {
  it('resolves the category name emoji/whitespace-tolerantly against the snapshot', () => {
    // Rule says plain "Groceries"; the snapshot's name is "🍎 Groceries".
    const hit = resolveCategoryRule(
      'מאפה נאמן',
      'מאפה נאמן',
      compiled([{ pattern: 'מאפה', categoryName: 'Groceries' }]),
      snapshot
    );
    expect(hit).toEqual({
      rule: { pattern: 'מאפה', categoryName: 'Groceries' },
      categoryId: 'cat-groc',
      categoryName: '🍎 Groceries', // the SNAPSHOT's display name, not the rule's
    });
  });

  it('an AMBIGUOUS category name (≥2 distinct ids share the normal form) → null, never guesses', () => {
    const ambiguous: SyncSessionCategory[] = [
      ...snapshot,
      {
        groupName: 'Other',
        groupId: 'grp-other',
        categories: [{ id: 'cat-groc-2', name: 'Groceries', fullName: 'Other / Groceries' }],
      },
    ];
    const hit = resolveCategoryRule(
      'מאפה נאמן',
      'מאפה נאמן',
      compiled([{ pattern: 'מאפה', categoryName: 'Groceries' }]),
      ambiguous
    );
    expect(hit).toBeNull();
  });

  it('an unresolvable category name → null (no suggestion)', () => {
    const hit = resolveCategoryRule(
      'מאפה נאמן',
      'מאפה נאמן',
      compiled([{ pattern: 'מאפה', categoryName: 'No Such Category' }]),
      snapshot
    );
    expect(hit).toBeNull();
  });

  it('the FIRST match is terminal: an unresolvable first rule does NOT fall to a later rule', () => {
    // רולדין matches both rules; the restaurant rule's name is broken. Falling
    // through to the bakery rule would land רולדין on Groceries — the exact
    // wrong-guess the ordering exists to prevent. No suggestion instead.
    const broken = compiled([
      { pattern: 'רולדין', categoryName: 'No Such Category' },
      { pattern: 'רולדין', categoryName: '🍎 Groceries' },
    ]);
    expect(resolveCategoryRule('רולדין תל אביב', 'רולדין', broken, snapshot)).toBeNull();
  });
});

// --- validation / compilation (fail-loud, naming the rule) ---

describe('validateCategoryRules / compileCategoryRules', () => {
  it('accepts a well-formed store', () => {
    expect(() =>
      validateCategoryRules(rules([{ pattern: 'רולדין', categoryName: 'Going out/Dining Out' }]))
    ).not.toThrow();
    expect(() => validateCategoryRules({ rules: [] })).not.toThrow();
  });

  it('an EMPTY pattern fails loudly, naming the rule — it would match every row', () => {
    expect(() => validateCategoryRules(rules([{ pattern: '', categoryName: 'X' }]))).toThrow(
      /empty pattern.*rules\[0\]/
    );
  });

  it('a WHITESPACE-ONLY pattern fails loudly, naming the rule', () => {
    expect(() => validateCategoryRules(rules([{ pattern: '   ', categoryName: 'X' }]))).toThrow(
      /empty pattern.*rules\[0\]/
    );
  });

  it('an invalid regex fails loudly, naming the rule', () => {
    expect(() =>
      validateCategoryRules(rules([{ pattern: '(unclosed', categoryName: 'X' }]))
    ).toThrow('category-rules: invalid regex (Unterminated group) in rules[0]');
  });

  it('never quotes the pattern in its error: a pattern can hold a value (DECISIONS #122)', () => {
    const error = (() => {
      try {
        validateCategoryRules(rules([{ pattern: '(7101', categoryName: 'X' }]));
      } catch (e) {
        return e as Error;
      }
      throw new Error('validateCategoryRules accepted an invalid pattern');
    })();
    expect(error.message).not.toContain('7101');
  });

  it('an empty categoryName fails loudly, naming the rule by position only', () => {
    expect(() =>
      validateCategoryRules(rules([{ pattern: 'secret-7101', categoryName: '  ' }]))
    ).toThrow(/^category-rules: rules\[0\] has an empty categoryName$/);
  });

  it("an unknown key fails loudly (no silent disable) — e.g. provider-rules' field name", () => {
    // Someone porting a provider rule writes "descriptionPattern" instead of "pattern".
    const store = {
      rules: [{ descriptionPattern: 'רולדין', categoryName: 'X' }],
    } as unknown as CategoryRules;
    expect(() => validateCategoryRules(store)).toThrow(
      /rules\[0\] has unknown key "descriptionPattern" — known keys: pattern, payee, sign, categoryName, note, source/
    );
  });

  it('a non-object rule is rejected with a NAMED error, not a raw TypeError', () => {
    const store = { rules: [null] } as unknown as CategoryRules;
    expect(() => validateCategoryRules(store)).toThrow(/rules\[0\] must be an object, got null/);
  });

  it('a missing pattern/payee is rejected with a NAMED error', () => {
    const store = { rules: [{ categoryName: 'X' }] } as unknown as CategoryRules;
    expect(() => validateCategoryRules(store)).toThrow(
      /rules\[0\] must have either "pattern" or "payee"/
    );
    const badPattern = { rules: [{ pattern: 123, categoryName: 'X' }] } as unknown as CategoryRules;
    expect(() => validateCategoryRules(badPattern)).toThrow(
      /rules\[0\] is missing a string "pattern"/
    );
  });
});

// --- store I/O (same idioms as provider-rules: missing files fine, broken files loud) ---

describe('category-rules store I/O', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ynab-category-rules-test-'));
  });
  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const writeRaw = (file: string, content: string): Promise<void> =>
    writeFile(path.join(tmpDir, file), content, 'utf-8');

  const store = (rs: CategoryRules['rules']): string => JSON.stringify({ rules: rs });

  it('loadCategoryRules returns { rules: [] } when neither file exists', async () => {
    expect(await loadCategoryRules(tmpDir)).toEqual({ rules: [] });
  });

  it('never reads the example template: with no live file there are no conventions', async () => {
    await writeRaw('category-rules.example.json', store([{ pattern: 'x', categoryName: 'C' }]));
    expect(await loadCategoryRules(tmpDir)).toEqual({ rules: [] });
  });

  it("reads the live file's rules in its order, dropping $schema", async () => {
    await writeRaw('category-rules.example.json', store([{ pattern: 'x', categoryName: 'C' }]));
    await writeRaw(
      'category-rules.json',
      JSON.stringify({
        $schema: './category-rules.schema.json',
        rules: [
          { pattern: 'y', categoryName: 'D' },
          { pattern: 'z', categoryName: 'E' },
        ],
      })
    );
    expect(await loadCategoryRules(tmpDir)).toEqual({
      rules: [
        { pattern: 'y', categoryName: 'D' },
        { pattern: 'z', categoryName: 'E' },
      ],
    });
  });

  it('an unreadable or broken example file is never touched', async () => {
    await mkdir(path.join(tmpDir, 'category-rules.example.json'));
    expect(await loadCategoryRules(tmpDir)).toEqual({ rules: [] });
  });

  it('a live file that EXISTS but cannot be read throws, naming the file — never silently empty', async () => {
    // A directory where the file should be: readFile fails with EISDIR, not ENOENT.
    await mkdir(path.join(tmpDir, 'category-rules.json'));
    await expect(loadCategoryRules(tmpDir)).rejects.toThrow(
      'config/category-rules.json could not be read (EISDIR).'
    );
  });

  it('a PRESENT but unparseable file throws (unlike a missing one)', async () => {
    await writeRaw('category-rules.json', 'not json {');
    await expect(loadCategoryRules(tmpDir)).rejects.toThrow(
      'config/category-rules.json is not valid JSON at line 1, column 2: unexpected character.'
    );
  });

  it('a parseable file with the wrong shape throws', async () => {
    await writeRaw('category-rules.json', JSON.stringify({ providers: {} }));
    await expect(loadCategoryRules(tmpDir)).rejects.toThrow(
      "does not match config/category-rules.schema.json at (top level): must have required property 'rules'."
    );
  });

  it('an invalid rule in the live file fails LOUDLY at load, naming the rule', async () => {
    await writeRaw('category-rules.json', store([{ pattern: '(unclosed', categoryName: 'X' }]));
    await expect(loadCategoryRules(tmpDir)).rejects.toThrow(
      `config/category-rules.json has an invalid regex (Unterminated group) in rules[0]. ${CONFIG_GUIDANCE['category-rules'].fix}`
    );
  });

  it('an unknown rule key in the live file fails loudly at load', async () => {
    await writeRaw(
      'category-rules.json',
      JSON.stringify({ rules: [{ descriptionPattern: 'x', categoryName: 'C' }] })
    );
    // The schema only warns about an unknown key; the engine refuses it, as it always has, and
    // `pattern` is required anyway.
    await expect(loadCategoryRules(tmpDir)).rejects.toThrow(
      "does not match config/category-rules.schema.json at /rules/0: must have required property 'pattern'"
    );
  });

  it('an empty pattern in the live file fails loudly', async () => {
    await writeRaw('category-rules.json', store([{ pattern: '', categoryName: 'C' }]));
    await expect(loadCategoryRules(tmpDir)).rejects.toThrow(
      'at /rules/0/pattern: must NOT have fewer than 1 characters.'
    );
  });

  it('a whitespace-only pattern passes the schema and fails in the engine, by position', async () => {
    await writeRaw('category-rules.json', store([{ pattern: '  ', categoryName: 'C' }]));
    await expect(loadCategoryRules(tmpDir)).rejects.toThrow(
      'config/category-rules.json has an empty pattern (it would match every row) in rules[0].'
    );
  });

  it('an unknown key beside a complete rule: the engine still refuses it', async () => {
    await writeRaw(
      'category-rules.json',
      JSON.stringify({ rules: [{ pattern: 'x', categoryName: 'C', comment: 'mine' }] })
    );
    await expect(loadCategoryRules(tmpDir)).rejects.toThrow(
      'config/category-rules.json has a rule the app cannot use: rules[0] has unknown key "comment"'
    );
  });
});

// --- the fixture rules, proven against a 55-category budget snapshot ---

describe('the category-rules fixture (test-support/fixtures/category-rules.json)', () => {
  let seed: CategoryRules;
  let seedC: CompiledCategoryRules;
  beforeAll(() => {
    seed = readFixtureJson('category-rules.json') as CategoryRules;
    seedC = compileCategoryRules(seed);
  });

  /** Resolve one typical string through the seed against the sample snapshot. */
  const resolveName = (text: string): string | undefined =>
    resolveCategoryRule(text, text, seedC, sampleSnapshot)?.categoryName;

  it('compiles cleanly (every pattern is a valid regex, every categoryName non-empty)', () => {
    expect(() => validateCategoryRules(seed)).not.toThrow();
  });

  it('every seed categoryName resolves UNAMBIGUOUSLY against the 55-category sample snapshot', () => {
    expect(sampleSnapshot.reduce((n, g) => n + g.categories.length, 0)).toBe(55);
    for (const rule of seed.rules) {
      expect(findCategoryByName(rule.categoryName, sampleSnapshot)).not.toBeNull();
    }
  });

  it('רולדין and בלונזרי land on Dining Out, NOT Groceries (restaurants before bakeries)', () => {
    expect(resolveName('רולדין ירושלים')).toBe('Going out/Dining Out');
    expect(resolveName('בלונזרי תל אביב')).toBe('Going out/Dining Out');
  });

  it('a café whose description ALSO says מאפה (לימונית בית קפה ומאפה) lands on Dining Out', () => {
    // A typical string — the בית קפה rule must sit BEFORE the bakery rule.
    expect(resolveName('לימונית בית קפה ומאפה')).toBe('Going out/Dining Out');
  });

  it('bakeries land on Groceries, including the מאפיית inflection (typical strings)', () => {
    expect(resolveName('מאפה נאמן')).toBe('🍎 Groceries');
    expect(resolveName('מאפיית השקד')).toBe('🍎 Groceries');
    expect(resolveName('מאפיית הגפן')).toBe('🍎 Groceries');
    expect(resolveName('מאפיית שיבולים')).toBe('🍎 Groceries');
  });

  it('parking inflections (חניוני, חניונים, חנייה) land on Variable Expenses (typical strings)', () => {
    expect(resolveName('חניון הנמל')).toBe('Variable Expenses');
    expect(resolveName('חניוני הדרך')).toBe('Variable Expenses');
    expect(resolveName('נאייקס ישראל חניונים')).toBe('Variable Expenses');
    expect(resolveName('חנייה - תל אביב')).toBe('Variable Expenses');
  });

  it('a drugstore תרופות (medicine) row lands on Medical, a plain drugstore row on Groceries', () => {
    expect(resolveName('בי דראגסטורס ? תרופות')).toBe('🩺 Medical');
    expect(resolveName('בי דראגסטורס')).toBe('🍎 Groceries');
  });

  it('IRON PEAK matches case-insensitively → Education/Self Improvement', () => {
    expect(resolveName('Iron Peak')).toBe('🎓 Education/Learning');
  });

  it('the short gas-station names (פז, דלק) are letter-bounded — no match inside other words', () => {
    expect(resolveName('פז חדרה')).toBe('🚗 Fuel');
    expect(resolveName('תחנת דלק')).toBe('🚗 Fuel');
    // "מפזרת" contains פז between letters; "דלקת" continues דלק with a letter — no match.
    expect(matchCategoryRule('מפזרת חומרים', 'מפזרת חומרים', seedC)).toBeNull();
    expect(matchCategoryRule('טיפול בדלקת', 'טיפול בדלקת', seedC)).toBeNull();
  });

  it("toys / children's clothing / vouchers land on the Variable Expenses category", () => {
    for (const desc of ['אקשן טויס', 'שילב תל אביב', 'ביי-מי שוברי מתנה']) {
      expect(resolveName(desc)).toBe('Variable Expenses');
    }
  });
});

// --- the shared resolver (moved here from session-writer; behavior unchanged) ---

describe('normalizeCategoryName / findCategoryByName', () => {
  it('normalizes emoji, punctuation, and whitespace away', () => {
    expect(normalizeCategoryName('🍎 Groceries')).toBe('groceries');
    expect(normalizeCategoryName('  Going out/Dining Out ')).toBe('going out dining out');
  });

  it('matches on plain name or "Group / Name" fullName; unknown → null', () => {
    expect(findCategoryByName('groceries', snapshot)?.id).toBe('cat-groc');
    expect(findCategoryByName('Variable Expenses / 🚗 Fuel', snapshot)?.id).toBe('cat-fuel');
    expect(findCategoryByName('nope', snapshot)).toBeNull();
    expect(findCategoryByName('', snapshot)).toBeNull();
  });
});

describe('exact-payee category rules (sign-aware, source: review)', () => {
  it('matches the payee exactly after payee-name normalization, not as a substring', () => {
    const c = compiled([
      {
        payee: 'Cafe Aroma Ltd.',
        sign: 'outflow',
        categoryName: 'Dining Out',
        source: 'review',
      },
    ]);

    expect(matchCategoryRule('CAFE  AROMA', 'Cafe Aroma', c, -45)?.categoryName).toBe('Dining Out');
    expect(matchCategoryRule('Cafe Aroma Tel Aviv', 'Cafe Aroma Tel Aviv', c, -45)).toBeNull();
    expect(matchCategoryRule('Cafe', 'Cafe', c, -45)).toBeNull();
  });

  it('matches only the same sign (outflow vs inflow)', () => {
    const c = compiled([
      { payee: 'Bit', sign: 'outflow', categoryName: 'Dining Out', source: 'review' },
      { payee: 'Bit', sign: 'inflow', categoryName: 'Inflow: Ready to Assign', source: 'review' },
    ]);

    expect(matchCategoryRule('Bit', 'Bit', c, -50)?.categoryName).toBe('Dining Out');
    expect(matchCategoryRule('Bit', 'Bit', c, 50)?.categoryName).toBe('Inflow: Ready to Assign');
    expect(matchCategoryRule('Bit', 'Bit', c, 0)).toBeNull();
  });

  it('rejects rules with both pattern and payee, neither, invalid sign, or invalid source', () => {
    expect(() =>
      validateCategoryRules(
        rules([
          {
            pattern: 'a',
            payee: 'a',
            categoryName: 'Groceries',
          } as unknown as CategoryRules['rules'][number],
        ])
      )
    ).toThrow(/rules\[0\]/);
    expect(() =>
      validateCategoryRules(
        rules([{ categoryName: 'Groceries' } as unknown as CategoryRules['rules'][number]])
      )
    ).toThrow(/rules\[0\]/);
    expect(() =>
      validateCategoryRules(
        rules([
          {
            payee: 'A',
            sign: 'both',
            categoryName: 'Groceries',
          } as unknown as CategoryRules['rules'][number],
        ])
      )
    ).toThrow(/rules\[0\]/);
    expect(() =>
      validateCategoryRules(
        rules([
          {
            payee: 'A',
            source: 'magic',
            categoryName: 'Groceries',
          } as unknown as CategoryRules['rules'][number],
        ])
      )
    ).toThrow(/rules\[0\]/);
  });

  it('upsertPayeeCategoryRule prepends new rules and keeps hand-edited rules and their order', () => {
    const existing: CategoryRules = {
      $schema: './category-rules.schema.json',
      rules: [
        { pattern: 'בית קפה', categoryName: 'Dining Out', note: 'cafes' },
        { pattern: 'מאפה', categoryName: 'Groceries' },
      ],
    };

    const next = upsertPayeeCategoryRule(existing, {
      payee: 'מאפיית השקד',
      sign: 'outflow',
      categoryName: 'Dining Out',
    });

    expect(next).toEqual({
      $schema: './category-rules.schema.json',
      rules: [
        {
          payee: 'מאפיית השקד',
          sign: 'outflow',
          categoryName: 'Dining Out',
          source: 'review',
        },
        { pattern: 'בית קפה', categoryName: 'Dining Out', note: 'cafes' },
        { pattern: 'מאפה', categoryName: 'Groceries' },
      ],
    });
  });

  it('upsertPayeeCategoryRule updates an existing review rule in place and no-ops when identical', () => {
    const existing: CategoryRules = {
      rules: [
        { pattern: 'first', categoryName: 'Fuel' },
        { payee: 'Cafe Aroma', sign: 'outflow', categoryName: 'Groceries', source: 'review' },
        { pattern: 'last', categoryName: 'Medical' },
      ],
    };

    const same = upsertPayeeCategoryRule(existing, {
      payee: 'Cafe Aroma',
      sign: 'outflow',
      categoryName: 'Groceries',
    });
    expect(same).toBe(existing);

    const updated = upsertPayeeCategoryRule(existing, {
      payee: 'cafe  aroma ltd.',
      sign: 'outflow',
      categoryName: 'Dining Out',
    });
    expect(updated.rules).toEqual([
      { pattern: 'first', categoryName: 'Fuel' },
      { payee: 'cafe  aroma ltd.', sign: 'outflow', categoryName: 'Dining Out', source: 'review' },
      { pattern: 'last', categoryName: 'Medical' },
    ]);
  });

  it('upsertPayeeCategoryRule moves an updated review rule ahead of an earlier rule that shadows it', () => {
    const existing: CategoryRules = {
      rules: [
        { pattern: 'unrelated', categoryName: 'Fuel' },
        { pattern: 'aroma', categoryName: 'Groceries' },
        { pattern: 'other', categoryName: 'Medical' },
        { payee: 'Cafe Aroma', sign: 'outflow', categoryName: 'Groceries', source: 'review' },
        { pattern: 'last', categoryName: 'Transport' },
      ],
    };

    const updated = upsertPayeeCategoryRule(existing, {
      payee: 'Cafe Aroma',
      sign: 'outflow',
      categoryName: 'Dining Out',
    });

    expect(updated.rules).toEqual([
      { pattern: 'unrelated', categoryName: 'Fuel' },
      { payee: 'Cafe Aroma', sign: 'outflow', categoryName: 'Dining Out', source: 'review' },
      { pattern: 'aroma', categoryName: 'Groceries' },
      { pattern: 'other', categoryName: 'Medical' },
      { pattern: 'last', categoryName: 'Transport' },
    ]);
  });

  it('upsertPayeeCategoryRule refuses an income-only category for an expense (outflow)', () => {
    expect(() =>
      upsertPayeeCategoryRule(
        { rules: [] },
        { payee: 'Supermarket', sign: 'outflow', categoryName: 'Inflow: Ready to Assign' }
      )
    ).toThrow(/income-only/i);

    expect(() =>
      upsertPayeeCategoryRule(
        { rules: [] },
        { payee: 'Employer', sign: 'inflow', categoryName: 'Inflow: Ready to Assign' }
      )
    ).not.toThrow();
  });
});

describe('updateCategoryRulesStore', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ynab-category-rules-write-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('creates category-rules.json when missing and validates against schema', async () => {
    const written = await updateCategoryRulesStore(
      (s) =>
        upsertPayeeCategoryRule(s, {
          payee: 'Cafe Aroma',
          sign: 'outflow',
          categoryName: 'Dining Out',
        }),
      tmpDir
    );
    expect(written.rules).toEqual([
      { payee: 'Cafe Aroma', sign: 'outflow', categoryName: 'Dining Out', source: 'review' },
    ]);
    const loaded = await loadCategoryRules(tmpDir);
    expect(loaded.rules).toEqual(written.rules);
  });

  it('keeps hand-edited rules and their order and creates a daily snapshot', async () => {
    const { readFile } = await import('node:fs/promises');
    const original = JSON.stringify(
      {
        $schema: './category-rules.schema.json',
        rules: [
          { pattern: 'בית קפה', categoryName: 'Dining Out', note: 'first' },
          { pattern: 'מאפה', categoryName: 'Groceries' },
        ],
      },
      null,
      2
    );
    await writeFile(path.join(tmpDir, 'category-rules.json'), original, 'utf-8');

    const now = Date.UTC(2026, 4, 10, 12, 0, 0);
    await updateCategoryRulesStore(
      (s) =>
        upsertPayeeCategoryRule(s, {
          payee: 'Super-Pharm',
          sign: 'outflow',
          categoryName: 'Medical',
        }),
      tmpDir,
      now
    );

    const updated = JSON.parse(
      await readFile(path.join(tmpDir, 'category-rules.json'), 'utf-8')
    ) as CategoryRules;
    expect(updated).toEqual({
      $schema: './category-rules.schema.json',
      rules: [
        { payee: 'Super-Pharm', sign: 'outflow', categoryName: 'Medical', source: 'review' },
        { pattern: 'בית קפה', categoryName: 'Dining Out', note: 'first' },
        { pattern: 'מאפה', categoryName: 'Groceries' },
      ],
    });

    const snapshot = await readFile(
      path.join(tmpDir, 'backups', 'category-rules.2026-05-10.json'),
      'utf-8'
    );
    expect(snapshot).toBe(original);
  });

  it('never overwrites a broken rules file and throws ConfigFileError naming it', async () => {
    const { readFile } = await import('node:fs/promises');
    const broken = '{ "rules": [ { "pattern": "[unclosed", "categoryName": "Fuel" } ] }';
    await writeFile(path.join(tmpDir, 'category-rules.json'), broken, 'utf-8');

    await expect(
      updateCategoryRulesStore(
        (s) =>
          upsertPayeeCategoryRule(s, {
            payee: 'Cafe Aroma',
            sign: 'outflow',
            categoryName: 'Dining Out',
          }),
        tmpDir
      )
    ).rejects.toThrow(/config\/category-rules\.json/);

    expect(await readFile(path.join(tmpDir, 'category-rules.json'), 'utf-8')).toBe(broken);
  });

  it('never overwrites a non-JSON rules file and reports line and column grammatically', async () => {
    const { readFile } = await import('node:fs/promises');
    const broken = '{\n  not json';
    await writeFile(path.join(tmpDir, 'category-rules.json'), broken, 'utf-8');

    await expect(
      updateCategoryRulesStore(
        (s) =>
          upsertPayeeCategoryRule(s, {
            payee: 'Cafe Aroma',
            sign: 'outflow',
            categoryName: 'Dining Out',
          }),
        tmpDir
      )
    ).rejects.toThrow(/config\/category-rules\.json is not valid JSON at line 2, column 3/);

    expect(await readFile(path.join(tmpDir, 'category-rules.json'), 'utf-8')).toBe(broken);
  });

  it('does not report a write failure on a valid file as ConfigFileError', async () => {
    const { chmod } = await import('node:fs/promises');
    const { isConfigFileError } = await import('./config-files.js');
    await writeFile(
      path.join(tmpDir, 'category-rules.json'),
      JSON.stringify({ rules: [] }),
      'utf-8'
    );
    await chmod(tmpDir, 0o555);
    try {
      let caught: unknown;
      try {
        await updateCategoryRulesStore(
          (s) =>
            upsertPayeeCategoryRule(s, {
              payee: 'Cafe Aroma',
              sign: 'outflow',
              categoryName: 'Dining Out',
            }),
          tmpDir
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      expect(isConfigFileError(caught)).toBe(false);
    } finally {
      await chmod(tmpDir, 0o755);
    }
  });

  it('preserves unknown top-level keys (such as _comment) in a hand-edited rules file', async () => {
    const { readFile } = await import('node:fs/promises');
    const handEdited = {
      _comment: 'kept for later',
      rules: [{ pattern: 'דלק', categoryName: 'Fuel' }],
    };
    await writeFile(
      path.join(tmpDir, 'category-rules.json'),
      JSON.stringify(handEdited, null, 2),
      'utf-8'
    );

    await updateCategoryRulesStore(
      (s) =>
        upsertPayeeCategoryRule(s, {
          payee: 'Cafe Aroma',
          sign: 'outflow',
          categoryName: 'Dining Out',
        }),
      tmpDir
    );

    const written = JSON.parse(
      await readFile(path.join(tmpDir, 'category-rules.json'), 'utf-8')
    ) as Record<string, unknown>;
    expect(written._comment).toBe('kept for later');
    expect(written.rules).toEqual([
      { payee: 'Cafe Aroma', sign: 'outflow', categoryName: 'Dining Out', source: 'review' },
      { pattern: 'דלק', categoryName: 'Fuel' },
    ]);
  });

  it('never moves a broken rules file to backups/ (neither invalid JSON nor invalid regex)', async () => {
    const { readdir } = await import('node:fs/promises');
    for (const broken of [
      '{ not json',
      '{ "rules": [ { "pattern": "[unclosed", "categoryName": "Fuel" } ] }',
    ]) {
      await writeFile(path.join(tmpDir, 'category-rules.json'), broken, 'utf-8');
      await expect(
        updateCategoryRulesStore(
          (s) =>
            upsertPayeeCategoryRule(s, {
              payee: 'Cafe Aroma',
              sign: 'outflow',
              categoryName: 'Dining Out',
            }),
          tmpDir
        )
      ).rejects.toThrow(/config\/category-rules\.json/);
      expect(await readdir(tmpDir)).toEqual(['category-rules.json']);
    }
  });
});
