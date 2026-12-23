import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** The colour pairs the pages use for text, held to WCAG AA (4.5:1). */

const css = readFileSync(resolve(__dirname, '../../app/globals.css'), 'utf8');

function colour(name: string): string {
  if (name.startsWith('#')) return name;
  const value = css.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{3,6});`))?.[1];
  if (!value) throw new Error(`${name} is not defined in globals.css`);
  return value;
}

function luminance(hex: string): number {
  const full = hex.length === 4 ? [...hex.slice(1)].map((c) => c + c).join('') : hex.slice(1);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = parseInt(full.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(colour(a)), luminance(colour(b))].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

const SURFACES = ['--bg', '--bg-sidebar', '--bg-card', '--bg-hover'];

describe('dashboard colours meet WCAG AA', () => {
  const pairs: Array<[string, string]> = [
    ...SURFACES.flatMap((bg): Array<[string, string]> =>
      ['--text', '--text-dim', '--danger', '--success', '--warning'].map((fg) => [fg, bg])),
    ['--accent', '--bg'],
    ['--accent', '--bg-card'],
    ['--text', '--bg-active'],
    ['--text', '--danger-bg'],
    ['--text', '--warning-bg'],
    ['--text', '--success-bg'],
    ['--success', '--success-bg'],
    ['--text-on-border', '--border'],
    ['#ffffff', '--accent-solid'],
    ['#ffffff', '--accent-solid-hover'],
    ['#ffffff', '--danger-solid'],
    ['#ffffff', '--danger-solid-hover'],
  ];
  it.each(pairs)('%s on %s', (fg, bg) => {
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });
});
