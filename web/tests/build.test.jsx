import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';

const web = join(import.meta.dirname, '..');
const BUILD_TIMEOUT_MS = 120_000;
let outDir;
let files;
const read = (file) => readFileSync(join(outDir, file), 'utf8');

// A real build, in a process of its own: what the server's security policy has to allow.
beforeAll(() => {
  outDir = mkdtempSync(join(tmpdir(), 'parley-web-build-'));
  execFileSync(process.execPath, [join(web, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', outDir, '--logLevel', 'error'],
    { cwd: web, env: { ...process.env, NODE_ENV: 'production' } });
  files = readdirSync(outDir, { recursive: true });
}, BUILD_TIMEOUT_MS);
afterAll(() => { rmSync(outDir, { recursive: true, force: true }); });

test('the built page and its styles load nothing from another host', () => {
  const pages = files.filter((file) => /\.(html|css)$/.test(file));
  expect(pages.length).toBeGreaterThanOrEqual(2);
  for (const file of pages) expect(read(file), file).not.toMatch(/https?:\/\//);
});

test('fonts are files of the build, because the policy refuses data: fonts', () => {
  expect(files.filter((file) => file.endsWith('.woff2')).length).toBeGreaterThan(0);
  const styles = files.filter((file) => file.endsWith('.css')).map(read).join('');
  expect(styles).toMatch(/url\([^)]*manrope[^)]*\.woff2\)/);
  expect(styles).not.toMatch(/url\(["']?data:(font|application)/);
});
