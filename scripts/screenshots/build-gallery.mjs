#!/usr/bin/env node
/**
 * Builds a static, self-contained HTML screenshot comparison gallery (`index.html` + `manifest.json`).
 *
 * Works both hosted (GitHub Pages / `screenshots` branch) and opened directly from disk (`file://`)
 * because the manifest is also embedded into `index.html`.
 *
 * Usage:
 *   node scripts/screenshots/build-gallery.mjs --site-dir <dir> \
 *     [--add-snapshot <inputDir> --snapshot-id <id> --sha <sha> --ref <ref> --label <label> --max-snapshots 30]
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
const maxSnapshots = Math.max(1, Number(arg('--max-snapshots', '30')) || 30);

const snapshotsRoot = join(siteDir, 'snapshots');
mkdirSync(snapshotsRoot, { recursive: true });

if (addDir) {
  if (!snapshotId) {
    console.error('--snapshot-id is required when --add-snapshot is given');
    process.exit(1);
  }
  const src = resolve(addDir);
  const dest = join(snapshotsRoot, snapshotId);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });

  // Copy only variant subdirectories containing PNGs.
  if (existsSync(src)) {
    for (const entry of readdirSync(src)) {
      const full = join(src, entry);
      if (!statSync(full).isDirectory()) continue;
      const pngs = readdirSync(full).filter((f) => f.endsWith('.png'));
      if (pngs.length === 0) continue;
      const vDest = join(dest, entry);
      mkdirSync(vDest, { recursive: true });
      for (const png of pngs) {
        cpSync(join(full, png), join(vDest, png));
      }
    }
  }

  writeFileSync(
    join(dest, 'meta.json'),
    JSON.stringify(
      {
        id: snapshotId,
        timestamp: new Date().toISOString(),
        sha,
        ref,
        label,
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

const snapshots = snapshotDirs.map((id) => {
  const dir = join(snapshotsRoot, id);
  const metaPath = join(dir, 'meta.json');
  const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : { id, timestamp: '' };
  const files = {};
  for (const variant of readdirSync(dir).sort()) {
    const vDir = join(dir, variant);
    if (!statSync(vDir).isDirectory()) continue;
    const screens = readdirSync(vDir)
      .filter((f) => f.endsWith('.png'))
      .map((f) => f.slice(0, -4))
      .sort();
    if (screens.length > 0) files[variant] = screens;
  }
  return {
    id,
    timestamp: meta.timestamp || '',
    sha: meta.sha || '',
    ref: meta.ref || '',
    label: meta.label || '',
    files,
  };
});

// Include any extra variants discovered on disk that aren't yet listed in screens.json.
const knownVariantIds = new Set(catalog.variants.map((v) => v.id));
const variants = [...catalog.variants];
for (const snap of snapshots) {
  for (const vid of Object.keys(snap.files)) {
    if (!knownVariantIds.has(vid)) {
      knownVariantIds.add(vid);
      const theme = vid.endsWith('-dark') ? 'dark' : 'light';
      variants.push({ id: vid, platform: vid.split('-')[0] || 'other', label: vid, size: '', theme });
    }
  }
}

const manifest = {
  generatedAt: new Date().toISOString(),
  screens: catalog.screens,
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
    header { position: sticky; top: 0; z-index: 20; background: var(--surface); border-bottom: 1px solid var(--line); padding: 12px 20px; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
    header h1 { margin: 0; font-size: 18px; font-weight: 700; margin-right: 8px; }
    .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; flex: 1; }
    select, input[type="search"], button { font: inherit; font-size: 13px; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); color: var(--text); }
    button { cursor: pointer; }
    button.active { background: var(--accent); color: #fff; border-color: var(--accent); }
    .toolbar-row { padding: 10px 20px; border-bottom: 1px solid var(--line); background: var(--surface); display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 13px; }
    .pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--line); background: var(--bg); cursor: pointer; user-select: none; }
    .pill input { margin: 0; }
    main { padding: 20px; display: flex; flex-direction: column; gap: 28px; }
    .screen-section { border: 1px solid var(--line); border-radius: 14px; background: var(--surface); overflow: hidden; }
    .screen-head { padding: 10px 16px; border-bottom: 1px solid var(--line); display: flex; justify-content: space-between; align-items: center; background: var(--sunken); }
    .screen-head h2 { margin: 0; font-size: 15px; }
    .screen-head span { font-size: 12px; color: var(--muted); }
    .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 16px; padding: 16px; align-items: start; }
    .card { border: 1px solid var(--line); border-radius: 10px; overflow: hidden; background: var(--bg); display: flex; flex-direction: column; }
    .card-meta { padding: 8px 10px; font-size: 12px; display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--line); background: var(--surface); }
    .card-meta strong { font-weight: 600; }
    .card-meta small { color: var(--muted); }
    .shot-wrap { position: relative; background: repeating-conic-gradient(var(--sunken) 0% 25%, transparent 0% 50%) 50% / 16px 16px; cursor: zoom-in; }
    .shot-wrap img { display: block; width: 100%; height: auto; max-height: 520px; object-fit: contain; }
    .missing { padding: 36px 12px; text-align: center; color: var(--muted); font-size: 12px; }
    .compare-box { position: relative; user-select: none; overflow: hidden; }
    .compare-box img.base { display: block; width: 100%; height: auto; }
    .compare-box .overlay { position: absolute; inset: 0; overflow: hidden; }
    .compare-box .overlay img { display: block; width: 100%; height: 100%; object-fit: contain; }
    .compare-box input[type="range"] { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: ew-resize; margin: 0; }
    .compare-divider { position: absolute; top: 0; bottom: 0; width: 2px; background: var(--accent); pointer-events: none; }
    .compare-labels { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); padding: 4px 8px; border-top: 1px solid var(--line); background: var(--surface); }
    .lightbox { position: fixed; inset: 0; z-index: 100; background: rgba(0, 0, 0, 0.85); display: none; flex-direction: column; align-items: center; justify-content: center; padding: 20px; }
    .lightbox.open { display: flex; }
    .lightbox img { max-width: 94vw; max-height: 84vh; border-radius: 8px; box-shadow: 0 12px 48px rgba(0,0,0,0.5); }
    .lightbox-bar { color: #fff; margin-top: 12px; display: flex; gap: 16px; align-items: center; font-size: 14px; }
    .empty { padding: 60px 20px; text-align: center; color: var(--muted); }
  </style>
</head>
<body>
  <header>
    <h1>Notes Screenshots</h1>
    <div class="controls">
      <label>Snapshot <select id="snapA"></select></label>
      <label>Compare vs <select id="snapB"></select></label>
      <div id="themeBtns">
        <button data-theme="both" class="active">Light + Dark</button>
        <button data-theme="light">Light</button>
        <button data-theme="dark">Dark</button>
      </div>
      <input id="search" type="search" placeholder="Filter screens…" />
    </div>
  </header>
  <div class="toolbar-row" id="variantBar"></div>
  <main id="gallery"></main>
  <div class="lightbox" id="lightbox">
    <img id="lbImg" alt="" />
    <div class="lightbox-bar">
      <span id="lbCaption"></span>
      <button id="lbClose">Close (Esc)</button>
    </div>
  </div>
  <script>
    window.__MANIFEST__ = ${embeddedJson};
    const state = { snapA: '', snapB: '', theme: 'both', query: '', enabledVariants: new Set() };
    let manifest = window.__MANIFEST__;

    function snapLabel(s) {
      const parts = [s.id];
      if (s.label) parts.push('(' + s.label + ')');
      if (s.sha) parts.push(s.sha.slice(0, 7));
      return parts.join(' ');
    }

    function activeVariantsForSnap(snap) {
      const present = new Set(Object.keys(snap?.files || {}));
      return manifest.variants.filter((v) => present.has(v.id));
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
      const firstSnap = manifest.snapshots[0];
      for (const v of activeVariantsForSnap(firstSnap)) state.enabledVariants.add(v.id);

      selA.onchange = () => { state.snapA = selA.value; renderVariantBar(); render(); };
      selB.onchange = () => { state.snapB = selB.value; render(); };
      document.getElementById('search').oninput = (e) => { state.query = e.target.value.trim().toLowerCase(); render(); };
      document.querySelectorAll('#themeBtns button').forEach((btn) => {
        btn.onclick = () => {
          state.theme = btn.dataset.theme;
          document.querySelectorAll('#themeBtns button').forEach((b) => b.classList.toggle('active', b === btn));
          render();
        };
      });
      const lb = document.getElementById('lightbox');
      document.getElementById('lbClose').onclick = () => lb.classList.remove('open');
      lb.onclick = (e) => { if (e.target === lb) lb.classList.remove('open'); };
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') lb.classList.remove('open'); });

      renderVariantBar();
      render();
    }

    function renderVariantBar() {
      const bar = document.getElementById('variantBar');
      const snap = manifest.snapshots.find((s) => s.id === state.snapA);
      const present = activeVariantsForSnap(snap);
      const grouped = new Map();
      for (const v of present) {
        const base = v.id.replace(/-(light|dark)$/, '');
        if (!grouped.has(base)) grouped.set(base, { label: v.label, size: v.size, ids: [] });
        grouped.get(base).ids.push(v.id);
      }
      bar.innerHTML = '<strong>Devices:</strong>';
      for (const [base, info] of grouped) {
        const lbl = document.createElement('label');
        lbl.className = 'pill';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = info.ids.some((id) => state.enabledVariants.has(id));
        cb.onchange = () => {
          for (const id of info.ids) {
            if (cb.checked) state.enabledVariants.add(id);
            else state.enabledVariants.delete(id);
          }
          render();
        };
        lbl.appendChild(cb);
        lbl.appendChild(document.createTextNode(info.size ? info.label + ' (' + info.size + ')' : info.label));
        bar.appendChild(lbl);
      }
    }

    function openLightbox(src, caption) {
      document.getElementById('lbImg').src = src;
      document.getElementById('lbCaption').textContent = caption;
      document.getElementById('lightbox').classList.add('open');
    }

    function render() {
      const root = document.getElementById('gallery');
      root.innerHTML = '';
      const snapA = manifest.snapshots.find((s) => s.id === state.snapA);
      if (!snapA) {
        root.innerHTML = '<div class="empty">No screenshots captured yet. Run the Screenshots GitHub Actions workflow.</div>';
        return;
      }
      const snapB = state.snapB ? manifest.snapshots.find((s) => s.id === state.snapB) : null;
      const variants = manifest.variants.filter((v) =>
        state.enabledVariants.has(v.id) &&
        (state.theme === 'both' || v.theme === state.theme) &&
        ((snapA.files[v.id] && snapA.files[v.id].length) || (snapB && snapB.files[v.id] && snapB.files[v.id].length))
      );

      for (const scr of manifest.screens) {
        if (state.query && !(scr.title.toLowerCase().includes(state.query) || scr.id.includes(state.query) || scr.group.toLowerCase().includes(state.query))) continue;
        const sec = document.createElement('section');
        sec.className = 'screen-section';
        sec.innerHTML = '<div class="screen-head"><h2>' + scr.title + '</h2><span>' + scr.group + ' · ' + scr.id + '</span></div>';
        const grid = document.createElement('div');
        grid.className = 'cards';

        for (const v of variants) {
          const card = document.createElement('div');
          card.className = 'card';
          card.innerHTML = '<div class="card-meta"><strong>' + v.label + ' · ' + v.theme + '</strong><small>' + v.size + '</small></div>';
          const hasA = (snapA.files[v.id] || []).includes(scr.id);
          const hasB = snapB ? (snapB.files[v.id] || []).includes(scr.id) : false;
          const srcA = 'snapshots/' + snapA.id + '/' + v.id + '/' + scr.id + '.png';
          const srcB = snapB ? 'snapshots/' + snapB.id + '/' + v.id + '/' + scr.id + '.png' : '';

          if (snapB && hasA && hasB) {
            const box = document.createElement('div');
            box.className = 'compare-box';
            box.innerHTML =
              '<img class="base" loading="lazy" src="' + srcA + '" alt="' + scr.title + '" />' +
              '<div class="overlay" style="clip-path: inset(0 50% 0 0)"><img loading="lazy" src="' + srcB + '" alt="" /></div>' +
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
            lbl.innerHTML = '<span>← ' + snapB.id + '</span><span>' + snapA.id + ' →</span>';
            card.appendChild(lbl);
          } else if (hasA) {
            const wrap = document.createElement('div');
            wrap.className = 'shot-wrap';
            const img = document.createElement('img');
            img.loading = 'lazy';
            img.src = srcA;
            img.alt = scr.title + ' — ' + v.label + ' ' + v.theme;
            wrap.onclick = () => openLightbox(srcA, scr.title + ' · ' + v.label + ' (' + v.theme + ') · ' + snapA.id);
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
        root.appendChild(sec);
      }
    }

    init();
  </script>
</body>
</html>
`;

writeFileSync(join(siteDir, 'index.html'), html);
console.log(`Built screenshot gallery at ${siteDir} (${snapshots.length} snapshot(s))`);
