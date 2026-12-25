#!/usr/bin/env node
/**
 * Builds a static, self-contained HTML screenshot comparison gallery (`index.html` + `manifest.json`).
 *
 * Works both hosted (GitHub Pages / `screenshots` branch) and opened directly from disk (`file://`)
 * because the manifest is also embedded into `index.html`.
 *
 * Usage:
 *   node scripts/screenshots/build-gallery.mjs --site-dir <dir> \
 *     [--add-snapshot <inputDir> --snapshot-id <id> --sha <sha> --ref <ref> --label <label> \
 *      --max-snapshots 5 --max-video-snapshots 2 --max-total-mb 900]
 */
import { closeSync, cpSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const catalog = JSON.parse(readFileSync(join(__dirname, 'screens.json'), 'utf8'));

function arg(name, fallback = '') {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const siteDir = resolve(arg('--site-dir', 'screenshots-site'));
const addDir = arg('--add-snapshot');
const snapshotId = arg('--snapshot-id');
const sha = arg('--sha', '');
const ref = arg('--ref', '');
const label = arg('--label', '');
const screensArg = arg('--screens', '');
const videosArg = arg('--videos', '');
const carryForward = process.argv.includes('--carry-forward');
const validateImages = process.argv.includes('--validate-images');
const strictParity = process.argv.includes('--strict-parity');
const requireAllVariants = process.argv.includes('--require-all-variants');
const maxSnapshots = Math.max(1, Number(arg('--max-snapshots', '5')) || 5);
const maxVideoSnapshots = Math.max(1, Number(arg('--max-video-snapshots', '2')) || 2);
const rawMaxTotalMb = arg('--max-total-mb', '900');
const parsedMaxTotalMb = Number(rawMaxTotalMb);
const maxTotalBytes =
  Number.isFinite(parsedMaxTotalMb) && parsedMaxTotalMb >= 0 ? parsedMaxTotalMb * 1024 * 1024 : 900 * 1024 * 1024;
const minKeptSnapshots = 2;
const MIN_VALID_PNG_BYTES = 1024;
const MIN_VALID_PNG_DIM = 100;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Robolectric JVM cannot load native MapLibre `.so` binaries; these two are captured on the real Emulator instead.
const JVM_EXCLUDED_SCREENS = new Set(['map', 'feature-place-picker']);

const isMediaFile = (f) => f.endsWith('.png') || f.endsWith('.mp4') || f.endsWith('.webm');
const isVideoFile = (f) => f.endsWith('.mp4') || f.endsWith('.webm');

/** Reads PNG dimensions from the first 24 bytes (signature + IHDR) without reading the full file into memory. */
function readPngInfo(filePath) {
  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size < 24) return { valid: false, size, width: 0, height: 0 };
    const buf = Buffer.allocUnsafe(24);
    const bytesRead = readSync(fd, buf, 0, 24, 0);
    if (bytesRead < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC) || buf.subarray(12, 16).toString('ascii') !== 'IHDR') {
      return { valid: false, size, width: 0, height: 0 };
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return {
      valid: width >= MIN_VALID_PNG_DIM && height >= MIN_VALID_PNG_DIM && size >= MIN_VALID_PNG_BYTES,
      size,
      width,
      height,
    };
  } finally {
    closeSync(fd);
  }
}

function dirBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    total += st.isDirectory() ? dirBytes(full) : st.size;
  }
  return total;
}

function stripVideos(snapDir) {
  let freed = 0;
  for (const variant of readdirSync(snapDir)) {
    const vDir = join(snapDir, variant);
    if (!statSync(vDir).isDirectory()) continue;
    for (const f of readdirSync(vDir)) {
      if (!isVideoFile(f)) continue;
      const full = join(vDir, f);
      freed += statSync(full).size;
      rmSync(full, { force: true });
    }
  }
  return freed;
}

const snapshotsRoot = join(siteDir, 'snapshots');
mkdirSync(snapshotsRoot, { recursive: true });

if (addDir) {
  if (!snapshotId) {
    console.error('--snapshot-id is required when --add-snapshot is given');
    process.exit(1);
  }
  const src = resolve(addDir);
  const dest = join(snapshotsRoot, snapshotId);

  // When running a targeted screen capture, seed the new snapshot with the latest existing snapshot's
  // PNGs so unchanged screens stay available for side-by-side / slider comparison in the gallery.
  const prevId = carryForward
    ? readdirSync(snapshotsRoot)
        .filter((name) => name !== snapshotId && statSync(join(snapshotsRoot, name)).isDirectory())
        .sort()
        .reverse()[0]
    : null;

  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });

  const prevMetaPath = prevId ? join(snapshotsRoot, prevId, 'meta.json') : null;
  const prevMeta = prevMetaPath && existsSync(prevMetaPath) ? JSON.parse(readFileSync(prevMetaPath, 'utf8')) : null;
  const prevSourceLabel = prevMeta?.sha ? String(prevMeta.sha).slice(0, 7) : prevId;
  const prevCarried = prevMeta?.carriedForward && typeof prevMeta.carriedForward === 'object' ? prevMeta.carriedForward : {};
  const carriedForward = {};
  const freshVariants = new Set();
  const imageErrors = [];

  const copyVariantMedia = (fromRoot, { isCarry = false } = {}) => {
    if (!fromRoot || !existsSync(fromRoot)) return;
    for (const entry of readdirSync(fromRoot)) {
      const full = join(fromRoot, entry);
      if (!statSync(full).isDirectory()) continue;
      const items = readdirSync(full).filter(isMediaFile);
      if (items.length === 0) continue;
      if (!isCarry) freshVariants.add(entry);
      const vDest = join(dest, entry);
      mkdirSync(vDest, { recursive: true });
      for (const f of items) {
        const srcFile = join(full, f);
        if (!isCarry && f.endsWith('.png') && (validateImages || strictParity)) {
          const info = readPngInfo(srcFile);
          if (!info.valid) {
            imageErrors.push(
              `${entry}/${f}: invalid or tiny PNG (${info.width}x${info.height}, ${info.size} bytes)`,
            );
          }
        }
        cpSync(srcFile, join(vDest, f));
        if (f.endsWith('.png')) {
          const screenId = f.slice(0, -4);
          if (isCarry) {
            const origin = prevCarried[entry]?.[screenId] || prevSourceLabel;
            if (origin) {
              if (!carriedForward[entry]) carriedForward[entry] = {};
              carriedForward[entry][screenId] = origin;
            }
          } else if (carriedForward[entry]?.[screenId]) {
            delete carriedForward[entry][screenId];
            if (Object.keys(carriedForward[entry]).length === 0) delete carriedForward[entry];
          }
        }
      }
    }
  };

  if (prevId) copyVariantMedia(join(snapshotsRoot, prevId), { isCarry: true });
  copyVariantMedia(src, { isCarry: false });

  if (imageErrors.length > 0) {
    rmSync(dest, { recursive: true, force: true });
    console.error(`Screenshot image validation failed (${imageErrors.length} issue(s)):`);
    for (const msg of imageErrors) console.error(`  - ${msg}`);
    process.exit(1);
  }

  if (strictParity || requireAllVariants) {
    if (freshVariants.size === 0) {
      rmSync(dest, { recursive: true, force: true });
      console.error('Strict screenshot parity check failed: no variant directories with screenshots were captured.');
      process.exit(1);
    }
    if (requireAllVariants) {
      const missingVariants = catalog.variants.map((v) => v.id).filter((id) => !freshVariants.has(id));
      if (missingVariants.length > 0) {
        rmSync(dest, { recursive: true, force: true });
        console.error(`Strict screenshot parity check failed — missing entire variant(s): ${missingVariants.join(', ')}`);
        process.exit(1);
      }
    }
  }

  if (strictParity) {
    const missingMatrix = [];
    const variantMetaById = new Map(catalog.variants.map((v) => [v.id, v]));
    for (const variant of [...freshVariants].sort()) {
      const vMeta = variantMetaById.get(variant);
      const platform = vMeta?.platform || (variant.startsWith('web-') ? 'web' : variant.startsWith('android-jvm-') ? 'android-jvm' : 'other');
      const vDir = join(dest, variant);
      const captured = new Set(
        existsSync(vDir)
          ? readdirSync(vDir)
              .filter((f) => f.endsWith('.png'))
              .map((f) => f.slice(0, -4))
          : [],
      );
      const missingForVariant = [];
      for (const scr of catalog.screens) {
        if (scr.webOnly && platform !== 'web') continue;
        if (platform === 'android-jvm' && JVM_EXCLUDED_SCREENS.has(scr.id)) continue;
        if (!captured.has(scr.id)) missingForVariant.push(scr.id);
      }
      if (missingForVariant.length > 0) {
        missingMatrix.push({ variant, missing: missingForVariant });
      }
    }
    if (missingMatrix.length > 0) {
      rmSync(dest, { recursive: true, force: true });
      console.error('Strict screenshot parity check failed — missing expected screens:');
      for (const row of missingMatrix) {
        console.error(`  - ${row.variant}: missing ${row.missing.length} (${row.missing.join(', ')})`);
      }
      process.exit(1);
    }
  }

  const capturedScreens = screensArg
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const capturedVideos = videosArg
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  writeFileSync(
    join(dest, 'meta.json'),
    JSON.stringify(
      {
        id: snapshotId,
        timestamp: new Date().toISOString(),
        sha,
        ref,
        label,
        ...(capturedScreens.length > 0 ? { screens: capturedScreens } : {}),
        ...(capturedVideos.length > 0 ? { videos: capturedVideos } : {}),
        ...(Object.keys(carriedForward).length > 0 ? { carriedForward } : {}),
      },
      null,
      2,
    ),
  );
}

// Scan all snapshots sorted newest-first by id/timestamp.
let snapshotDirs = readdirSync(snapshotsRoot)
  .filter((name) => statSync(join(snapshotsRoot, name)).isDirectory())
  .sort()
  .reverse();

if (snapshotDirs.length > maxSnapshots) {
  for (const stale of snapshotDirs.slice(maxSnapshots)) {
    rmSync(join(snapshotsRoot, stale), { recursive: true, force: true });
  }
  snapshotDirs = snapshotDirs.slice(0, maxSnapshots);
}

// Keep video clips only on the newest N snapshots so the orphan branch stays lean.
for (const oldId of snapshotDirs.slice(maxVideoSnapshots)) {
  stripVideos(join(snapshotsRoot, oldId));
}

// Enforce total byte budget so the orphan `screenshots` branch stays under GitHub Pages (1 GB) and git push (2 GB) limits.
// Prune older snapshots' videos first (never stripping the newest snapshot's videos), then drop oldest snapshots down to 2.
let totalBytes = snapshotDirs.reduce((sum, id) => sum + dirBytes(join(snapshotsRoot, id)), 0);
if (maxTotalBytes > 0 && totalBytes > maxTotalBytes) {
  for (let i = snapshotDirs.length - 1; i >= 1 && totalBytes > maxTotalBytes; i--) {
    totalBytes -= stripVideos(join(snapshotsRoot, snapshotDirs[i]));
  }
  while (totalBytes > maxTotalBytes && snapshotDirs.length > minKeptSnapshots) {
    const oldest = snapshotDirs.pop();
    const oldDir = join(snapshotsRoot, oldest);
    totalBytes -= dirBytes(oldDir);
    rmSync(oldDir, { recursive: true, force: true });
  }
}

const snapshots = snapshotDirs.map((id) => {
  const dir = join(snapshotsRoot, id);
  const metaPath = join(dir, 'meta.json');
  const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : { id, timestamp: '' };
  const files = {};
  const dimensions = {};
  const videoFiles = {};
  for (const variant of readdirSync(dir).sort()) {
    const vDir = join(dir, variant);
    if (!statSync(vDir).isDirectory()) continue;
    const entries = readdirSync(vDir);
    const pngFiles = entries.filter((f) => f.endsWith('.png')).sort();
    const screens = pngFiles.map((f) => f.slice(0, -4));
    if (screens.length > 0) {
      files[variant] = screens;
      const vDims = {};
      for (const f of pngFiles) {
        const info = readPngInfo(join(vDir, f));
        if (info.width > 0 && info.height > 0) {
          vDims[f.slice(0, -4)] = [info.width, info.height];
        }
      }
      if (Object.keys(vDims).length > 0) dimensions[variant] = vDims;
    }
    const vids = entries
      .filter(isVideoFile)
      .sort()
      .map((f) => {
        const dot = f.lastIndexOf('.');
        return { id: f.slice(0, dot), ext: f.slice(dot + 1) };
      });
    if (vids.length > 0) videoFiles[variant] = vids;
  }
  const carriedForward =
    meta.carriedForward && typeof meta.carriedForward === 'object' && Object.keys(meta.carriedForward).length > 0
      ? meta.carriedForward
      : undefined;
  return {
    id,
    timestamp: meta.timestamp || '',
    sha: meta.sha || '',
    ref: meta.ref || '',
    label: meta.label || '',
    files,
    ...(Object.keys(dimensions).length > 0 ? { dimensions } : {}),
    ...(carriedForward ? { carriedForward } : {}),
    videoFiles,
  };
});

function inferFormFactor(vid) {
  if (/desktop|macos/i.test(vid)) return 'desktop';
  if (/tablet|ipad/i.test(vid)) return 'tablet';
  return 'mobile';
}

// Include any extra variants discovered on disk that aren't yet listed in screens.json.
const knownVariantIds = new Set(catalog.variants.map((v) => v.id));
const variants = catalog.variants.map((v) => ({
  ...v,
  formFactor: v.formFactor || inferFormFactor(v.id),
}));
for (const snap of snapshots) {
  for (const vid of Object.keys(snap.files)) {
    if (!knownVariantIds.has(vid)) {
      knownVariantIds.add(vid);
      const theme = vid.endsWith('-dark') ? 'dark' : 'light';
      variants.push({
        id: vid,
        platform: vid.split('-')[0] || 'other',
        formFactor: inferFormFactor(vid),
        label: vid,
        size: '',
        theme,
      });
    }
  }
}

const manifest = {
  generatedAt: new Date().toISOString(),
  screens: catalog.screens,
  videos: catalog.videos || [],
  variants,
  snapshots,
};

writeFileSync(join(siteDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

const embeddedJson = JSON.stringify(manifest).replace(/</g, '\\u003c');
const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Notes App — Cross-Platform Screenshot Gallery</title>
  <style>
    :root {
      --bg: #f5f2ea; --surface: #fffefb; --sunken: #e8e3d8; --line: #d6cfc1;
      --text: #22262a; --muted: #5f6563; --accent: #1f5c57; --accent-soft: #c6e1d7;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #111312; --surface: #1a1e1d; --sunken: #242a28; --line: #2d3431;
        --text: #f0eee9; --muted: #a1aba7; --accent: #5db5a6; --accent-soft: #1c3833;
      }
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); }
    header { position: sticky; top: 0; z-index: 30; background: var(--surface); border-bottom: 1px solid var(--line); padding: 10px 20px; display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    header h1 { margin: 0; font-size: 17px; font-weight: 700; margin-right: 4px; }
    .summary-badge { font-size: 12px; color: var(--muted); background: var(--sunken); padding: 3px 9px; border-radius: 999px; }
    .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; flex: 1; }
    select, input[type="search"], button { font: inherit; font-size: 13px; padding: 5px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); color: var(--text); }
    button { cursor: pointer; }
    button.active { background: var(--accent); color: #fff; border-color: var(--accent); }
    .seg { display: inline-flex; border-radius: 8px; overflow: hidden; border: 1px solid var(--line); background: var(--bg); }
    .seg button { border: 0; border-right: 1px solid var(--line); border-radius: 0; padding: 5px 10px; background: transparent; }
    .seg button:last-child { border-right: 0; }
    .seg button.active { background: var(--accent); color: #fff; }
    .toolbar-row { padding: 8px 20px; border-bottom: 1px solid var(--line); background: var(--surface); display: flex; flex-wrap: wrap; gap: 8px 14px; align-items: center; font-size: 13px; }
    .filter-group { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .filter-label { font-size: 12px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; }
    .pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--line); background: var(--bg); cursor: pointer; user-select: none; font-size: 12px; }
    .pill input { margin: 0; }
    .pill.active { background: var(--accent); color: #fff; border-color: var(--accent); }
    .pill-muted { color: var(--muted); }
    main { padding: 20px; display: flex; flex-direction: column; gap: 24px; }
    .screen-section { border: 1px solid var(--line); border-radius: 14px; background: var(--surface); overflow: hidden; scroll-margin-top: 112px; content-visibility: auto; contain-intrinsic-size: auto 600px; }
    .screen-head { padding: 10px 16px; border-bottom: 1px solid var(--line); display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; background: var(--sunken); }
    .screen-head-title { display: flex; flex-direction: column; gap: 3px; }
    .screen-head h2 { margin: 0; font-size: 15px; display: flex; align-items: center; gap: 8px; }
    .screen-desc { margin: 0; font-size: 13px; color: var(--muted); line-height: 1.4; }
    .parity-spec { padding: 10px 16px; border-bottom: 1px solid var(--line); background: color-mix(in srgb, var(--accent-soft) 24%, var(--surface)); font-size: 12.5px; line-height: 1.45; display: flex; flex-direction: column; gap: 6px; }
    .parity-spec__row { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; }
    .parity-spec__label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--accent); flex: none; }
    .parity-spec__text { color: var(--text); }
    .parity-spec__list { margin: 2px 0 0 18px; padding: 0; color: var(--muted); display: flex; flex-direction: column; gap: 2px; }
    .parity-spec__equal { font-size: 11.5px; color: var(--muted); font-style: italic; }
    body.hide-parity .parity-spec { display: none; }
    .anchor-link { color: var(--muted); text-decoration: none; font-size: 13px; opacity: 0.6; }
    .anchor-link:hover { opacity: 1; color: var(--accent); }
    .screen-head span { font-size: 12px; color: var(--muted); }
    body.demo-mode .qa-only { display: none !important; }
    .demo-hero { padding: 18px 20px; border-bottom: 1px solid var(--line); background: linear-gradient(135deg, var(--surface), var(--sunken)); display: none; }
    body.demo-mode .demo-hero { display: block; }
    .demo-hero h2 { margin: 0 0 4px; font-size: 20px; }
    .demo-hero p { margin: 0; font-size: 14px; color: var(--muted); }
    .tag-fullpage { font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); }
    .tag-video { font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 999px; background: var(--accent); color: #fff; }
    .tag-coverage { font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 999px; background: var(--bg); color: var(--muted); border: 1px solid var(--line); }
    .tag-coverage--gap { background: #fef3c7; color: #92400e; border-color: #f59e0b; }
    .stale-badge { font-size: 10.5px; font-weight: 600; padding: 1px 6px; border-radius: 999px; background: #fef3c7; color: #92400e; border: 1px solid #f59e0b; white-space: nowrap; }
    @media (prefers-color-scheme: dark) {
      .tag-coverage--gap, .stale-badge { background: #3b2a0a; color: #fcd34d; border-color: #b45309; }
    }
    .video-wrap { background: #000; display: flex; align-items: center; justify-content: center; }
    .video-wrap video { display: block; width: 100%; max-height: 540px; object-fit: contain; }
    .sync-btn { font-size: 12px; padding: 4px 10px; border-radius: 999px; }
    .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 16px; padding: 16px; align-items: start; }
    .cards.wide { grid-template-columns: repeat(auto-fill, minmax(420px, 1fr)); }
    .card { border: 1px solid var(--line); border-radius: 10px; overflow: hidden; background: var(--bg); display: flex; flex-direction: column; }
    .card-meta { padding: 8px 10px; font-size: 12px; display: flex; justify-content: space-between; align-items: center; gap: 8px; border-bottom: 1px solid var(--line); background: var(--surface); }
    .card-meta strong { font-weight: 600; }
    .card-meta small { color: var(--muted); }
    .shot-wrap { position: relative; background: repeating-conic-gradient(var(--sunken) 0% 25%, transparent 0% 50%) 50% / 16px 16px; cursor: zoom-in; }
    .shot-wrap img { display: block; width: 100%; height: auto; max-height: 540px; object-fit: contain; }
    .shot-wrap.scrollable { max-height: 600px; overflow-y: auto; overflow-x: hidden; }
    .shot-wrap.scrollable img { max-height: none; object-fit: initial; }
    .scroll-hint { position: sticky; bottom: 8px; float: right; margin-right: 8px; margin-top: -28px; pointer-events: none; font-size: 11px; font-weight: 600; background: rgba(0,0,0,0.68); color: #fff; padding: 2px 8px; border-radius: 999px; }
    .missing { padding: 36px 12px; text-align: center; color: var(--muted); font-size: 12px; }
    .compare-box { position: relative; user-select: none; overflow: hidden; }
    .compare-box img.base { display: block; width: 100%; height: auto; }
    .compare-box .overlay { position: absolute; inset: 0; overflow: hidden; }
    .compare-box .overlay img { display: block; width: 100%; height: 100%; object-fit: contain; }
    .compare-box input[type="range"] { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: ew-resize; margin: 0; }
    .compare-divider { position: absolute; top: 0; bottom: 0; width: 2px; background: var(--accent); pointer-events: none; }
    .compare-labels { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); padding: 4px 8px; border-top: 1px solid var(--line); background: var(--surface); }
    .lightbox { position: fixed; inset: 0; z-index: 100; background: rgba(0, 0, 0, 0.88); display: none; flex-direction: column; align-items: center; justify-content: center; padding: 16px; }
    .lightbox.open { display: flex; }
    .lightbox-stage { flex: 1; width: 100%; display: flex; align-items: center; justify-content: center; overflow: auto; }
    .lightbox-stage.scroll-mode { align-items: flex-start; }
    .lightbox img { max-width: 94vw; max-height: 84vh; border-radius: 8px; box-shadow: 0 12px 48px rgba(0,0,0,0.5); }
    .lightbox-stage.scroll-mode img { max-height: none; max-width: min(920px, 94vw); width: auto; height: auto; }
    .lightbox-bar { color: #fff; margin-top: 10px; display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: center; font-size: 13px; }
    .lightbox-bar button { background: rgba(255,255,255,0.14); color: #fff; border-color: rgba(255,255,255,0.28); }
    .lightbox-bar button.active { background: var(--accent); border-color: var(--accent); }
    .empty { padding: 60px 20px; text-align: center; color: var(--muted); }
  </style>
</head>
<body>
  <header>
    <h1>Notes Showcase</h1>
    <div class="seg" id="modeBtns" title="Switch between QA multi-device grid and clean Feature Demo presentation">
      <button data-mode="qa" class="active">QA Grid</button>
      <button data-mode="demo">Feature Demo</button>
    </div>
    <span class="summary-badge" id="summaryBadge"></span>
    <div class="controls">
      <label class="qa-only">Snapshot <select id="snapA"></select></label>
      <label class="qa-only">Compare vs <select id="snapB"></select></label>
      <div class="seg" id="themeBtns">
        <button data-theme="both" class="active">Light + Dark</button>
        <button data-theme="light">Light</button>
        <button data-theme="dark">Dark</button>
      </div>
      <button id="parityToggleBtn" title="Show or hide cross-platform expectations and intentional differences on every comparison">Parity notes</button>
      <button id="gapsOnlyBtn" class="qa-only" title="Show only screens missing on a visible variant or carrying forward stale images">Parity gaps only</button>
      <input id="searchInput" type="search" placeholder="Filter features, screens & parity notes…" />
    </div>
  </header>
  <div class="demo-hero">
    <h2>Notes App — Cross-Platform Feature Showcase</h2>
    <p>Live auto-captured screenshots and interaction flow videos across Web, Android, iOS, iPadOS, and macOS. Click any feature's <strong>#</strong> link to share directly.</p>
  </div>
  <div class="toolbar-row" id="quickFilterBar">
    <div class="filter-group">
      <span class="filter-label">Size</span>
      <div class="seg" id="sizeBtns">
        <button data-size="all" class="active">All</button>
        <button data-size="mobile">Mobile</button>
        <button data-size="tablet">Tablet</button>
        <button data-size="desktop">Desktop</button>
      </div>
    </div>
    <div class="filter-group">
      <span class="filter-label">Platform</span>
      <div class="seg" id="platformBtns">
        <button data-platform="all" class="active">All</button>
        <button data-platform="web">Web</button>
        <button data-platform="android-emu">Android Emu</button>
        <button data-platform="android-jvm">Android JVM</button>
        <button data-platform="apple">Apple</button>
      </div>
    </div>
    <div class="filter-group" id="groupBar"></div>
    <button class="pill pill-muted" id="resetFiltersBtn" style="display:none">Reset filters</button>
  </div>
  <div class="toolbar-row qa-only" id="variantBar"></div>
  <main id="gallery"></main>
  <div class="lightbox" id="lightbox">
    <div class="lightbox-stage" id="lbStage">
      <img id="lbImg" alt="" />
    </div>
    <div class="lightbox-bar">
      <span id="lbCaption"></span>
      <button id="lbToggleMode">Full width (scroll)</button>
      <button id="lbClose">Close (Esc)</button>
    </div>
  </div>
  <script>
    window.__MANIFEST__ = ${embeddedJson};
    const initialMode = new URLSearchParams(location.search).get('mode') === 'demo' ? 'demo' : 'qa';
    const state = {
      mode: initialMode,
      snapA: '',
      snapB: '',
      theme: initialMode === 'demo' ? 'light' : 'both',
      showParity: initialMode !== 'demo',
      gapsOnly: false,
      formFactor: 'all',
      platform: 'all',
      group: 'all',
      query: '',
      disabledDevices: new Set(),
      lbScrollMode: false,
    };
    // Representative devices shown in Feature Demo mode (android-jvm-phone is used only as a fallback when no emulator phone exists).
    const DEMO_PREFERRED_BASES = new Set(['web-desktop', 'macos-desktop', 'ios-iphone', 'android-emu-phone', 'android-jvm-phone']);
    const DEMO_TABLET_BASES = new Set(['web-tablet', 'ipados-ipad', 'android-emu-tablet', 'android-jvm-tablet']);
    const JVM_EXCLUDED_SCREENS = new Set(['map', 'feature-place-picker']);
    const manifest = window.__MANIFEST__;

    function isExpectedOnVariant(scr, v) {
      if (scr.webOnly && v.platform !== 'web') return false;
      if (v.platform === 'android-jvm' && JVM_EXCLUDED_SCREENS.has(scr.id)) return false;
      return true;
    }

    /** Applies the lightbox's fit/scroll mode to its stage and toggle button. */
    function syncLbMode() {
      const lbStage = document.getElementById('lbStage');
      const lbToggle = document.getElementById('lbToggleMode');
      lbStage.classList.toggle('scroll-mode', state.lbScrollMode);
      lbToggle.classList.toggle('active', state.lbScrollMode);
      lbToggle.textContent = state.lbScrollMode ? 'Fit to screen' : 'Full width (scroll)';
    }

    function esc(value) {
      return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function snapLabel(s) {
      const parts = [s.id];
      if (s.label) parts.push('(' + s.label + ')');
      if (s.sha) parts.push(s.sha.slice(0, 7));
      return parts.join(' ');
    }

    function deviceBase(v) {
      return v.id.replace(/-(light|dark)$/, '');
    }

    function activeVariantsForSnap(snap) {
      const present = new Set([...Object.keys(snap?.files || {}), ...Object.keys(snap?.videoFiles || {})]);
      return manifest.variants.filter((v) => present.has(v.id));
    }

    function matchesQuickFilters(v) {
      if (state.formFactor !== 'all' && v.formFactor !== state.formFactor) return false;
      if (state.platform !== 'all' && v.platform !== state.platform) return false;
      return true;
    }

    function matchesQuery(item, group) {
      if (!state.query) return true;
      return (
        item.title.toLowerCase().includes(state.query) ||
        item.id.toLowerCase().includes(state.query) ||
        group.toLowerCase().includes(state.query) ||
        (item.description || '').toLowerCase().includes(state.query) ||
        // Parity text only counts while it's visible, so every hit shows where it matched.
        (state.showParity && (item.expected || '').toLowerCase().includes(state.query)) ||
        (state.showParity && Array.isArray(item.differences) && item.differences.some((d) => d.toLowerCase().includes(state.query)))
      );
    }

    function renderParitySpec(item) {
      const diffs = Array.isArray(item.differences) ? item.differences : [];
      if (!item.expected && diffs.length === 0) return null;
      const box = document.createElement('div');
      box.className = 'parity-spec';
      let markup = '';
      if (item.expected) {
        markup += '<div class="parity-spec__row"><span class="parity-spec__label">Expected on all platforms</span><span class="parity-spec__text">' + esc(item.expected) + '</span></div>';
      }
      if (diffs.length > 0) {
        markup += '<div><span class="parity-spec__label">Intentional platform differences</span><ul class="parity-spec__list">' +
          diffs.map((d) => '<li>' + esc(d) + '</li>').join('') +
          '</ul></div>';
      } else {
        markup += '<div class="parity-spec__equal">Full 1:1 cross-platform parity expected (no intentional platform-specific differences).</div>';
      }
      box.innerHTML = markup;
      return box;
    }

    function syncModeUI() {
      document.body.classList.toggle('demo-mode', state.mode === 'demo');
      document.body.classList.toggle('hide-parity', !state.showParity);
      document.querySelectorAll('#modeBtns button').forEach((b) => b.classList.toggle('active', b.dataset.mode === state.mode));
      document.querySelectorAll('#themeBtns button').forEach((b) => b.classList.toggle('active', b.dataset.theme === state.theme));
      const parityBtn = document.getElementById('parityToggleBtn');
      parityBtn.classList.toggle('active', state.showParity);
      parityBtn.setAttribute('aria-pressed', String(state.showParity));
      const gapsBtn = document.getElementById('gapsOnlyBtn');
      if (gapsBtn) {
        gapsBtn.classList.toggle('active', state.gapsOnly);
        gapsBtn.setAttribute('aria-pressed', String(state.gapsOnly));
      }
    }

    function syncResetButton() {
      const hasFilters =
        state.disabledDevices.size > 0 ||
        state.formFactor !== 'all' ||
        state.platform !== 'all' ||
        state.group !== 'all' ||
        (state.mode !== 'demo' && state.gapsOnly) ||
        Boolean(state.query);
      const btn = document.getElementById('resetFiltersBtn');
      if (btn) btn.style.display = hasFilters ? '' : 'none';
    }

    function init() {
      const selA = document.getElementById('snapA');
      const selB = document.getElementById('snapB');
      selA.innerHTML = '';
      selB.innerHTML = '<option value="">None (cross-platform grid)</option>';
      for (const s of manifest.snapshots) {
        const o1 = document.createElement('option');
        o1.value = s.id; o1.textContent = snapLabel(s); selA.appendChild(o1);
        const o2 = document.createElement('option');
        o2.value = s.id; o2.textContent = snapLabel(s); selB.appendChild(o2);
      }
      state.snapA = manifest.snapshots[0]?.id || '';
      selA.value = state.snapA;

      selA.onchange = () => { state.snapA = selA.value; renderGroupBar(); renderVariantBar(); render(); };
      selB.onchange = () => { state.snapB = selB.value; render(); };
      let searchTimer = null;
      document.getElementById('searchInput').oninput = (e) => {
        const next = e.target.value.trim().toLowerCase();
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          state.query = next;
          syncResetButton();
          render();
        }, 150);
      };

      document.querySelectorAll('#themeBtns button').forEach((btn) => {
        btn.onclick = () => {
          if (state.theme === btn.dataset.theme) return;
          state.theme = btn.dataset.theme;
          document.querySelectorAll('#themeBtns button').forEach((b) => b.classList.toggle('active', b === btn));
          renderGroupBar();
          render();
        };
      });

      document.querySelectorAll('#sizeBtns button').forEach((btn) => {
        btn.onclick = () => {
          if (state.formFactor === btn.dataset.size) return;
          state.formFactor = btn.dataset.size;
          document.querySelectorAll('#sizeBtns button').forEach((b) => b.classList.toggle('active', b === btn));
          renderVariantBar();
          render();
        };
      });

      document.querySelectorAll('#platformBtns button').forEach((btn) => {
        btn.onclick = () => {
          if (state.platform === btn.dataset.platform) return;
          state.platform = btn.dataset.platform;
          document.querySelectorAll('#platformBtns button').forEach((b) => b.classList.toggle('active', b === btn));
          renderVariantBar();
          render();
        };
      });

      document.getElementById('resetFiltersBtn').onclick = () => {
        clearTimeout(searchTimer);
        state.formFactor = 'all';
        state.platform = 'all';
        state.group = 'all';
        state.gapsOnly = false;
        state.query = '';
        state.disabledDevices.clear();
        document.getElementById('searchInput').value = '';
        document.querySelectorAll('#sizeBtns button').forEach((b) => b.classList.toggle('active', b.dataset.size === 'all'));
        document.querySelectorAll('#platformBtns button').forEach((b) => b.classList.toggle('active', b.dataset.platform === 'all'));
        syncModeUI();
        renderGroupBar();
        renderVariantBar();
        render();
      };

      const lb = document.getElementById('lightbox');
      const lbStage = document.getElementById('lbStage');
      document.getElementById('lbToggleMode').onclick = () => { state.lbScrollMode = !state.lbScrollMode; syncLbMode(); };
      document.getElementById('lbClose').onclick = () => lb.classList.remove('open');
      lb.onclick = (e) => { if (e.target === lb || e.target === lbStage) lb.classList.remove('open'); };
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') lb.classList.remove('open'); });

      const applyMode = (mode) => {
        if (state.mode === mode) return;
        state.mode = mode;
        state.showParity = mode !== 'demo';
        if (mode === 'demo' && state.theme === 'both') {
          state.theme = 'light';
        }
        syncModeUI();
        renderGroupBar();
        renderVariantBar();
        render();
      };
      document.querySelectorAll('#modeBtns button').forEach((btn) => {
        btn.onclick = () => applyMode(btn.dataset.mode);
      });
      document.getElementById('parityToggleBtn').onclick = () => {
        state.showParity = !state.showParity;
        syncModeUI();
        // Search results depend on whether parity text is visible.
        if (state.query) render();
      };
      document.getElementById('gapsOnlyBtn').onclick = () => {
        state.gapsOnly = !state.gapsOnly;
        syncModeUI();
        render();
      };
      syncModeUI();

      renderGroupBar();
      renderVariantBar();
      render();
      if (location.hash) {
        try {
          const target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch {}
      }
    }

    function renderGroupBar() {
      const bar = document.getElementById('groupBar');
      const snap = manifest.snapshots.find((s) => s.id === state.snapA);
      const hasVideos = Boolean(
        snap &&
          snap.videoFiles &&
          manifest.variants.some(
            (v) => (state.theme === 'both' || v.theme === state.theme) && (snap.videoFiles[v.id] || []).length > 0,
          ),
      );
      const screenGroups = Array.from(new Set(manifest.screens.map((s) => s.group)));
      const videoGroups = hasVideos ? Array.from(new Set((manifest.videos || []).map((v) => v.group || 'Flows'))) : [];
      const groups = ['all', ...screenGroups, ...videoGroups.filter((g) => !screenGroups.includes(g))];
      if (!groups.includes(state.group)) state.group = 'all';
      bar.innerHTML = '<span class="filter-label">Section</span>';
      for (const g of groups) {
        const btn = document.createElement('button');
        btn.className = 'pill' + (state.group === g ? ' active' : '');
        btn.textContent = g === 'all' ? 'All' : g;
        btn.onclick = () => {
          if (state.group === g) return;
          state.group = g;
          renderGroupBar();
          render();
        };
        bar.appendChild(btn);
      }
    }

    function renderVariantBar() {
      const bar = document.getElementById('variantBar');
      const snap = manifest.snapshots.find((s) => s.id === state.snapA);
      const present = activeVariantsForSnap(snap).filter(matchesQuickFilters);
      const grouped = new Map();
      for (const v of present) {
        const base = deviceBase(v);
        if (!grouped.has(base)) grouped.set(base, { label: v.label, size: v.size, formFactor: v.formFactor });
      }
      bar.innerHTML = '<span class="filter-label">Devices</span>';
      for (const [base, info] of grouped) {
        const lbl = document.createElement('label');
        lbl.className = 'pill';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !state.disabledDevices.has(base);
        cb.onchange = () => {
          if (cb.checked) state.disabledDevices.delete(base);
          else state.disabledDevices.add(base);
          syncResetButton();
          render();
        };
        lbl.appendChild(cb);
        lbl.appendChild(document.createTextNode(info.size ? info.label + ' (' + info.size + ')' : info.label));
        bar.appendChild(lbl);
      }
      syncResetButton();
    }

    function openLightbox(src, caption, preferScroll) {
      document.getElementById('lbImg').src = src;
      document.getElementById('lbCaption').textContent = caption;
      state.lbScrollMode = Boolean(preferScroll);
      syncLbMode();
      document.getElementById('lbStage').scrollTop = 0;
      document.getElementById('lightbox').classList.add('open');
    }

    function render() {
      const root = document.getElementById('gallery');
      root.innerHTML = '';
      syncResetButton();
      const snapA = manifest.snapshots.find((s) => s.id === state.snapA);
      if (!snapA) {
        root.innerHTML = '<div class="empty">No screenshots captured yet. Run the Screenshots GitHub Actions workflow.</div>';
        document.getElementById('summaryBadge').textContent = '0 snapshots';
        return;
      }
      const snapB = state.mode === 'demo' ? null : (state.snapB ? manifest.snapshots.find((s) => s.id === state.snapB) : null);
      const hasMediaFor = (v) =>
        Boolean(
          (snapA.files[v.id] && snapA.files[v.id].length) ||
            (snapA.videoFiles && snapA.videoFiles[v.id] && snapA.videoFiles[v.id].length) ||
            (snapB && snapB.files[v.id] && snapB.files[v.id].length),
        );
      const hasMatchingEmu = (prefix) =>
        manifest.variants.some(
          (v) =>
            v.id.startsWith(prefix) &&
            matchesQuickFilters(v) &&
            (state.theme === 'both' || v.theme === state.theme) &&
            hasMediaFor(v),
        );
      const hasEmuPhone = state.platform !== 'android-jvm' && hasMatchingEmu('android-emu-phone-');
      const hasEmuTablet = state.platform !== 'android-jvm' && hasMatchingEmu('android-emu-tablet-');
      const demoBases = state.formFactor === 'tablet' ? DEMO_TABLET_BASES : DEMO_PREFERRED_BASES;

      const variants = manifest.variants.filter((v) => {
        if (!matchesQuickFilters(v)) return false;
        if (state.theme !== 'both' && v.theme !== state.theme) return false;
        if (!hasMediaFor(v)) return false;
        if (state.mode === 'demo') {
          const base = deviceBase(v);
          if (base === 'android-jvm-phone' && hasEmuPhone) return false;
          if (base === 'android-jvm-tablet' && hasEmuTablet) return false;
          return demoBases.has(base);
        }
        return !state.disabledDevices.has(deviceBase(v));
      });

      const filesASets = new Map(variants.map((v) => [v.id, new Set(snapA.files[v.id] || [])]));
      const filesBSets = snapB ? new Map(variants.map((v) => [v.id, new Set(snapB.files[v.id] || [])])) : null;
      const videoMaps = new Map(
        variants.map((v) => [v.id, new Map(((snapA.videoFiles && snapA.videoFiles[v.id]) || []).map((f) => [f.id, f]))]),
      );

      const visibleScreens = manifest.screens.filter((scr) => {
        if (state.group !== 'all' && scr.group !== state.group) return false;
        if (!matchesQuery(scr, scr.group)) return false;
        if (state.gapsOnly && state.mode !== 'demo') {
          const expectedVars = variants.filter((v) => isExpectedOnVariant(scr, v));
          const hasGap = expectedVars.some((v) => !filesASets.get(v.id)?.has(scr.id) || Boolean(snapA.carriedForward?.[v.id]?.[scr.id]));
          if (!hasGap) return false;
        }
        return true;
      });

      const visibleVideos = (state.gapsOnly && state.mode !== 'demo')
        ? []
        : (manifest.videos || []).filter((flow) => {
            const g = flow.group || 'Flows';
            if (state.group !== 'all' && g !== state.group) return false;
            if (!matchesQuery(flow, g)) return false;
            return variants.some((v) => videoMaps.get(v.id)?.has(flow.id));
          });

      document.getElementById('summaryBadge').textContent =
        visibleScreens.length + ' screens' +
        (visibleVideos.length ? ' · ' + visibleVideos.length + ' videos' : '') +
        ' · ' + variants.length + ' variant' + (variants.length === 1 ? '' : 's');

      if (variants.length === 0) {
        root.innerHTML = '<div class="empty">No variants match the active Size / Platform / Device filters.</div>';
        return;
      }
      if (visibleScreens.length === 0 && visibleVideos.length === 0) {
        root.innerHTML = '<div class="empty">No screens or videos match the active Section / Search filter.</div>';
        return;
      }

      const wideCards = state.formFactor === 'desktop';
      const frag = document.createDocumentFragment();

      for (const flow of visibleVideos) {
        const flowVariants = variants.filter((v) => videoMaps.get(v.id)?.has(flow.id));
        if (flowVariants.length === 0) continue;
        const sec = document.createElement('section');
        sec.className = 'screen-section';
        sec.id = flow.id;
        const head = document.createElement('div');
        head.className = 'screen-head';
        const descHtml = flow.description ? '<p class="screen-desc">' + esc(flow.description) + '</p>' : '';
        head.innerHTML =
          '<div class="screen-head-title"><h2>' +
          esc(flow.title) +
          '<span class="tag-video">Video</span><a class="anchor-link" href="#' +
          esc(encodeURIComponent(flow.id)) +
          '" title="Link to this flow">#</a></h2>' +
          descHtml +
          '</div>';
        const right = document.createElement('div');
        right.style.cssText = 'display:flex;align-items:center;gap:10px;';
        const syncBtn = document.createElement('button');
        syncBtn.className = 'sync-btn';
        syncBtn.textContent = '▶ Play all in sync';
        const metaSpan = document.createElement('span');
        metaSpan.textContent = (flow.group || 'Flows') + ' · ' + flow.id;
        right.appendChild(syncBtn);
        right.appendChild(metaSpan);
        head.appendChild(right);
        sec.appendChild(head);
        const flowSpec = renderParitySpec(flow);
        if (flowSpec) sec.appendChild(flowSpec);

        const grid = document.createElement('div');
        grid.className = 'cards' + (wideCards ? ' wide' : '');
        const videoEls = [];
        for (const v of flowVariants) {
          const entry = videoMaps.get(v.id)?.get(flow.id);
          if (!entry) continue;
          const card = document.createElement('div');
          card.className = 'card';
          card.innerHTML = '<div class="card-meta"><strong>' + esc(v.label) + '</strong><small>' + esc(v.size) + '</small></div>';
          const wrap = document.createElement('div');
          wrap.className = 'video-wrap';
          const vid = document.createElement('video');
          vid.controls = true;
          vid.loop = true;
          vid.muted = true;
          vid.playsInline = true;
          // Avoid 50+ eager Range requests on initial load; browsers load frames on play or seek.
          vid.preload = 'none';
          vid.src = 'snapshots/' + encodeURIComponent(snapA.id) + '/' + encodeURIComponent(v.id) + '/' + encodeURIComponent(entry.id + '.' + entry.ext);
          videoEls.push(vid);
          wrap.appendChild(vid);
          card.appendChild(wrap);
          grid.appendChild(card);
        }
        let playingAll = false;
        syncBtn.onclick = () => {
          playingAll = !playingAll;
          syncBtn.textContent = playingAll ? '⏸ Pause all' : '▶ Play all in sync';
          for (const el of videoEls) {
            if (playingAll) {
              el.currentTime = 0;
              el.play().catch(() => {});
            } else {
              el.pause();
            }
          }
        };
        sec.appendChild(grid);
        frag.appendChild(sec);
      }

      for (const scr of visibleScreens) {
        const sec = document.createElement('section');
        sec.className = 'screen-section';
        sec.id = scr.id;
        const expectedVariants = variants.filter((v) => isExpectedOnVariant(scr, v));
        const capturedCount = expectedVariants.filter((v) => filesASets.get(v.id)?.has(scr.id)).length;
        const staleCount = expectedVariants.filter((v) => Boolean(snapA.carriedForward?.[v.id]?.[scr.id])).length;
        const hasCoverageGap = capturedCount < expectedVariants.length || staleCount > 0;
        const covLabel =
          capturedCount + '/' + expectedVariants.length + (staleCount > 0 ? ' · ' + staleCount + ' stale' : '');
        const covBadge =
          '<span class="tag-coverage qa-only' + (hasCoverageGap ? ' tag-coverage--gap' : '') + '">' + esc(covLabel) + '</span>';
        const badge = scr.fullPage ? '<span class="tag-fullpage">Full page</span>' : '';
        const descHtml = scr.description ? '<p class="screen-desc">' + esc(scr.description) + '</p>' : '';
        sec.innerHTML =
          '<div class="screen-head"><div class="screen-head-title"><h2>' +
          esc(scr.title) +
          badge +
          covBadge +
          '<a class="anchor-link" href="#' +
          esc(encodeURIComponent(scr.id)) +
          '" title="Link to this feature">#</a></h2>' +
          descHtml +
          '</div><span>' +
          esc(scr.group) +
          ' · ' +
          esc(scr.id) +
          '</span></div>';
        const scrSpec = renderParitySpec(scr);
        if (scrSpec) sec.appendChild(scrSpec);
        const grid = document.createElement('div');
        grid.className = 'cards' + (wideCards ? ' wide' : '');

        for (const v of variants) {
          const card = document.createElement('div');
          card.className = 'card';
          const staleOrigin = snapA.carriedForward?.[v.id]?.[scr.id] || '';
          const dims = snapA.dimensions?.[v.id]?.[scr.id];
          const dimText = Array.isArray(dims) && dims.length === 2 ? dims[0] + '×' + dims[1] : v.size;
          const staleBadge = staleOrigin
            ? '<span class="stale-badge qa-only" title="Carried forward from snapshot ' + esc(staleOrigin) + '">Stale · ' + esc(staleOrigin) + '</span>'
            : '';
          card.innerHTML =
            '<div class="card-meta"><strong>' +
            esc(v.label) +
            ' · ' +
            esc(v.theme) +
            '</strong><span style="display:inline-flex;align-items:center;gap:6px">' +
            staleBadge +
            '<small>' +
            esc(dimText) +
            '</small></span></div>';
          const hasA = Boolean(filesASets.get(v.id)?.has(scr.id));
          const hasB = Boolean(filesBSets?.get(v.id)?.has(scr.id));
          const srcA = 'snapshots/' + encodeURIComponent(snapA.id) + '/' + encodeURIComponent(v.id) + '/' + encodeURIComponent(scr.id + '.png');
          const srcB = snapB ? 'snapshots/' + encodeURIComponent(snapB.id) + '/' + encodeURIComponent(v.id) + '/' + encodeURIComponent(scr.id + '.png') : '';

          if (snapB && hasA && hasB) {
            const box = document.createElement('div');
            box.className = 'compare-box';
            box.innerHTML =
              '<img class="base" loading="lazy" src="' + esc(srcA) + '" alt="' + esc(scr.title) + '" />' +
              '<div class="overlay" style="clip-path: inset(0 50% 0 0)"><img loading="lazy" src="' + esc(srcB) + '" alt="" /></div>' +
              '<div class="compare-divider" style="left:50%"></div>' +
              '<input type="range" min="0" max="100" value="50" aria-label="Compare slider" />';
            const slider = box.querySelector('input');
            const ov = box.querySelector('.overlay');
            const div = box.querySelector('.compare-divider');
            slider.oninput = () => {
              const pct = Number(slider.value);
              ov.style.clipPath = 'inset(0 ' + (100 - pct) + '% 0 0)';
              div.style.left = pct + '%';
            };
            card.appendChild(box);
            const lbl = document.createElement('div');
            lbl.className = 'compare-labels';
            lbl.innerHTML = '<span>← ' + esc(snapB.id) + '</span><span>' + esc(snapA.id) + ' →</span>';
            card.appendChild(lbl);
          } else if (hasA) {
            const wrap = document.createElement('div');
            wrap.className = 'shot-wrap' + (scr.fullPage ? ' scrollable' : '');
            const img = document.createElement('img');
            img.loading = 'lazy';
            img.src = srcA;
            img.alt = scr.title + ' — ' + v.label + ' ' + v.theme;
            img.onload = () => {
              const isTall = img.naturalHeight > img.naturalWidth * 2.25;
              if (isTall || (scr.fullPage && img.naturalHeight > img.naturalWidth * 1.35)) {
                wrap.classList.add('scrollable');
                if (!wrap.querySelector('.scroll-hint')) {
                  const hint = document.createElement('span');
                  hint.className = 'scroll-hint';
                  hint.textContent = '↕ Scroll · Click to zoom';
                  wrap.appendChild(hint);
                }
              }
            };
            wrap.onclick = () => {
              const preferScroll = wrap.classList.contains('scrollable') && img.naturalHeight > img.naturalWidth * 1.5;
              openLightbox(srcA, scr.title + ' · ' + v.label + ' (' + v.theme + ') · ' + snapA.id, preferScroll);
            };
            wrap.appendChild(img);
            card.appendChild(wrap);
          } else {
            const miss = document.createElement('div');
            miss.className = 'missing';
            miss.textContent = 'Not captured for this variant';
            card.appendChild(miss);
          }
          grid.appendChild(card);
        }
        sec.appendChild(grid);
        frag.appendChild(sec);
      }
      root.appendChild(frag);
    }

    init();
  </script>
</body>
</html>
`;

writeFileSync(join(siteDir, 'index.html'), html);
console.log(
  `Built screenshot gallery at ${siteDir} (${snapshots.length} snapshot(s), ${(totalBytes / (1024 * 1024)).toFixed(1)} MB)`,
);
