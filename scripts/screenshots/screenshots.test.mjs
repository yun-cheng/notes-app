import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveScreens, resolveVideos } from './resolve-screens.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');
const catalog = JSON.parse(readFileSync(join(__dirname, 'screens.json'), 'utf8'));

describe('screens.json catalog', () => {
  it('has unique screen & video IDs, descriptions, and cross-platform parity specs', () => {
    const screenIds = new Set();
    for (const scr of catalog.screens) {
      assert.ok(scr.id && scr.title && scr.group, `Malformed screen entry: ${JSON.stringify(scr)}`);
      assert.ok(scr.description && scr.description.trim().length > 10, `Missing description for screen ${scr.id}`);
      assert.ok(scr.expected && scr.expected.trim().length > 10, `Missing cross-platform expected spec for screen ${scr.id}`);
      assert.ok(Array.isArray(scr.differences), `Missing differences array for screen ${scr.id}`);
      for (const diff of scr.differences) {
        assert.ok(typeof diff === 'string' && diff.trim().length > 5, `Malformed difference note for screen ${scr.id}`);
      }
      assert.equal(screenIds.has(scr.id), false, `Duplicate screen id: ${scr.id}`);
      screenIds.add(scr.id);
    }

    const videoIds = new Set();
    for (const vid of catalog.videos) {
      assert.ok(vid.id && vid.title && vid.group, `Malformed video entry: ${JSON.stringify(vid)}`);
      assert.ok(vid.description && vid.description.trim().length > 10, `Missing description for video ${vid.id}`);
      assert.ok(vid.expected && vid.expected.trim().length > 10, `Missing cross-platform expected spec for video ${vid.id}`);
      assert.ok(Array.isArray(vid.differences), `Missing differences array for video ${vid.id}`);
      for (const diff of vid.differences) {
        assert.ok(typeof diff === 'string' && diff.trim().length > 5, `Malformed difference note for video ${vid.id}`);
      }
      assert.equal(videoIds.has(vid.id), false, `Duplicate video id: ${vid.id}`);
      videoIds.add(vid.id);
    }
  });
});

describe('resolve-screens.mjs', () => {
  it('resolves feature and page screen groups cleanly', () => {
    const features = resolveScreens('features');
    assert.ok(features.length >= 23, `Expected >=23 feature screens, got ${features.length}`);
    assert.ok(features.includes('feature-photo-editor'));
    assert.ok(features.includes('feature-sticker-maker'));
    assert.ok(features.includes('feature-settings-history'));

    const pages = resolveScreens('pages');
    assert.equal(pages.some((id) => id.startsWith('feature-')), false);
    assert.equal(features.length + pages.length, catalog.screens.length);
    assert.deepEqual(resolveScreens('all'), []);
    assert.throws(() => resolveScreens('does-not-exist'), /Unknown screen/);
  });

  it('resolves all video flows and prefixless aliases', () => {
    const all = resolveVideos('all');
    assert.equal(all.length, catalog.videos.length);
    assert.deepEqual(resolveVideos('none'), []);
    assert.deepEqual(resolveVideos('board-drag,wiki-links'), ['flow-board-drag', 'flow-wiki-links']);
    assert.throws(() => resolveVideos('unknown-flow'), /Unknown video flow/);
  });
});

describe('cross-platform capture parity', () => {
  const webScreensSrc = readFileSync(join(__dirname, 'capture-web.mjs'), 'utf8');
  const webVideosSrc = readFileSync(join(__dirname, 'capture-web-videos.mjs'), 'utf8');
  const androidJvmSrc = readFileSync(
    join(repoRoot, 'android/app/src/test/kotlin/dev/notesapp/app/ScreenshotCaptureTest.kt'),
    'utf8',
  );
  const androidEmuSrc = readFileSync(
    join(repoRoot, 'android/app/src/androidTest/kotlin/dev/notesapp/app/EmulatorScreenshotTest.kt'),
    'utf8',
  );
  const appleSrc = readFileSync(join(repoRoot, 'apple/NotesTests/ScreenshotCaptureTests.swift'), 'utf8');

  // Robolectric JVM cannot load native MapLibre `.so` binaries; these two are captured on the real Emulator instead.
  const jvmExcluded = new Set(['map', 'feature-place-picker']);

  it('references every catalog screen across Web, Android JVM, Android Emulator, and Apple', () => {
    for (const { id } of catalog.screens) {
      assert.ok(webScreensSrc.includes(`'${id}'`), `capture-web.mjs missing screen: ${id}`);
      assert.ok(androidEmuSrc.includes(`"${id}"`), `EmulatorScreenshotTest.kt missing screen: ${id}`);
      assert.ok(appleSrc.includes(`"${id}"`), `ScreenshotCaptureTests.swift missing screen: ${id}`);
      if (!jvmExcluded.has(id)) {
        assert.ok(androidJvmSrc.includes(`"${id}"`), `ScreenshotCaptureTest.kt missing screen: ${id}`);
      }
    }
  });

  it('references every catalog video flow across Web, Android Emulator, and Apple', () => {
    for (const { id } of catalog.videos) {
      assert.ok(webVideosSrc.includes(`'${id}'`), `capture-web-videos.mjs missing flow: ${id}`);
      assert.ok(androidEmuSrc.includes(`"${id}"`), `EmulatorScreenshotTest.kt missing flow: ${id}`);
      assert.ok(appleSrc.includes(`"${id}"`), `ScreenshotCaptureTests.swift missing flow: ${id}`);
    }
  });
});

describe('build-gallery.mjs', () => {
  it('builds gallery with Feature Demo mode, HTML escaping, lazy videos, and unique search input ID', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'notes-gallery-test-'));
    try {
      const snapIn = join(tmp, 'in');
      const siteDir = join(tmp, 'site');
      mkdirSync(join(snapIn, 'web-desktop-light'), { recursive: true });
      writeFileSync(join(snapIn, 'web-desktop-light', 'journal.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      writeFileSync(join(snapIn, 'web-desktop-light', 'flow-context-menu.mp4'), Buffer.from('mp4-stub'));

      execFileSync(
        process.execPath,
        [
          join(__dirname, 'build-gallery.mjs'),
          '--site-dir', siteDir,
          '--add-snapshot', snapIn,
          '--snapshot-id', '2026-12-14_000000_abc1234',
          '--sha', 'abc1234567890',
          '--ref', 'main',
          '--label', 'test <demo> & "quotes"',
        ],
        { stdio: 'pipe' },
      );

      const html = readFileSync(join(siteDir, 'index.html'), 'utf8');
      const manifest = JSON.parse(readFileSync(join(siteDir, 'manifest.json'), 'utf8'));

      assert.equal(manifest.snapshots.length, 1);
      assert.deepEqual(manifest.snapshots[0].files['web-desktop-light'], ['journal']);
      assert.deepEqual(manifest.snapshots[0].videoFiles['web-desktop-light'], [{ id: 'flow-context-menu', ext: 'mp4' }]);

      assert.ok(html.includes('id="searchInput"'), 'Expected search input to use id="searchInput" to avoid colliding with #search');
      assert.equal(html.includes('id="search"'), false, 'Header search input must not collide with #search section');
      assert.ok(html.includes("vid.preload = 'none'"), 'Videos should default to preload="none"');
      assert.ok(html.includes('scroll-margin-top:'), 'Sections should offset anchor scroll below sticky header');
      assert.ok(html.includes('function esc('), 'Gallery should define HTML escaping helper');
      assert.ok(html.includes('\\u003cdemo>'), 'Embedded manifest JSON should escape `<` to prevent script tag breakout');
      assert.equal(html.includes('<demo>'), false, 'Raw `<demo>` tag should never appear unescaped in gallery HTML');
      assert.ok(html.includes('DEMO_PREFERRED_BASES'), 'Gallery should include Feature Demo mode');
      assert.ok(html.includes('DEMO_TABLET_BASES'), 'Gallery should support Tablet filter in Feature Demo mode');
      assert.ok(html.includes('id="parityToggleBtn"'), 'Gallery should include Parity notes toggle button');
      assert.ok(html.includes('function renderParitySpec('), 'Gallery should render cross-platform parity specs on comparisons');
      assert.ok(manifest.screens.every((s) => typeof s.expected === 'string' && Array.isArray(s.differences)), 'Manifest should embed parity specs');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
