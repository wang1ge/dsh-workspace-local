// Manifest integrity: the Host parses these files with JSON.parse, so a stray
// BOM or mojibake makes the plugin show up as 异常 / 包不可用 in the plugin
// manager even though it loads fine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function readUtf8(relative) {
  const buffer = readFileSync(join(root, relative));
  assert.ok(
    !(buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf),
    `${relative} must not start with a UTF-8 BOM`
  );
  return buffer.toString('utf8');
}

function readJson(relative) {
  const text = readUtf8(relative);
  return { text, value: JSON.parse(text) };
}

test('package.json parses without a BOM and declares the bundle', () => {
  const { value } = readJson('package.json');
  assert.equal(value.name, 'dsh-workspace-local');
  assert.equal(typeof value.version, 'string');
  assert.equal(value.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(value.dsh?.client?.platform, 'web');
  assert.ok(existsSync(join(root, value.dsh.bundle.patch)), 'the declared patch file exists');

  // Every resource the Host renders is listed, or packaging drops it.
  for (const entry of ['index.js', 'client.js', 'lib', 'icon.svg', 'cordis.patch.yml']) {
    assert.ok(value.files.includes(entry), `files must list ${entry}`);
  }
  assert.ok(
    value.files.some((entry) => entry === 'locale' || entry.startsWith('locale/')),
    'files must list the locale dictionaries'
  );
  for (const entry of ['LICENSE', 'CHANGELOG.md', 'README.md']) {
    assert.ok(value.files.includes(entry), `files must list ${entry}`);
  }
});

test('package.json pins the platform, the test command and the release', () => {
  const { value } = readJson('package.json');

  // The host half takes over focus and drives Win32 power APIs; refusing to install
  // elsewhere beats installing a plugin that silently does nothing.
  assert.deepEqual(value.os, ['win32'], 'the plugin is Windows-only');

  // `node --test test/` hands Node a directory and fails on current versions with
  // "test at test:1:1 ... test failed"; bare `node --test` discovers test/*.test.js.
  assert.equal(value.scripts.test, 'node --test');

  const changelog = readUtf8('CHANGELOG.md');
  assert.ok(
    changelog.includes(`## ${value.version} — `),
    'the newest CHANGELOG entry matches the package version'
  );
});

test('package.json exports every entry the Host resolves', () => {
  const { value } = readJson('package.json');
  assert.equal(value.exports['.'], './index.js');
  assert.equal(value.exports['./client'], './client.js');
  assert.equal(value.exports['./icon'], './icon.svg');
  assert.equal(value.exports['./locale/*.json'], './locale/*.json');
  assert.ok(existsSync(join(root, 'icon.svg')), 'the exported icon exists');
  assert.ok(existsSync(join(root, 'locale/en.json')) && existsSync(join(root, 'locale/zh.json')), 'both dictionaries exist');
});

test('locale dictionaries are read as plain UTF-8 JSON with meta text', () => {
  for (const file of ['locale/zh.json', 'locale/en.json']) {
    const { text, value } = readJson(file);
    assert.ok(!text.includes('\uFFFD'), `${file} must not contain replacement characters`);
    assert.ok(typeof value.meta?.title === 'string' && value.meta.title !== '', `${file} meta.title`);
    assert.ok(
      typeof value.meta?.description === 'string' && value.meta.description !== '',
      `${file} meta.description`
    );
  }
});

test('shipped docs are plain UTF-8 without a BOM or mojibake', () => {
  for (const file of ['README.md', 'CHANGELOG.md', 'LICENSE', 'cordis.patch.yml']) {
    const text = readUtf8(file);
    assert.ok(!text.includes('\uFFFD'), `${file} must not contain replacement characters`);
  }
});

test('the bundle patch is UTF-8 text that names this package', () => {
  const text = readUtf8('cordis.patch.yml');
  assert.ok(!text.includes('\uFFFD'));
  assert.match(text, /name: dsh-workspace-local/);
  assert.match(text, /^\- insert:/m);
});