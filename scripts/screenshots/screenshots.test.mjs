import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveScreens, resolveVideos } from './resolve-screens.mjs';
import { buildDemoFeedPayload } from './seed-screenshot-extras.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');
const catalog = JSON.parse(readFileSync(join(__dirname, 'screens.json'), 'utf8'));

/** Builds a minimal valid PNG header + IHDR + padding so `--validate-images` accepts it. */
function makeValidPng(width = 800, height = 600, totalBytes = 2048) {
  const buf = Buffer.alloc(Math.max(totalBytes, 64), 0x00);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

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
    assert.ok(features.length >= 24, `Expected >=24 feature screens, got ${features.length}`);
    assert.ok(features.includes('feature-photo-editor'));
    assert.ok(features.includes('feature-sticker-maker'));
    assert.ok(features.includes('feature-settings-history'));
    assert.ok(features.includes('feature-command-palette'));

    const pages = resolveScreens('pages');
    assert.equal(pages.some((id) => id.startsWith('feature-')), false);
    assert.equal(features.length + pages.length, catalog.screens.length);
    assert.deepEqual(resolveScreens('feeds'), ['feed-space', 'feed-all-hub', 'feed-post-detail', 'feed-algorithm']);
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

/** Extracts full `<Tag ...>` openings while respecting nested JSX `{...}` expressions and quoted strings. */
function extractJsxOpenTags(src, tagName) {
  const tags = [];
  const marker = `<${tagName}`;
  let idx = 0;
  while (idx < src.length) {
    const start = src.indexOf(marker, idx);
    if (start < 0) break;
    const nextChar = src[start + marker.length];
    if (nextChar && !/[\s/>]/.test(nextChar)) {
      idx = start + marker.length;
      continue;
    }
    let i = start + marker.length;
    let braceDepth = 0;
    let quote = null;
    while (i < src.length) {
      const ch = src[i];
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '{') {
        braceDepth++;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === '>' && braceDepth === 0) {
        tags.push(src.slice(start, i + 1));
        i++;
        break;
      }
      i++;
    }
    idx = i;
  }
  return tags;
}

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

  // No screens are allowed to bypass cross-platform screenshot parity via `webOnly`.
  const webOnlyAllowlist = new Set();

  it('prevents adding new webOnly screens that bypass native screenshot parity', () => {
    const actualWebOnly = catalog.screens.filter((s) => s.webOnly).map((s) => s.id);
    for (const id of actualWebOnly) {
      assert.ok(
        webOnlyAllowlist.has(id),
        `Screen "${id}" is marked webOnly in screens.json without allowlist approval; wire Android & Apple capture instead.`,
      );
    }
  });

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

  it('accounts for every user-facing Web route in App.tsx (covered in screens.json or explicitly classified)', () => {
    const appSrc = readFileSync(join(repoRoot, 'src/ui/App.tsx'), 'utf8');
    const catalogIds = new Set(catalog.screens.map((s) => s.id));
    const coveredWebRoutes = {
      calendar: 'calendar',
      reminders: 'reminders',
      timeline: 'timeline',
      photos: 'photos',
      map: 'map',
      links: 'links',
      files: 'files',
      journal: 'journal',
      ':id': 'entry-sheet',
      'journal/:id': 'entry-sheet',
      archive: 'archive',
      trash: 'trash',
      history: 'history',
      tags: 'tags',
      vaults: 'spaces',
      'vaults/new': 'new-space',
      'vault/:id': 'space-settings',
      'vault/:id/:section': 'space-settings-general',
      search: 'search',
      settings: 'settings',
      'settings/:group': 'settings-account',
      feedback: 'settings-feedback',
      'card/:id/history': 'feature-entry-history',
    };
    // Routes that either require external tokens/device pairing or are explicitly queued in the coverage backlog.
    const classifiedUncoveredRoutes = new Set([
      // External token / invite / pairing / capture / owner-only routes:
      's/:token',
      'call/:token',
      'oauth/authorize',
      'pair',
      'join/:token',
      'join-folder/:token',
      'capture',
      'admin',
      'notes/:id?',
      // Backlog screens tracked for Wave 3 Web/Native screenshot expansion:
      'vaults/hidden',
      'vaults/spaces',
      'folders',
      'folders/:id',
      'feedback/:id',
      'card/:id',
      'day/:date',
    ]);

    for (const [route, screenId] of Object.entries(coveredWebRoutes)) {
      assert.ok(catalogIds.has(screenId), `coveredWebRoutes["${route}"] references unknown screen "${screenId}"`);
    }

    const discoveredRoutes = new Set();
    for (const fullTag of extractJsxOpenTags(appSrc, 'Route')) {
      const pathMatch = fullTag.match(/\bpath="([^"]+)"/);
      if (!pathMatch) continue;
      const path = pathMatch[1];
      if (path === '*') continue;
      if (fullTag.includes('<Navigate ')) continue;
      discoveredRoutes.add(path);
    }

    // Verify extractJsxOpenTags handles JSX attributes before `path` and multi-line `<Navigate>` redirects.
    const sampleTags = extractJsxOpenTags(
      `<Route element={<Foo a={1} />} path="after-element" />\n<Route\n  path="redirect"\n  element={\n    <Suspense fallback={null}>\n      <Navigate to="/journal" replace />\n    </Suspense>\n  }\n/>`,
      'Route',
    );
    assert.equal(sampleTags.length, 2);
    assert.ok(sampleTags[0].includes('path="after-element"'));
    assert.ok(sampleTags[1].includes('<Navigate '));

    assert.ok(discoveredRoutes.size >= 25, `Expected >=25 routes parsed from App.tsx, got ${discoveredRoutes.size}`);
    for (const route of discoveredRoutes) {
      assert.ok(
        route in coveredWebRoutes || classifiedUncoveredRoutes.has(route),
        `Web route "${route}" in src/ui/App.tsx is missing from screenshot coverage mapping in screenshots.test.mjs. Add a screenshot to screens.json or document why it is exempt.`,
      );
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
      assert.ok(html.includes('id="gapsOnlyBtn"'), 'Gallery should include Parity gaps only filter button');
      assert.ok(html.includes('stale-badge'), 'Gallery should include carried-forward staleness badge styles');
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

  it('validates PNG headers with --validate-images and enforces --strict-parity for full captures', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'notes-gallery-validate-'));
    try {
      const siteDir = join(tmp, 'site');
      const badIn = join(tmp, 'bad-in');
      mkdirSync(join(badIn, 'web-desktop-light'), { recursive: true });
      writeFileSync(join(badIn, 'web-desktop-light', 'journal.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [
              join(__dirname, 'build-gallery.mjs'),
              '--site-dir', siteDir,
              '--add-snapshot', badIn,
              '--snapshot-id', '2026-12-20_000000_bad',
              '--validate-images',
            ],
            { stdio: 'pipe' },
          ),
        /invalid or tiny PNG/,
      );

      // Empty capture directory under --strict-parity must fail instead of silently succeeding.
      const emptyIn = join(tmp, 'empty-in');
      mkdirSync(emptyIn, { recursive: true });
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [
              join(__dirname, 'build-gallery.mjs'),
              '--site-dir', siteDir,
              '--add-snapshot', emptyIn,
              '--snapshot-id', '2026-12-20_000000_empty',
              '--strict-parity',
            ],
            { stdio: 'pipe' },
          ),
        /no variant directories/,
      );

      // Missing screens under --strict-parity should fail with clear missing-screen diagnostics.
      const partialIn = join(tmp, 'partial-in');
      mkdirSync(join(partialIn, 'android-jvm-phone-light'), { recursive: true });
      writeFileSync(join(partialIn, 'android-jvm-phone-light', 'journal.png'), makeValidPng(824, 1830));

      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [
              join(__dirname, 'build-gallery.mjs'),
              '--site-dir', siteDir,
              '--add-snapshot', partialIn,
              '--snapshot-id', '2026-12-20_000001_part',
              '--strict-parity',
            ],
            { stdio: 'pipe' },
          ),
        /Strict screenshot parity check failed/,
      );

      // Complete android-jvm variant (excluding webOnly and JVM_EXCLUDED_SCREENS) passes --strict-parity and records dimensions.
      const fullJvmIn = join(tmp, 'full-jvm-in');
      const jvmExcluded = new Set(['map', 'feature-place-picker']);
      mkdirSync(join(fullJvmIn, 'android-jvm-phone-light'), { recursive: true });
      for (const scr of catalog.screens) {
        if (scr.webOnly || jvmExcluded.has(scr.id)) continue;
        writeFileSync(join(fullJvmIn, 'android-jvm-phone-light', `${scr.id}.png`), makeValidPng(824, 1830));
      }

      execFileSync(
        process.execPath,
        [
          join(__dirname, 'build-gallery.mjs'),
          '--site-dir', siteDir,
          '--add-snapshot', fullJvmIn,
          '--snapshot-id', '2026-12-20_000002_full',
          '--sha', '1111111abcdef',
          '--strict-parity',
        ],
        { stdio: 'pipe' },
      );

      const manifest = JSON.parse(readFileSync(join(siteDir, 'manifest.json'), 'utf8'));
      assert.deepEqual(manifest.snapshots[0].dimensions['android-jvm-phone-light'].journal, [824, 1830]);

      // Passing --require-all-variants with only 1 variant must fail with missing variant names.
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [
              join(__dirname, 'build-gallery.mjs'),
              '--site-dir', siteDir,
              '--add-snapshot', fullJvmIn,
              '--snapshot-id', '2026-12-20_000003_missing_vars',
              '--strict-parity',
              '--require-all-variants',
            ],
            { stdio: 'pipe' },
          ),
        /missing entire variant/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('tracks carried-forward staleness provenance across hops and clears it when recaptured', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'notes-gallery-carry-'));
    try {
      const siteDir = join(tmp, 'site');
      const snap1 = join(tmp, 'snap1');
      mkdirSync(join(snap1, 'web-desktop-light'), { recursive: true });
      writeFileSync(join(snap1, 'web-desktop-light', 'journal.png'), makeValidPng(1440, 900));
      writeFileSync(join(snap1, 'web-desktop-light', 'board.png'), makeValidPng(1440, 900));

      execFileSync(
        process.execPath,
        [
          join(__dirname, 'build-gallery.mjs'),
          '--site-dir', siteDir,
          '--add-snapshot', snap1,
          '--snapshot-id', '2026-12-20_000001_aaa',
          '--sha', 'aaaaaaa111111',
          '--validate-images',
        ],
        { stdio: 'pipe' },
      );

      // Snapshot 2 recaptures only `journal`, carrying `board` forward from `aaaaaaa`.
      const snap2 = join(tmp, 'snap2');
      mkdirSync(join(snap2, 'web-desktop-light'), { recursive: true });
      writeFileSync(join(snap2, 'web-desktop-light', 'journal.png'), makeValidPng(1440, 900));
      execFileSync(
        process.execPath,
        [
          join(__dirname, 'build-gallery.mjs'),
          '--site-dir', siteDir,
          '--add-snapshot', snap2,
          '--snapshot-id', '2026-12-20_000002_bbb',
          '--sha', 'bbbbbbb222222',
          '--carry-forward',
          '--validate-images',
        ],
        { stdio: 'pipe' },
      );

      // Snapshot 3 recaptures only `board`, carrying `journal` forward from `bbbbbbb` and clearing `board`.
      const snap3 = join(tmp, 'snap3');
      mkdirSync(join(snap3, 'web-desktop-light'), { recursive: true });
      writeFileSync(join(snap3, 'web-desktop-light', 'board.png'), makeValidPng(1440, 900));
      execFileSync(
        process.execPath,
        [
          join(__dirname, 'build-gallery.mjs'),
          '--site-dir', siteDir,
          '--add-snapshot', snap3,
          '--snapshot-id', '2026-12-20_000003_ccc',
          '--sha', 'ccccccc333333',
          '--carry-forward',
          '--validate-images',
        ],
        { stdio: 'pipe' },
      );

      const manifest = JSON.parse(readFileSync(join(siteDir, 'manifest.json'), 'utf8'));
      const s2 = manifest.snapshots.find((s) => s.id === '2026-12-20_000002_bbb');
      const s3 = manifest.snapshots.find((s) => s.id === '2026-12-20_000003_ccc');
      assert.deepEqual(s2.carriedForward, { 'web-desktop-light': { board: 'aaaaaaa' } });
      assert.deepEqual(s3.carriedForward, { 'web-desktop-light': { journal: 'bbbbbbb' } });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('seed-screenshot-extras.mjs', () => {
  it('builds canonical Taiwan Feeds PTT + Dcard + sensitive payload and taste profile', () => {
    const { items, pttComments, taste } = buildDemoFeedPayload(1_766_000_000_000);
    assert.equal(items.length, 4);
    assert.equal(items[0].platform, 'ptt');
    assert.equal(items[0].pttBoard, 'Soft_Job');
    assert.ok(items[0].text.includes('\u001b['));
    assert.ok(items[0].text.includes('https://lurl.cc/Demo01'));
    assert.equal(pttComments.length, 4);
    assert.equal(items[1].platform, 'dcard');
    assert.equal(items[1].dcardForum, 'tech_job');
    assert.equal(items[1].dcardAuthorGender, 'M');
    assert.ok(Array.isArray(items[1].dcardTopics) && items[1].dcardTopics.length >= 2);
    assert.equal(items[2].dcardForum, 'relationship');
    assert.equal(items[3].title, `Re: ${items[0].title}`);
    assert.equal(taste.autoDigest, true);
    assert.equal(taste.autoSummarizePosts, true);
  });
});
