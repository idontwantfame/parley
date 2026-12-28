import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { screen } from '@testing-library/react';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import tailwindConfig from '../tailwind.config.js';
import Campaign from '../src/pages/Campaign.jsx';
import { mockApi, renderPage } from './helpers.jsx';

const web = join(import.meta.dirname, '..');
const read = (path) => readFileSync(join(web, path), 'utf8');
const css = postcss.parse(read('src/index.css'));

function declarations(selector) {
  const found = {};
  css.walkRules(selector, (rule) => rule.walkDecls((d) => { found[d.prop] = d.value; }));
  return found;
}

describe('fonts', () => {
  const sources = readdirSync(join(web, 'src'), { recursive: true }).filter((f) => /\.(jsx?|css)$/.test(f)).map((f) => join('src', f));

  test('nothing is loaded from Google', () => {
    for (const file of ['index.html', 'tailwind.config.js', ...sources]) {
      expect(read(file), file).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
    }
  });

  test('the page itself links to no other host', () => {
    expect(read('index.html')).not.toMatch(/https?:\/\//);
  });

  test('every font family the design names comes with the build', () => {
    const shipped = [...read('src/main.jsx').matchAll(/import '(@fontsource[^']+\.css)'/g)]
      .flatMap(([, path]) => [...read(`node_modules/${path}`).matchAll(/font-family: '([^']+)'/g)].map(([, family]) => family));
    const { fontFamily } = tailwindConfig.theme.extend;
    const tokens = declarations(':root');
    for (const name of ['display', 'sans', 'mono']) {
      const family = fontFamily[name][0].replaceAll('"', '');
      expect(shipped, name).toContain(family);
      expect(tokens[`--font-${name}`]).toMatch(`"${family}"`);
    }
  });
});

const channel = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const luminance = (color) => color.map(channel).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

describe('the dark theme meets WCAG AA', () => {
  const dark = declarations('[data-theme="dark"]');
  const color = (value) => rgb(value.replace(/^var\((.+)\)$/, (_, name) => dark[name]));

  test.each([
    ['--faint', ['--bg', '--bg-2', '--surface', '--surface-2']],
    ['--muted', ['--bg', '--bg-2', '--surface', '--surface-2', '--surface-3']],
  ])('%s is readable on its backgrounds', (text, backgrounds) => {
    for (const background of backgrounds) {
      expect(contrast(color(dark[text]), color(dark[background])), `${text} on ${background}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('faint text stays fainter than muted text', () => {
    expect(luminance(color(dark['--faint']))).toBeLessThan(luminance(color(dark['--muted'])));
  });

  test('the text on a primary button is readable, also under the mouse', () => {
    const button = declarations('.btn-primary');
    const brighter = Number(/brightness\((.+)\)/.exec(declarations('.btn-primary:hover').filter)[1]);
    const background = color(button.background);
    expect(contrast(color(button.color), background)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(color(button.color), background.map((v) => Math.min(1, v * brighter)))).toBeGreaterThanOrEqual(4.5);
  });
});

test('the button that removes a session from a campaign is visible without a mouse', async () => {
  mockApi({ voiceChannels: async () => [], campaign: async () => ({
    campaign: { id: 3, name: 'Test campaign', guild_id: 'g1', journal: '', journal_status: 'idle' },
    channels: [], unassigned: [], sessions: [{ id: 5, number: 1, status: 'done', started_at: '2026-03-02T10:00:00.000Z', journaled_at: 'x' }],
  }) });
  await renderPage(<Campaign />, { path: '/campaigns/:id', url: '/campaigns/3' });
  const { className } = screen.getByRole('button', { name: 'Remove session 1 from campaign' });
  const built = await postcss([tailwindcss({ ...tailwindConfig, content: [{ raw: className }] })]).process('@tailwind utilities', { from: undefined });
  const touch = [];
  built.root.walkAtRules('media', (rule) => { if (/hover:\s*none/.test(rule.params)) rule.walkDecls('opacity', (d) => touch.push(d.value)); });
  expect(touch).toEqual(['1']);
});
