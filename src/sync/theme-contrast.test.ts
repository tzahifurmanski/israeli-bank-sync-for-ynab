import { describe, it, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';

/**
 * WCAG AA contrast guard for the foundation re-skin.
 *
 * The project's Definition of Done requires text contrast ≥ WCAG AA. This test
 * parses the actual token values from the LIVE `web/src/app/globals.css`,
 * converts each OKLCH (or hex) value to sRGB with a self-contained, dependency-
 * free implementation of Björn Ottosson's OKLab→linear-sRGB transform, and
 * computes WCAG 2.x contrast ratios for the key foreground/background pairs.
 *
 * Thresholds: 4.5:1 for normal text, 3.0:1 for large text / UI components.
 *
 * The converter is anchored by the oklch(0 0 0)→black and oklch(1 0 0)→white
 * sanity checks below, so the math is verified in-suite rather than trusted.
 */

const GLOBALS_CSS = path.join(process.cwd(), 'web', 'src', 'app', 'globals.css');

type RGB = [number, number, number];

/** OKLCH (L 0..1, C, H degrees) → gamma-encoded sRGB (each channel 0..1). */
function oklchToSrgb(L: number, C: number, hDeg: number): RGB {
  const h = (hDeg * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;
  const lr = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  const gamma = (x: number): number =>
    x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
  return [lr, lg, lb].map((v) => Math.min(1, Math.max(0, gamma(v)))) as RGB;
}

function hexToSrgb(hex: string): RGB {
  const n = parseInt(hex.replace('#', ''), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function relativeLuminance([r, g, b]: RGB): number {
  const lin = (c: number): number =>
    c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(fg: RGB, bg: RGB): number {
  const a = relativeLuminance(fg) + 0.05;
  const b = relativeLuminance(bg) + 0.05;
  return Math.max(a, b) / Math.min(a, b);
}

/** Resolve a CSS custom property's first (light-theme) definition to sRGB. */
function resolveToken(css: string, name: string): RGB {
  const match = css.match(new RegExp(`${name.replace(/-/g, '\\-')}\\s*:\\s*([^;]+);`));
  const value = match?.[1]?.trim();
  if (!value) throw new Error(`token not found: ${name}`);
  const oklch = value.match(/oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
  if (oklch?.[1] && oklch[2] && oklch[3]) {
    return oklchToSrgb(parseFloat(oklch[1]), parseFloat(oklch[2]), parseFloat(oklch[3]));
  }
  const hex = value.match(/#([0-9a-f]{6})/i);
  if (hex?.[0]) return hexToSrgb(hex[0]);
  if (/#fff\b|#ffffff/i.test(value)) return [1, 1, 1];
  throw new Error(`unparseable color for ${name}: ${value}`);
}

describe('OKLCH→sRGB converter is correct (in-suite anchors)', () => {
  it('maps pure black and white exactly', () => {
    expect(oklchToSrgb(0, 0, 0).every((v) => v === 0)).toBe(true);
    expect(oklchToSrgb(1, 0, 0).every((v) => Math.abs(v - 1) < 0.001)).toBe(true);
  });

  it('maps the OKLCH primary red to ~sRGB #f00', () => {
    const [r, g, b] = oklchToSrgb(0.628, 0.2577, 29.23);
    expect(r).toBeGreaterThan(0.98);
    expect(g).toBeLessThan(0.05);
    expect(b).toBeLessThan(0.05);
  });
});

describe('globals.css — WCAG AA contrast (live token values)', () => {
  const TEXT_AA = 4.5;
  const UI_AA = 3.0;

  // [label, fg token, bg token, threshold]
  const textPairs: ReadonlyArray<[string, string, string, number]> = [
    ['text-primary on background', '--color-text-primary', '--color-background', TEXT_AA],
    ['text-secondary on background', '--color-text-secondary', '--color-background', TEXT_AA],
    ['text-muted on background', '--color-text-muted', '--color-background', TEXT_AA],
    ['text-muted on surface-raised', '--color-text-muted', '--color-surface-raised', TEXT_AA],
    ['primary-foreground on primary', '--color-primary-foreground', '--color-primary', TEXT_AA],
  ];

  // Confidence "ink on soft" tints (the flip-the-contrast pattern).
  const inkOnSoft: ReadonlyArray<[string, string, string]> = [
    ['pos-ink on pos-soft', '--pos-ink', '--pos-soft'],
    ['warn-ink on warn-soft', '--warn-ink', '--warn-soft'],
    ['low-ink on low-soft', '--low-ink', '--low-soft'],
    ['neg-ink on neg-soft', '--neg-ink', '--neg-soft'],
    ['info-ink on info-soft', '--info-ink', '--info-soft'],
    ['brand-ink on primary-soft', '--brand-ink', '--color-primary-soft'],
  ];

  it.each(textPairs)('%s ≥ %s:1', (_label, fg, bg, min) => {
    const css = fs.readFileSync(GLOBALS_CSS, 'utf8');
    expect(contrastRatio(resolveToken(css, fg), resolveToken(css, bg))).toBeGreaterThanOrEqual(min);
  });

  it('focus ring contrasts with background ≥ 3:1 (UI component)', () => {
    const css = fs.readFileSync(GLOBALS_CSS, 'utf8');
    expect(
      contrastRatio(resolveToken(css, '--color-ring'), resolveToken(css, '--color-background'))
    ).toBeGreaterThanOrEqual(UI_AA);
  });

  it.each(inkOnSoft)('%s ≥ 4.5:1', (_label, ink, soft) => {
    const css = fs.readFileSync(GLOBALS_CSS, 'utf8');
    expect(contrastRatio(resolveToken(css, ink), resolveToken(css, soft))).toBeGreaterThanOrEqual(
      TEXT_AA
    );
  });
});
