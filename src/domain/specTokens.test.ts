import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without declaration file
import { extractMediaBlocks, stripCodeComments, verifySpecTokens } from '../../scripts/ci/check-spec-tokens.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const liveTokens = JSON.parse(readFileSync(resolve(ROOT, 'spec/tokens.json'), 'utf8'));
const readRepoFile = (file: string) => readFileSync(resolve(ROOT, file), 'utf8');

describe('spec/tokens.json verifier', () => {
  it('passes against the current Web, Apple, and Android source files', () => {
    const result = verifySpecTokens(liveTokens, readRepoFile);
    expect(result.failures).toEqual([]);
    expect(result.totalChecks).toBeGreaterThanOrEqual(18);
  });

  it('rejects self-inconsistent tokens.json (e.g. gap between phoneMaxPx and wideMinPx)', () => {
    const brokenTokens = structuredClone(liveTokens);
    brokenTokens.breakpoints.web.phoneMaxPx = 800;
    const result = verifySpecTokens(brokenTokens, readRepoFile);
    expect(result.failures.some((f: string) => f.includes('spec/tokens.json: web.phoneMaxPx'))).toBe(true);
  });

  it('catches .vault-notify-btn moving to a narrower or nested @media block', () => {
    const separateBlockCss = `
      @media (max-width: 859px) { .sidebar { display: none; } }
      @media (max-width: 639px) { .vault-notify-btn { display: none; } }
    `;
    expect(
      verifySpecTokens(liveTokens, (file: string) => (file === 'src/ui/styles.css' ? separateBlockCss : readRepoFile(file)))
        .failures,
    ).toHaveLength(1);

    const nestedBlockCss = `
      @media (max-width: 859px) {
        @media (max-width: 639px) { .vault-notify-btn { display: none; } }
      }
    `;
    expect(
      verifySpecTokens(liveTokens, (file: string) => (file === 'src/ui/styles.css' ? nestedBlockCss : readRepoFile(file)))
        .failures,
    ).toHaveLength(1);
  });

  it('catches commented-out legacy constants when active code drifts', () => {
    const commentedJournal = `
      // const WIDE = '(min-width: 860px)';
      const WIDE = '(min-width: 900px)';
    `;
    const result = verifySpecTokens(liveTokens, (file: string) =>
      file === 'src/ui/pages/journal.tsx' ? commentedJournal : readRepoFile(file),
    );
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain('src/ui/pages/journal.tsx');
  });

  it('catches FeedbackButton.tsx drifting on only one viewport branch', () => {
    const driftedFixture = `
      const wide = window.matchMedia('(min-width: 860px)').matches;
      const start: FeedbackPlace = wide ? { side: 'right', y: 0.9, off: true } : { side: 'left', y: 0.5, off: false };
    `;
    const result = verifySpecTokens(liveTokens, (file: string) =>
      file === 'src/ui/FeedbackButton.tsx' ? driftedFixture : readRepoFile(file),
    );
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain('FeedbackPlace.off');
  });

  it('ignores commented-out @media rules and braces inside CSS comments', () => {
    const commentedCss = `
      /* @media (max-width: 859px) { .vault-notify-btn { display: none; } } */
      @media (max-width: 859px) { /* stray } brace */ .other { color: red; } }
    `;
    const result = verifySpecTokens(liveTokens, (file: string) =>
      file === 'src/ui/styles.css' ? commentedCss : readRepoFile(file),
    );
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain('src/ui/styles.css');
  });

  it('reports unreadable/missing files cleanly as failures', () => {
    const result = verifySpecTokens(liveTokens, (file: string) => {
      if (file === 'apple/Notes/Theme.swift') throw new Error('ENOENT');
      return readRepoFile(file);
    });
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain('could not read file');
  });

  it('stripCodeComments preserves URLs inside string literals while removing // and /* */ comments', () => {
    const code = `const url = "https://example.com"; // const WIDE = '(min-width: 860px)'\n/* block */ const x = 1;`;
    const stripped = stripCodeComments(code);
    expect(stripped).toContain('"https://example.com"');
    expect(stripped).not.toContain('WIDE');
    expect(stripped).not.toContain('block');
  });

  it('extractMediaBlocks handles nested braces without bleeding into later blocks', () => {
    const css = `@media (max-width: 859px) { .a { color: red; } } @media (max-width: 639px) { .b { display: none; } }`;
    const blocks = extractMediaBlocks(css, 'max-width:\\s*859px');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain('.a');
    expect(blocks[0]).not.toContain('.b');
  });
});
