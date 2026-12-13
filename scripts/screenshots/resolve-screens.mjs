#!/usr/bin/env node
/**
 * Resolves a user-provided `screens` filter (comma/space-separated screen IDs or group names)
 * against `scripts/screenshots/screens.json` into a canonical comma-separated list of screen IDs.
 *
 * Examples:
 *   "" or "all"                     -> "" (empty means capture all screens)
 *   "features"                      -> "feature-context-menu,feature-space-menu,..."
 *   "pages"                         -> all non-Features screens
 *   "feature-context-menu,settings" -> "settings,settings-account,...,feature-context-menu"
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const catalog = JSON.parse(readFileSync(join(__dirname, 'screens.json'), 'utf8'));

export function resolveScreens(raw) {
  const tokens = String(raw || '')
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (tokens.length === 0 || tokens.includes('all') || tokens.includes('*')) {
    return [];
  }

  const byId = new Map(catalog.screens.map((s) => [s.id.toLowerCase(), s.id]));
  const byGroup = new Map();
  for (const s of catalog.screens) {
    const key = s.group.toLowerCase();
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(s.id);
  }
  const aliases = {
    feature: 'features',
    setting: 'settings',
  };

  const picked = new Set();
  const unknown = [];

  for (const rawToken of tokens) {
    const token = aliases[rawToken] || rawToken;
    if (token === 'pages') {
      for (const s of catalog.screens) {
        if (s.group.toLowerCase() !== 'features') picked.add(s.id);
      }
      continue;
    }
    if (byId.has(token)) {
      picked.add(byId.get(token));
      continue;
    }
    if (byGroup.has(token)) {
      for (const id of byGroup.get(token)) picked.add(id);
      continue;
    }
    unknown.push(rawToken);
  }

  if (unknown.length > 0) {
    const groups = [...byGroup.keys(), 'pages', 'all'].join(', ');
    const ids = catalog.screens.map((s) => s.id).join(', ');
    throw new Error(
      `Unknown screen(s) or group(s): ${unknown.join(', ')}\n` +
        `Valid groups: ${groups}\n` +
        `Valid screen IDs: ${ids}`,
    );
  }

  // Preserve canonical catalog order.
  return catalog.screens.map((s) => s.id).filter((id) => picked.has(id));
}

export function resolveVideos(raw) {
  const videos = Array.isArray(catalog.videos) ? catalog.videos : [];
  const tokens = String(raw || '')
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (tokens.length === 0 || tokens.includes('none') || tokens.includes('false')) {
    return [];
  }
  if (tokens.includes('all') || tokens.includes('*') || tokens.includes('flows') || tokens.includes('true')) {
    return videos.map((v) => v.id);
  }

  const byId = new Map(videos.map((v) => [v.id.toLowerCase(), v.id]));
  const picked = new Set();
  const unknown = [];

  for (const token of tokens) {
    if (byId.has(token)) {
      picked.add(byId.get(token));
    } else if (byId.has(`flow-${token}`)) {
      picked.add(byId.get(`flow-${token}`));
    } else {
      unknown.push(token);
    }
  }

  if (unknown.length > 0) {
    const ids = videos.map((v) => v.id).join(', ');
    throw new Error(`Unknown video flow(s): ${unknown.join(', ')}\nValid values: all, ${ids}`);
  }

  return videos.map((v) => v.id).filter((id) => picked.has(id));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const args = process.argv.slice(2);
    const kindIdx = args.indexOf('--kind');
    let kind = 'screens';
    if (kindIdx >= 0) {
      kind = args[kindIdx + 1] || 'screens';
      args.splice(kindIdx, 2);
    }
    const input = args.join(',');
    const result = kind === 'videos' ? resolveVideos(input) : resolveScreens(input);
    process.stdout.write(result.join(','));
  } catch (err) {
    console.error(err.message || String(err));
    process.exit(1);
  }
}
