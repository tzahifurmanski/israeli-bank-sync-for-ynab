import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Self-hosted fonts guard (DECISIONS #88, #91).
 *
 * `next/font/google` downloaded the web app's fonts on every clean `next build`, and a failed
 * fetch failed the build (CI went red three times in two days). The fonts are now committed
 * `.woff2` files under `web/src/app/fonts/`, declared in `web/src/app/fonts.css`. This suite
 * keeps it that way:
 *
 *   1. Nothing under `web/src` imports `next/font/google` (or the old `@next/font/google`) or
 *      names a Google Fonts host, so neither the build nor the browser asks Google for a font.
 *   2. `fonts.css` defines the three variables `globals.css` consumes, each naming its family and
 *      a metric-matched Arial fallback face, and `layout.tsx` imports it.
 *   3. Every face points at a committed WOFF2 file (by its magic bytes), every committed file is
 *      used, and each family's folder carries its OFL licence.
 *   4. Each family's faces cover the characters it is there to draw: Latin for all three, and
 *      Hebrew and the shekel sign for Heebo.
 *   5. Each script reaches the family chosen for it (DECISIONS #91). A model of the browser's
 *      per-character font matching walks every stack the app sets: Hebrew is Heebo under all of
 *      them, and Latin is the stack's own lead family. Each Arial fallback face claims exactly
 *      its family's characters; with no unicode-range, Jakarta's took every Hebrew payee.
 *
 * Pure fs, repo root = `process.cwd()`. Run via
 * `npm run test:sync -- src/ci/self-hosted-fonts.test.ts`.
 */

const ROOT = process.cwd();
const WEB_SRC = path.join(ROOT, 'web', 'src');
const APP_DIR = path.join(WEB_SRC, 'app');
const FONTS_DIR = path.join(APP_DIR, 'fonts');
const FONTS_CSS = path.join(APP_DIR, 'fonts.css');

/**
 * Each variable `globals.css` consumes, the family it must name, and what that family must cover.
 * A family's files live in `fonts/<family in lower case, spaces as hyphens>/`.
 */
const FAMILIES = [
  {
    variable: '--font-jakarta',
    family: 'Plus Jakarta Sans',
    weights: [400, 800],
    mustCover: { 'Latin A': 0x41, 'Latin z': 0x7a, 'euro sign': 0x20ac },
  },
  {
    variable: '--font-heebo',
    family: 'Heebo',
    weights: [400, 800],
    mustCover: {
      'Latin A': 0x41,
      'Hebrew alef': 0x5d0,
      'Hebrew tav': 0x5ea,
      'shekel sign': 0x20aa,
    },
  },
  {
    variable: '--font-jetbrains',
    family: 'JetBrains Mono',
    weights: [400, 600],
    mustCover: { 'digit 0': 0x30, 'digit 9': 0x39, 'minus sign': 0x2212 },
  },
] as const;

/** An import, re-export, `require` or dynamic import of the Google loader, old package name included. */
const GOOGLE_FONT_IMPORT = /['"`](?:@next|next)\/font\/google['"`]/;

/** Every file under `dir` whose name matches, as absolute paths. */
function filesUnder(dir: string, matching: RegExp): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(full, matching);
    return matching.test(entry.name) ? [full] : [];
  });
}

const read = (file: string): string => fs.readFileSync(file, 'utf8');

/** The folder under `fonts/` that holds a family's files: `Plus Jakarta Sans` → `plus-jakarta-sans`. */
const folderOf = (family: string): string => family.toLowerCase().replace(/ /g, '-');

interface FontFace {
  family: string;
  urls: string[];
  locals: string[];
  weight: string | undefined;
  display: string | undefined;
  unicodeRange: string | undefined;
}

/** A CSS value with its outer quotes removed. */
const unquote = (value: string): string => value.trim().replace(/^(['"])(.*)\1$/, '$2');

/** The first capture group of every match of `pattern` in `text`. */
const captures = (text: string, pattern: RegExp): string[] =>
  [...text.matchAll(pattern)].map((match) => match[1] ?? '');

/** A stylesheet without its comments. */
const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** The value of one declaration in a rule's body, if present. */
const descriptor = (rule: string, name: string): string | undefined =>
  rule.match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`))?.[1]?.trim();

/** The `@font-face` rules of a stylesheet, one object per rule. Comments are dropped first. */
function fontFaces(css: string): FontFace[] {
  return captures(stripComments(css), /@font-face\s*\{([^}]*)\}/g).map((rule) => {
    const src = descriptor(rule, 'src') ?? '';
    return {
      family: unquote(descriptor(rule, 'font-family') ?? ''),
      urls: captures(src, /url\(\s*([^)]+?)\s*\)/g).map(unquote),
      locals: captures(src, /local\(\s*([^)]+?)\s*\)/g).map(unquote),
      weight: descriptor(rule, 'font-weight'),
      display: descriptor(rule, 'font-display'),
      unicodeRange: descriptor(rule, 'unicode-range'),
    };
  });
}

/** fonts.css's faces, read fresh on each call. */
const fontsCssFaces = (): FontFace[] => fontFaces(read(FONTS_CSS));

/** `U+0590-05FF, U+20AA, U+00??` → inclusive code-point intervals. */
function parseUnicodeRange(value: string): Array<[number, number]> {
  return value.split(',').map((token) => {
    const spec = token.trim().replace(/^u\+/i, '');
    const [lo = '', hi = lo] = spec.includes('?')
      ? [spec.replace(/\?/g, '0'), spec.replace(/\?/g, 'f')]
      : spec.split('-');
    return [parseInt(lo, 16), parseInt(hi, 16)];
  });
}

/** The value a `:root` block in the stylesheet gives a custom property, if any. */
function rootVariable(css: string, name: string): string | undefined {
  const roots = captures(css, /:root\s*\{([^}]*)\}/g).join(';');
  return roots.match(new RegExp(`(?:^|[;\\s])${name}\\s*:\\s*([^;]+)`))?.[1]?.trim();
}

/** Does any interval contain the code point? */
const inIntervals = (intervals: Array<[number, number]>, point: number): boolean =>
  intervals.some(([lo, hi]) => point >= lo && point <= hi);

/** A `unicode-range` value with its whitespace normalised: `U+0590-05FF, U+20AA, …`. */
const rangeText = (value: string | undefined): string =>
  (value ?? '')
    .split(',')
    .map((token) => token.trim())
    .join(', ');

/**
 * The family list a `font-family` value names, with each `var(--x)` expanded through `lookup`
 * (one level: fonts.css's variables name families only).
 * `var(--font-jakarta), system-ui` → `['Plus Jakarta Sans', 'Plus Jakarta Sans Fallback', 'system-ui']`.
 */
function fontStack(value: string, lookup: (name: string) => string | undefined): string[] {
  const expanded = value.replace(/var\(\s*(--[\w-]+)\s*\)/g, (_, name: string) => {
    const resolved = lookup(name);
    if (resolved === undefined) throw new Error(`${name} is not defined`);
    return resolved;
  });
  return expanded.split(',').map(unquote);
}

/**
 * The family that draws `point` under `stack`, modelling the browser's per-character font
 * matching: it walks the stack and takes the first family with a face that claims the code
 * point. A face with no `unicode-range` claims every code point; for the local Arial fallback
 * faces that is true of every character tested here, on the macOS and Windows machines the
 * app runs on (a machine without Arial skips those faces). A family with no `@font-face` is a
 * system font (`system-ui`, `sans-serif`); the model stops there.
 */
function familyDrawing(point: number, stack: string[], faces: FontFace[]): string | undefined {
  return stack.find((family) => {
    const own = faces.filter((face) => face.family === family);
    if (own.length === 0) return true;
    return own.some(
      (face) => !face.unicodeRange || inIntervals(parseUnicodeRange(face.unicodeRange), point)
    );
  });
}

describe('the web app never fetches a font from Google', () => {
  // Read once; both sweeps below test the same text.
  const sources = filesUnder(WEB_SRC, /\.(?:[cm]?[jt]sx?|css|scss)$/).map((file) => ({
    file: path.relative(ROOT, file),
    text: read(file),
  }));
  const offending = (pattern: RegExp): string[] =>
    sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file);

  it('found the source files (sanity-check the walk itself)', () => {
    expect(sources.length).toBeGreaterThan(100);
    expect(sources.map(({ file }) => file)).toContain('web/src/app/layout.tsx');
  });

  it('no file under web/src imports next/font/google', () => {
    expect(offending(GOOGLE_FONT_IMPORT)).toEqual([]);
  });

  it('no file under web/src names a Google Fonts host', () => {
    expect(offending(/fonts\.(?:googleapis|gstatic)\.com/i)).toEqual([]);
  });

  it('the import rule matches the forms the loader can be reached by (so the sweep can fail)', () => {
    for (const sample of [
      "import { Heebo } from 'next/font/google';",
      'import { Inter } from "@next/font/google";',
      "export { Heebo } from 'next/font/google';",
      "const { Heebo } = require('next/font/google');",
      'const font = await import(`next/font/google`);',
    ]) {
      expect(GOOGLE_FONT_IMPORT.test(sample)).toBe(true);
    }
    expect(GOOGLE_FONT_IMPORT.test("import localFont from 'next/font/local';")).toBe(false);
  });
});

describe('fonts.css declares the three families from committed files', () => {
  const css = (): string => read(FONTS_CSS);
  const faces = fontsCssFaces;

  it('layout.tsx imports fonts.css before globals.css', () => {
    const layout = read(path.join(APP_DIR, 'layout.tsx'));
    const fontsAt = layout.search(/import\s+['"]\.\/fonts\.css['"]/);
    const globalsAt = layout.search(/import\s+['"]\.\/globals\.css['"]/);
    expect(fontsAt).toBeGreaterThanOrEqual(0);
    expect(globalsAt).toBeGreaterThan(fontsAt);
  });

  it('globals.css consumes every variable fonts.css defines', () => {
    const globals = read(path.join(APP_DIR, 'globals.css'));
    for (const { variable } of FAMILIES) expect(globals).toContain(`var(${variable})`);
  });

  it.each(FAMILIES)('$variable names $family, then its metric-matched fallback', (font) => {
    const value = rootVariable(css(), font.variable);
    expect(value?.split(',').map(unquote)).toEqual([font.family, `${font.family} Fallback`]);
    const fallback = faces().find((face) => face.family === `${font.family} Fallback`);
    expect(fallback?.locals).toEqual(['Arial']);
    expect(fallback?.urls).toEqual([]);
  });

  it('every face loads a committed WOFF2 file through a relative URL', () => {
    const urls = faces().flatMap((face) => face.urls);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(url).toMatch(/^\.\/fonts\/[a-z0-9-]+\/[a-z0-9-]+\.woff2$/);
      const file = path.join(APP_DIR, url);
      expect(fs.existsSync(file)).toBe(true);
      // A WOFF2 file starts with the signature `wOF2` and its header states its own length; an
      // HTML error page, an LFS pointer or a file with bytes appended does not pass both.
      const bytes = fs.readFileSync(file);
      expect(bytes.subarray(0, 4).toString('latin1')).toBe('wOF2');
      expect(bytes.readUInt32BE(8)).toBe(bytes.length);
    }
  });

  it('every committed font file is used by a face', () => {
    const used = new Set(
      faces().flatMap((face) => face.urls.map((url) => path.join(APP_DIR, url)))
    );
    const committed = filesUnder(FONTS_DIR, /\.(?:woff2?|ttf|otf)$/);
    expect(
      committed.filter((file) => !used.has(file)).map((file) => path.relative(ROOT, file))
    ).toEqual([]);
  });

  it.each(FAMILIES)('$family ships with its OFL licence', (font) => {
    const licence = read(path.join(FONTS_DIR, folderOf(font.family), 'OFL.txt'));
    expect(licence).toContain('SIL OPEN FONT LICENSE Version 1.1');
    expect(licence).toMatch(new RegExp(`Copyright \\d{4} The ${font.family} Project Authors`));
  });

  it.each(FAMILIES)('$family faces swap in and span weights $weights', (font) => {
    const own = faces().filter((face) => face.family === font.family);
    expect(own.length).toBeGreaterThan(0);
    for (const face of own) {
      expect(face.display).toBe('swap');
      expect(face.weight?.split(/\s+/).map(Number)).toEqual([...font.weights]);
      expect(face.urls.every((url) => url.startsWith(`./fonts/${folderOf(font.family)}/`))).toBe(
        true
      );
    }
  });

  it.each(FAMILIES)('$family covers the characters it is there to draw', (font) => {
    const intervals = faces()
      .filter((face) => face.family === font.family)
      .flatMap((face) => (face.unicodeRange ? parseUnicodeRange(face.unicodeRange) : []));
    const uncovered = Object.entries(font.mustCover)
      .filter(([, point]) => !inIntervals(intervals, point))
      .map(([name]) => name);
    expect(uncovered).toEqual([]);
  });
});

describe('each script is drawn by the family chosen for it', () => {
  const globals = (): string => stripComments(read(path.join(APP_DIR, 'globals.css')));
  const lookup = (name: string): string | undefined => rootVariable(read(FONTS_CSS), name);

  /** The value globals.css declares for a custom property; it must declare exactly one. */
  function declared(name: string): string {
    const values = captures(globals(), new RegExp(`(?:^|[;{\\s])${name}\\s*:\\s*([^;]+);`, 'g'));
    expect(values).toHaveLength(1);
    return values[0] ?? '';
  }

  /** The `font-family` of the globals.css rule for `[dir='rtl']` (and `:lang(he)`). */
  function rtlFamily(): string {
    const rule = globals().match(/\[dir=['"]rtl['"]\][^{]*\{([^}]*)\}/)?.[1] ?? '';
    return descriptor(rule, 'font-family') ?? '';
  }

  /**
   * Every stack the app sets, and the family that must draw its non-Hebrew text. Hebrew must be
   * Heebo under all of them: the review table's payees and memos sit under `--font-sans` with
   * `dir="auto"`, which the `[dir='rtl']` selector never matches.
   */
  const STACKS = [
    { label: '--font-sans', value: () => declared('--font-sans'), primary: 'Plus Jakarta Sans' },
    { label: '--font-mono', value: () => declared('--font-mono'), primary: 'JetBrains Mono' },
    { label: "[dir='rtl'], :lang(he)", value: rtlFamily, primary: 'Heebo' },
  ];

  const HEBREW = {
    'Hebrew alef': 0x5d0,
    'Hebrew final nun': 0x5df,
    'Hebrew tav': 0x5ea,
    gershayim: 0x5f4,
  };
  const NON_HEBREW = {
    'Latin A': 0x41,
    'Latin z': 0x7a,
    'digit 7': 0x37,
    'shekel sign': 0x20aa,
    'minus sign': 0x2212,
  };

  /** The characters the stack draws with a family other than `family`, as `name: drawn by`. */
  function drawnByOther(value: string, points: Record<string, number>, family: string): string[] {
    const stack = fontStack(value, lookup);
    const faces = fontsCssFaces();
    return Object.entries(points)
      .map(([name, point]) => [name, familyDrawing(point, stack, faces)] as const)
      .filter(([, drawer]) => drawer !== family)
      .map(([name, drawer]) => `${name}: ${drawer ?? 'nothing'}`);
  }

  it.each(STACKS)('Hebrew under $label is drawn by Heebo', ({ value }) => {
    expect(drawnByOther(value(), HEBREW, 'Heebo')).toEqual([]);
  });

  it.each(STACKS)('Latin, digits and signs under $label are drawn by $primary', (stack) => {
    expect(drawnByOther(stack.value(), NON_HEBREW, stack.primary)).toEqual([]);
  });

  // A fallback face stands in for its family while the family loads, at the family's metrics.
  // Claiming less leaves the family's text unmatched during the swap; claiming more takes
  // characters away from the families after it (Arial drew every Hebrew payee this way). Its
  // range is the family's faces' ranges copied in order, so a failure's diff is the text to paste.
  it.each(FAMILIES)('$family Fallback claims exactly the code points $family claims', (font) => {
    const faces = fontsCssFaces();
    const fallback = faces.find((face) => face.family === `${font.family} Fallback`);
    const own = faces.filter((face) => face.family === font.family);
    expect(rangeText(fallback?.unicodeRange)).toBe(
      own.map((face) => rangeText(face.unicodeRange)).join(', ')
    );
  });

  it('the model can fail: a fallback face without a unicode-range takes Hebrew', () => {
    const stack = ['Latin Font', 'Latin Font Fallback', 'Hebrew Font'];
    const face = (family: string, unicodeRange?: string): FontFace => ({
      family,
      urls: [],
      locals: [],
      weight: undefined,
      display: undefined,
      unicodeRange,
    });
    const latin = face('Latin Font', 'U+0000-00FF');
    const hebrew = face('Hebrew Font', 'U+0590-05FF');
    expect(familyDrawing(0x5d0, stack, [latin, face('Latin Font Fallback'), hebrew])).toBe(
      'Latin Font Fallback'
    );
    expect(
      familyDrawing(0x5d0, stack, [latin, face('Latin Font Fallback', 'U+0000-00FF'), hebrew])
    ).toBe('Hebrew Font');
    expect(fontStack("var(--a), 'C'", (name) => (name === '--a' ? "'A', 'B'" : undefined))).toEqual(
      ['A', 'B', 'C']
    );
  });
});
