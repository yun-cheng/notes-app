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

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const input = process.argv.slice(2).join(',');
    process.stdout.write(resolveScreens(input).join(','));
  } catch (err) {
    console.error(err.message || String(err));
    process.exit(1);
  }
}
