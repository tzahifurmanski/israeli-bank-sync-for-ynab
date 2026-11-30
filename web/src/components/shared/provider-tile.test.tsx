// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it, expect } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MonoTile, PROVIDERS, type ProviderKey } from './provider-tile';
import { PROVIDER_KEYS } from '@sync/dashboard-view';

afterEach(() => cleanup());

const KEYS: ProviderKey[] = ['hapoalim', 'onezero', 'max', 'cal', 'isracard', 'amex'];

describe('MonoTile', () => {
  it('renders the One Zero monogram with its tile classes', () => {
    render(<MonoTile provider="onezero" />);
    expect(screen.getByText('OZ')).toHaveClass('mono-tile', 'pv-onezero');
  });

  it('renders the Amex monogram on a tile of its own', () => {
    render(<MonoTile provider="amex" />);
    expect(screen.getByText('AX')).toHaveClass('mono-tile', 'pv-amex');
  });

  it('renders a monogram + gradient class for every provider key', () => {
    for (const k of KEYS) {
      cleanup();
      render(<MonoTile provider={k} />);
      expect(screen.getByText(PROVIDERS[k].mono)).toHaveClass(PROVIDERS[k].cls);
    }
  });
});

describe('PROVIDERS', () => {
  it('covers exactly the six provider keys with non-empty label/mono/pv- class', () => {
    expect(Object.keys(PROVIDERS)).toEqual(KEYS);
    expect(PROVIDERS.cal.label).toBe('Visa Cal');
    expect(PROVIDERS.amex.label).toBe('Amex');
    for (const v of Object.values(PROVIDERS)) {
      expect(v.label).toBeTruthy();
      expect(v.mono).toBeTruthy();
      expect(v.cls).toMatch(/^pv-/);
    }
  });

  it('has exactly one tile per dashboard ProviderKey', () => {
    expect(Object.keys(PROVIDERS).sort()).toEqual(
      [...new Set(Object.values(PROVIDER_KEYS))].sort()
    );
  });

  it('gives every tile its own monogram and gradient class', () => {
    const tiles = Object.values(PROVIDERS);
    expect(new Set(tiles.map((t) => t.mono)).size).toBe(tiles.length);
    expect(new Set(tiles.map((t) => t.cls)).size).toBe(tiles.length);
  });

  it('paints every gradient class: globals.css defines each pv- class', () => {
    const css = readFileSync(path.join(__dirname, '../../app/globals.css'), 'utf8');
    for (const { cls } of Object.values(PROVIDERS)) {
      expect(css).toMatch(new RegExp(`^\\.${cls} \\{`, 'm'));
    }
  });
});
