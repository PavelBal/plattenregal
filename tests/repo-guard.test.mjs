// Keeps secrets out of the repository (CLAUDE.md invariant 2). Scans every tracked or new text file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_GOOGLE_CLIENT_ID } from '../js/storage/storage-interface.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BINARY = /\.(png|jpe?g|gif|webp|ico|woff2?)$/i;

// Built from parts, so this file does not match its own patterns.
const SECRET_PATTERNS = [
  ['Google API key', new RegExp('AI' + 'za[0-9A-Za-z_-]{35}')],
  ['OAuth client secret', new RegExp('GOC' + 'SPX-')],
  ['OAuth access token', new RegExp('ya' + '29\\.[0-9A-Za-z_-]+')]
];

function repoFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: REPO_ROOT,
      encoding: 'utf8'
    });
    return out.split('\0').filter(Boolean);
  } catch {
    // No git (an exported copy): walk the tree instead.
    const files = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true })) {
        if (e.name === '.git' || e.name === 'node_modules') continue;
        const rel = path.join(dir, e.name);
        if (e.isDirectory()) walk(rel);
        else files.push(rel);
      }
    };
    walk('');
    return files;
  }
}

test('the shipped preset is empty or a public OAuth Web Client ID', () => {
  assert.equal(typeof DEFAULT_GOOGLE_CLIENT_ID, 'string');
  assert.ok(
    DEFAULT_GOOGLE_CLIENT_ID === '' || /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(DEFAULT_GOOGLE_CLIENT_ID),
    `DEFAULT_GOOGLE_CLIENT_ID must be '' or end with .apps.googleusercontent.com (${DEFAULT_GOOGLE_CLIENT_ID})`
  );
});

test('no API key, client secret or access token in any repository text file', () => {
  const files = repoFiles().filter((f) => !BINARY.test(f) && fs.existsSync(path.join(REPO_ROOT, f)));
  for (const required of ['index.html', 'sw.js', 'js/main.js', 'README.md', 'CLAUDE.md', 'manifest.webmanifest', 'tests/e2e/drive_auth.py']) {
    assert.ok(files.includes(required), `${required} is scanned`);
  }
  for (const file of files) {
    const buf = fs.readFileSync(path.join(REPO_ROOT, file));
    if (buf.includes(0)) continue; // binary
    const text = buf.toString('utf8');
    for (const [kind, pattern] of SECRET_PATTERNS) {
      assert.ok(!pattern.test(text), `${file} contains something like a ${kind} (${pattern})`);
    }
  }
});

// CLAUDE.md invariant 3: every app module is cached for offline use, and every cached file exists.
test('every js/**/*.js file is in the service worker APP_SHELL', () => {
  const sw = fs.readFileSync(path.join(REPO_ROOT, 'sw.js'), 'utf8');
  const shell = sw.slice(sw.indexOf('const APP_SHELL = ['), sw.indexOf('];', sw.indexOf('const APP_SHELL = [')));
  const listed = [...shell.matchAll(/'\.\/([^']*)'/g)].map((m) => m[1]);
  const modules = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (e.name.endsWith('.js')) modules.push(rel);
    }
  };
  walk('js');
  assert.ok(modules.length > 10, `found ${modules.length} modules`);
  for (const file of modules) assert.ok(listed.includes(file), `${file} is missing in APP_SHELL`);
  for (const file of listed.filter(Boolean)) assert.ok(fs.existsSync(path.join(REPO_ROOT, file)), `APP_SHELL lists missing ${file}`);
});
