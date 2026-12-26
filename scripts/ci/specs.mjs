#!/usr/bin/env node
/**
 * Keeps `spec/ui/` and `spec/features/` true, and works out what each native app still has to port (see spec/README.md).
 *
 *   node scripts/ci/specs.mjs check                    every spec file is well formed and its links resolve
 *   node scripts/ci/specs.mjs changed <base>           web code changed since <base> brought its spec along
 *   node scripts/ci/specs.mjs pending <platform>       what a platform still has to port, as diffs
 *   node scripts/ci/specs.mjs ported <platform> <spec> record that a platform now matches a spec
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The test points this at a repository of its own.
const ROOT = process.env.SPECS_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const PLATFORMS = ['mac', 'iphone', 'android'];
const MAX_LINES = 150;
const MAX_LINE_LENGTH = 400;
const LIST_KEYS = ['code', 'features', 'appears', 'screens'];
const SECTIONS = {
  ui: ['Purpose', 'Layout', 'Wording', 'Behavior', 'States', 'Deliberate choices', 'Platform differences'],
  features: ['Purpose', 'Rules', 'Flow', 'Where it appears', 'Deliberate choices', 'Platform differences'],
};

/** Git's own hash of a file's content: it survives a squash merge, and `git diff` takes it to show what changed since. */
export function blobHash(text) {
  const body = Buffer.from(text, 'utf8');
  return createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
}

/** What a spec says, without its header, which only the check reads. */
const bodyOf = (text) => text.replace(/^---\n[\s\S]*?\n---\n/, '');

/** Reads the header between the `---` lines: `status`, and lists of paths or names. Throws on anything else. */
export function parseSpec(name, text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) throw new Error('has no header between --- lines');
  const spec = { name, kind: name.split('/')[0], text, status: '', code: [], features: [], appears: [], screens: [] };
  let list = null;
  for (const line of match[1].split('\n')) {
    const item = /^ {2}- (\S+)$/.exec(line);
    const key = /^(\w+):(?: (\S+))?$/.exec(line);
    if (item && list) spec[list].push(item[1]);
    else if (key?.[1] === 'status' && key[2]) [spec.status, list] = [key[2], null];
    else if (key && LIST_KEYS.includes(key[1]) && !key[2]) list = key[1];
    else throw new Error(`has a header line that can't be read: "${line}"`);
  }
  return spec;
}

/** Everything wrong with the spec files themselves. `ported` maps each platform to its `{ spec: hash }` record. */
export function checkSpecs(specs, ported, { fileExists, screenIds }) {
  const failures = [];
  const byName = new Map(specs.map((s) => [s.name, s]));
  for (const spec of specs) {
    const fail = (what) => failures.push(`spec/${spec.name}.md ${what}`);
    if (!['draft', 'final'].includes(spec.status)) fail(`status must be draft or final, not "${spec.status}"`);
    if (!spec.code.length) fail('lists no code');
    for (const file of spec.code) {
      if (!fileExists(file)) fail(`lists code that doesn't exist: ${file}`);
      // CI runs this for pull requests that touch these folders, so code elsewhere would go unchecked.
      if (!/^(src|server)\//.test(file)) fail(`can only list code in src/ or server/: ${file}`);
    }
    for (const id of spec.screens) if (!screenIds.includes(id)) fail(`lists a screen not in screens.json: ${id}`);

    const headings = [...spec.text.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
    for (const section of SECTIONS[spec.kind]) if (!headings.includes(section)) fail(`is missing "## ${section}"`);
    const lines = spec.text.trimEnd().split('\n');
    if (lines.length > MAX_LINES) fail(`is ${lines.length} lines; rewrite it to ${MAX_LINES} or fewer`);
    lines.forEach((line, i) => {
      if (line.length > MAX_LINE_LENGTH) fail(`line ${i + 1} is ${line.length} characters; keep to ${MAX_LINE_LENGTH}`);
    });

    // A feature and the screens it's on must name each other, so a port can't miss a place.
    const [links, back] = spec.kind === 'ui' ? ['features', 'appears'] : ['appears', 'features'];
    if (spec[back].length) fail(`can't have "${back}:" in spec/${spec.kind}/`);
    for (const other of spec[links]) {
      if (byName.get(other)?.kind !== (spec.kind === 'ui' ? 'features' : 'ui')) fail(`links to ${other}, which isn't there`);
      else if (!byName.get(other)[back].includes(spec.name)) fail(`links to ${other}, which doesn't link back`);
    }
  }
  for (const [platform, record] of Object.entries(ported)) {
    for (const [name, hash] of Object.entries(record)) {
      if (!byName.has(name)) failures.push(`spec/ported/${platform}.json names a spec that isn't there: ${name}`);
      if (!/^[0-9a-f]{40}$/.test(hash)) failures.push(`spec/ported/${platform}.json has a bad hash for ${name}`);
    }
  }
  return failures;
}

/** `Spec-Unchanged: ui/feed-list - reason` lines of commit messages. The reason is required, and not the template's. */
export function excuses(messages) {
  const lines = messages.matchAll(/^Spec-Unchanged:[ \t]*(\S+)[ \t]+[-–—][ \t]+(?!<)(\S.*)$/gm);
  return [...lines].map((m) => ({ name: m[1], reason: m[2].trim() }));
}

/**
 * Specs whose code changed while what they say didn't, and that no commit says still hold. A spec that was removed counts,
 * and so does code taken off its list, so neither is a way around this.
 */
export function staleSpecs(specs, baseSpecs, changedFiles, messages) {
  const changed = new Set(changedFiles);
  const excused = new Set(excuses(messages).map((e) => e.name));
  const now = new Map(specs.map((s) => [s.name, s]));
  const before = new Map(baseSpecs.map((s) => [s.name, s]));
  const stale = [];
  for (const name of new Set([...now.keys(), ...before.keys()])) {
    const [spec, old] = [now.get(name), before.get(name)];
    if (excused.has(name) || !old) continue;
    if (!spec) stale.push({ name, files: ['the spec was removed'] });
    else if (bodyOf(spec.text) === bodyOf(old.text)) {
      const files = [...new Set([...spec.code, ...old.code])].filter((f) => changed.has(f));
      if (files.length) stale.push({ name, files });
    }
  }
  return stale;
}

/** Final specs a platform doesn't match yet; `since` is the version it last matched, or null when it never has. */
export function pendingSpecs(specs, record) {
  return specs
    .filter((s) => s.status === 'final' && record[s.name] !== blobHash(s.text))
    .map((s) => ({ name: s.name, since: record[s.name] ?? null }));
}

const read = (file) => readFileSync(resolve(ROOT, file), 'utf8');
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });

function parseNamed(name, text) {
  try {
    return parseSpec(name, text);
  } catch (e) {
    throw new Error(`spec/${name}.md ${e.message}`);
  }
}

function loadSpecs() {
  const names = Object.keys(SECTIONS).flatMap((kind) =>
    readdirSync(resolve(ROOT, 'spec', kind))
      .filter((f) => f.endsWith('.md'))
      .sort()
      .map((f) => `${kind}/${f.slice(0, -3)}`),
  );
  return names.map((name) => parseNamed(name, read(`spec/${name}.md`)));
}

function loadSpecsAt(commit) {
  const files = git('ls-tree', '-r', '--name-only', commit, 'spec/ui', 'spec/features').split('\n');
  return files.filter((f) => f.endsWith('.md')).map((f) => parseNamed(f.slice(5, -3), git('show', `${commit}:${f}`)));
}

/** The version of a spec with this hash, or null when git doesn't have it here. */
function readBlob(hash) {
  try {
    return execFileSync('git', ['cat-file', 'blob', hash], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

const loadPorted = (platform) => JSON.parse(read(`spec/ported/${platform}.json`));

/** Runs the check on the repository as it is; shared with the unit test. */
export function checkRepository() {
  const ported = Object.fromEntries(PLATFORMS.map((p) => [p, loadPorted(p)]));
  const screenIds = JSON.parse(read('scripts/screenshots/screens.json')).screens.map((s) => s.id);
  return checkSpecs(loadSpecs(), ported, { fileExists: (f) => existsSync(resolve(ROOT, f)), screenIds });
}

function fail(lines) {
  for (const line of lines) console.error(line);
  process.exit(1);
}

function main([command, arg, name]) {
  if (['pending', 'ported'].includes(command) && !PLATFORMS.includes(arg)) fail([`Say which: ${PLATFORMS.join(', ')}.`]);

  if (command === 'check') {
    const failures = checkRepository();
    if (failures.length) fail(['Spec files need fixing (see spec/README.md):', ...failures.map((f) => `  - ${f}`)]);
    console.log('spec/ui and spec/features are well formed.');
  } else if (command === 'changed' && arg) {
    const files = git('diff', '--name-only', '--no-renames', `${arg}...HEAD`).split('\n');
    const messages = git('log', '--format=%B', `${arg}..HEAD`);
    const [specs, before] = [loadSpecs(), loadSpecsAt(git('merge-base', arg, 'HEAD').trim())];
    const stale = staleSpecs(specs, before, files, messages);
    if (stale.length) {
      fail([
        'Web code changed without the spec that describes it:',
        ...stale.map((s) => `  - spec/${s.name}.md (${s.files.join(', ')})`),
        'Update the spec. If nothing a person sees or relies on changed, say so in a commit message instead:',
        ...stale.map((s) => `  Spec-Unchanged: ${s.name} - <why>`),
      ]);
    }
    console.log('Every spec whose code changed was updated, or is said to still hold.');
    // For the reviewer: neither of these can be judged here.
    for (const { name: spec, reason } of excuses(messages)) console.log(`  Said to still hold: ${spec} (${reason})`);
    const old = new Map(before.map((s) => [s.name, s.text]));
    for (const s of specs.filter((x) => x.status === 'final' && old.get(x.name) !== x.text)) {
      console.log(`  Final, so the native apps will build it: ${s.name}. Has the owner approved it? If not, make it a draft.`);
    }
  } else if (command === 'pending') {
    const specs = loadSpecs();
    const drafts = specs.filter((s) => s.status === 'draft').map((s) => s.name);
    if (drafts.length) console.log(`Not final yet, so not to be ported (PARITY.md has what's known): ${drafts.join(', ')}`);
    const pending = pendingSpecs(specs, loadPorted(arg)).filter(({ name: spec, since }) => {
      // A change to the header alone asks nothing of an app.
      const old = since && readBlob(since);
      return !old || bodyOf(old) !== bodyOf(read(`spec/${spec}.md`));
    });
    if (!pending.length) console.log(`Nothing final is waiting to be ported to ${arg}.`);
    for (const { name: spec, since } of pending) {
      console.log(`\n=== spec/${spec}.md`);
      if (!since) {
        console.log(`Never checked on ${arg}: compare the whole file with the app.`);
        continue;
      }
      try {
        console.log(git('diff', since, blobHash(read(`spec/${spec}.md`))));
      } catch {
        console.log("The version last ported, or this one, isn't in git here: compare the whole file with the app.");
      }
    }
  } else if (command === 'ported' && name) {
    const spec = loadSpecs().find((s) => s.name === name);
    if (!spec) fail([`There's no spec/${name}.md.`]);
    if (spec.status !== 'final') fail([`spec/${name}.md is still a draft: it's ported once the owner says it's final.`]);
    const names = new Set(loadSpecs().map((s) => s.name));
    const kept = Object.entries(loadPorted(arg)).filter(([n]) => names.has(n));
    const record = { ...Object.fromEntries(kept), [name]: blobHash(spec.text) };
    const sorted = Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)));
    writeFileSync(resolve(ROOT, `spec/ported/${arg}.json`), `${JSON.stringify(sorted, null, 2)}\n`);
    console.log(`Recorded: ${arg} matches spec/${name}.md.`);
  } else {
    fail(['Usage: specs.mjs check | changed <base> | pending <platform> | ported <platform> <spec>']);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
