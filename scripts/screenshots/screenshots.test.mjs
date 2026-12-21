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
  const validateItems = (items, kind) => {
    const ids = new Set();
    for (const item of items) {
      assert.ok(item.id && item.title && item.group, `Malformed ${kind} entry: ${JSON.stringify(item)}`);
      assert.ok(item.description && item.description.trim().length > 10, `Missing description for ${kind} ${item.id}`);
      assert.ok(item.expected && item.expected.trim().length > 10, `Missing cross-platform expected spec for ${kind} ${item.id}`);
      assert.ok(Array.isArray(item.differences), `Missing differences array for ${kind} ${item.id}`);
      for (const diff of item.differences) {
        assert.ok(typeof diff === 'string' && diff.trim().length > 5, `Malformed difference note for ${kind} ${item.id}`);
      }
      assert.equal(ids.has(item.id), false, `Duplicate ${kind} id: ${item.id}`);
      ids.add(item.id);
    }
  };

  it('has unique screen & video IDs, descriptions, and cross-platform parity specs', () => {
    validateItems(catalog.screens, 'screen');
    validateItems(catalog.videos, 'video');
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
    assert.deepEqual(resolveScreens('feeds'), ['feed-space', 'feed-post-detail', 'feed-algorithm']);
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
    for (const { id, webOnly } of catalog.screens) {
      assert.ok(webScreensSrc.includes(`'${id}'`), `capture-web.mjs missing screen: ${id}`);
      if (webOnly) continue;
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
      assert.ok(html.includes('Expected on all platforms'), 'Gallery should render cross-platform parity labels');
      assert.ok(html.includes('parity-spec'), 'Gallery should render parity-spec styling and markup');
      assert.ok(manifest.screens.every((s) => typeof s.expected === 'string' && Array.isArray(s.differences)), 'Manifest screens should embed parity specs');
      assert.ok(manifest.videos.every((v) => typeof v.expected === 'string' && Array.isArray(v.differences)), 'Manifest videos should embed parity specs');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prunes old videos first and oldest snapshots to stay within --max-total-mb while keeping at least 2 snapshots', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'notes-gallery-budget-'));
    try {
      const siteDir = join(tmp, 'site');
      const pngBytes = Buffer.alloc(120 * 1024, 0x41);
      const videoBytes = Buffer.alloc(200 * 1024, 0x56);

      const addSnap = (id, budgetMb) => {
        const snapIn = join(tmp, `in-${id}`);
        mkdirSync(join(snapIn, 'web-desktop-light'), { recursive: true });
        writeFileSync(join(snapIn, 'web-desktop-light', 'journal.png'), pngBytes);
        writeFileSync(join(snapIn, 'web-desktop-light', 'flow-context-menu.mp4'), videoBytes);
        execFileSync(
          process.execPath,
          [
            join(__dirname, 'build-gallery.mjs'),
            '--site-dir', siteDir,
            '--add-snapshot', snapIn,
            '--snapshot-id', id,
            '--sha', 'abc1234',
            '--ref', 'main',
            '--max-snapshots', '5',
            '--max-video-snapshots', '3',
            '--max-total-mb', String(budgetMb),
          ],
          { stdio: 'pipe' },
        );
      };

      // Build 4 snapshots uncapped (~320 KB each = ~1.28 MB total).
      addSnap('2026-12-13_000000_aaa', 0);
      addSnap('2026-12-14_000000_bbb', 0);
      addSnap('2026-12-15_000000_ccc', 0);
      // 4th snapshot with a 0.5 MB (~512 KB) budget:
      // - Strips older videos first (leaving newest 320 KB + three 120 KB PNG-only = 680 KB > 512 KB)
      // - Drops oldest snapshots down to 2 (newest 320 KB with video + 2nd newest 120 KB PNG-only = 440 KB <= 512 KB).
      addSnap('2026-12-16_000000_ddd', 0.5);

      const manifest = JSON.parse(readFileSync(join(siteDir, 'manifest.json'), 'utf8'));
      assert.deepEqual(
        manifest.snapshots.map((s) => s.id),
        ['2026-12-16_000000_ddd', '2026-12-15_000000_ccc'],
      );
      assert.deepEqual(manifest.snapshots[0].videoFiles['web-desktop-light'], [{ id: 'flow-context-menu', ext: 'mp4' }]);
      assert.equal(manifest.snapshots[1].videoFiles['web-desktop-light'], undefined);
      assert.deepEqual(manifest.snapshots[1].files['web-desktop-light'], ['journal']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
