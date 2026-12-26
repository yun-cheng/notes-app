import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without declaration file
import { blobHash, checkRepository, checkSpecs, excuses, parseSpec, pendingSpecs, staleSpecs } from '../../scripts/ci/specs.mjs';

const UI = ['Purpose', 'Layout', 'Wording', 'Behavior', 'States', 'Deliberate choices', 'Platform differences'];
const FEATURE = ['Purpose', 'Rules', 'Flow', 'Where it appears', 'Deliberate choices', 'Platform differences'];
const body = (sections: string[]) => sections.map((s) => `## ${s}\n\nText.\n`).join('\n');

const list = (over: { status?: string; links?: string; extra?: string; sections?: string[] } = {}) =>
  parseSpec(
    'ui/list',
    `---\nstatus: ${over.status ?? 'final'}\ncode:\n  - src/list.tsx\n${over.links ?? 'features:\n  - features/likes\n'}screens:\n  - feed\n---\n# List\n\n${over.extra ?? ''}${body(over.sections ?? UI)}`,
  );
const likes = (appears = 'appears:\n  - ui/list\n') =>
  parseSpec('features/likes', `---\nstatus: final\ncode:\n  - src/likes.ts\n${appears}---\n# Likes\n\n${body(FEATURE)}`);

const env = { fileExists: () => true, screenIds: ['feed'] };
const check = (specs: unknown[], ported = {}, over = {}): string[] => checkSpecs(specs, ported, { ...env, ...over });

describe('spec files', () => {
  it('are well formed in this repository', () => {
    expect(checkRepository()).toEqual([]);
  });

  it('pass when complete and linked both ways', () => {
    expect(check([list(), likes()])).toEqual([]);
  });

  it.each([
    ['a status that is neither', [list({ status: 'done' }), likes()], {}, 'status must be'],
    ['a missing section', [list({ sections: UI.slice(1) }), likes()], {}, 'missing "## Purpose"'],
    ['code that was moved or deleted', [list(), likes()], { fileExists: (f: string) => f !== 'src/list.tsx' }, 'src/list.tsx'],
    ['code CI would not watch', [parseSpec('ui/list', list({ links: '' }).text.replace('src/list.tsx', 'extension/a.js')), likes('')], {}, 'in src/ or server/'],
    ['an unknown screen', [list(), likes()], { screenIds: [] }, 'not in screens.json'],
    ['a feature that is not there', [list()], {}, "features/likes, which isn't there"],
    ['a link that is not returned', [list({ links: '' }), likes()], {}, "ui/list, which doesn't link back"],
    ['too many lines', [list({ extra: 'x\n'.repeat(200) }), likes()], {}, 'or fewer'],
    ['one very long line', [list({ extra: `${'x'.repeat(500)}\n` }), likes()], {}, 'keep to'],
  ])('fail on %s', (_, specs, over, message) => {
    const failures = check(specs, {}, over);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(message);
  });

  it('fail on a record of a spec that is gone, or a hash that is not one', () => {
    expect(check([list(), likes()], { mac: { 'ui/gone': 'a'.repeat(40), 'ui/list': 'main' } })).toHaveLength(2);
  });

  it('refuse a header they cannot read instead of skipping it', () => {
    expect(() => parseSpec('ui/x', '# No header\n')).toThrow('no header');
    expect(() => parseSpec('ui/x', '---\nstatus: final\ncodes:\n  - a.ts\n---\n')).toThrow('codes:');
  });
});

describe('code changed without its spec', () => {
  const base = [list(), likes()];
  const stale = (now: unknown[], files: string[], messages = '') => staleSpecs(now, base, files, messages);

  it('is caught, and only for the specs that list that code', () => {
    expect(stale(base, ['src/list.tsx', 'src/other.ts'])).toEqual([{ name: 'ui/list', files: ['src/list.tsx'] }]);
  });

  it('is fine once what the spec says changes, or a commit gives a reason', () => {
    expect(stale([list({ extra: 'New.\n' }), likes()], ['src/list.tsx'])).toEqual([]);
    expect(stale(base, ['src/list.tsx'], 'Tidy\n\nSpec-Unchanged: ui/list - renamed a variable')).toEqual([]);
  });

  it('is not hidden by editing only the header, taking the code off the list, or removing the spec', () => {
    expect(stale([list({ status: 'draft' }), likes()], ['src/list.tsx'])).toHaveLength(1);
    const dropped = parseSpec('ui/list', list().text.replace('src/list.tsx', 'src/else.tsx'));
    expect(stale([dropped, likes()], ['src/list.tsx'])).toHaveLength(1);
    expect(stale([likes()], ['src/list.tsx'])).toEqual([{ name: 'ui/list', files: ['the spec was removed'] }]);
  });

  it('is not excused without a reason, with the template, or for another spec', () => {
    expect(excuses('Spec-Unchanged: ui/list')).toEqual([]);
    expect(excuses('Spec-Unchanged: ui/list -\nNext line')).toEqual([]);
    expect(excuses('Spec-Unchanged: ui/list - <why>')).toEqual([]);
    expect(stale(base, ['src/list.tsx'], 'Spec-Unchanged: features/likes - no change')).toHaveLength(1);
  });
});

describe('what is left to port', () => {
  it('is every final spec that changed since, and never a draft', () => {
    const now = list();
    expect(pendingSpecs([now], {})).toEqual([{ name: 'ui/list', since: null }]);
    expect(pendingSpecs([now], { 'ui/list': 'b'.repeat(40) })).toEqual([{ name: 'ui/list', since: 'b'.repeat(40) }]);
    expect(pendingSpecs([now], { 'ui/list': blobHash(now.text) })).toEqual([]);
    expect(pendingSpecs([list({ status: 'draft' })], {})).toEqual([]);
  });

  it("uses git's own content hash, so git can show the change", () => {
    const text = 'Feeds – 批踢踢\n';
    expect(blobHash(text)).toBe(execFileSync('git', ['hash-object', '--stdin'], { input: text, encoding: 'utf8' }).trim());
  });
});

describe('the command, on a repository', () => {
  const dir = mkdtempSync(join(tmpdir(), 'specs-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const script = resolve(dirname(fileURLToPath(import.meta.url)), '../../scripts/ci/specs.mjs');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync('node', [script, ...args], { env: { ...process.env, SPECS_ROOT: dir }, encoding: 'utf8' });
    return { status, out: stdout + stderr };
  };
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  /** A pull request merged into main, as GitHub checks one out. */
  const pullRequest = (name: string, change: () => void, message: string) => {
    git('checkout', '-q', '-B', name, 'main');
    change();
    git('add', '-A');
    git('commit', '-q', '-m', message);
    git('checkout', '-q', '-B', 'merged', 'main');
    git('merge', '-q', '--no-ff', '-m', 'merge', name);
  };

  it('checks a pull request, and follows a port through later changes', () => {
    git('init', '-q', '-b', 'main');
    write('src/list.tsx', 'one');
    write('src/likes.ts', 'one');
    write('spec/ui/list.md', list().text);
    write('spec/features/likes.md', likes().text);
    write('spec/ported/android.json', '{}');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');

    pullRequest('forgot', () => write('src/list.tsx', 'two'), 'Change the list');
    expect(run('changed', 'HEAD^1')).toMatchObject({ status: 1, out: expect.stringContaining('spec/ui/list.md (src/list.tsx)') });

    pullRequest('excused', () => write('src/list.tsx', 'two'), 'Tidy\n\nSpec-Unchanged: ui/list - renamed a variable');
    expect(run('changed', 'HEAD^1')).toMatchObject({ status: 0, out: expect.stringContaining('ui/list (renamed a variable)') });

    expect(run('pending', 'android').out).toContain('Never checked on android');
    expect(run('ported', 'android', 'ui/list').status).toBe(0);
    expect(run('ported', 'android', 'features/likes').status).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'spec/ported/android.json'), 'utf8'))).toHaveProperty('ui/list', blobHash(list().text));
    expect(run('pending', 'android').out).toContain('Nothing final is waiting');
    git('add', '-A');
    git('commit', '-q', '-m', 'ported');
    git('branch', '-f', 'main');

    const updated = () => {
      write('src/list.tsx', 'three');
      write('spec/ui/list.md', list({ extra: 'A new line.\n' }).text);
    };
    pullRequest('updated', updated, 'Change the list and its spec');
    expect(run('changed', 'HEAD^1')).toMatchObject({ status: 0, out: expect.stringContaining('Has the owner approved it?') });
    expect(run('pending', 'android').out).toContain('+A new line.');

    write('spec/ui/list.md', list({ status: 'draft' }).text);
    expect(run('ported', 'android', 'ui/list')).toMatchObject({ status: 1, out: expect.stringContaining('still a draft') });
    expect(run('pending', 'android').out).toContain('Not final yet');
  });
});
