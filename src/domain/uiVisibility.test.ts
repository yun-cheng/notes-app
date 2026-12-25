import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveSpaceChromeVisibility, type SpaceChromeInput, type SpaceChromeVisibility } from './uiVisibility';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const spec = JSON.parse(readFileSync(resolve(ROOT, 'spec/ui-visibility.json'), 'utf8')) as {
  version: number;
  defaults: SpaceChromeInput;
  scenarios: Array<{
    id: string;
    description: string;
    input: SpaceChromeInput;
    expected: SpaceChromeVisibility;
  }>;
};

describe('spec/ui-visibility.json cross-platform chrome visibility contract', () => {
  it('defines unique scenarios with complete expected fields', () => {
    expect(spec.version).toBe(1);
    expect(spec.scenarios.length).toBeGreaterThanOrEqual(15);
    const ids = new Set<string>();
    for (const s of spec.scenarios) {
      expect(ids.has(s.id)).toBe(false);
      ids.add(s.id);
      expect(s.description.trim().length).toBeGreaterThan(10);
    }
  });

  for (const scenario of spec.scenarios) {
    it(`matches scenario: ${scenario.id}`, () => {
      const actual = resolveSpaceChromeVisibility({ ...spec.defaults, ...scenario.input });
      expect(actual).toEqual(scenario.expected);
    });
  }

  it('never leaks composer, readonly bar, or generic filter chrome inside any Feed Space permutation', () => {
    for (const isAdmin of [true, false]) {
      for (const canPost of [true, false]) {
        for (const isSharedSpace of [true, false]) {
          for (const viewOnly of [true, false]) {
            for (const isBoardView of [true, false]) {
              for (const feedDefaultMode of ['for-you', 'latest'] as const) {
                const vis = resolveSpaceChromeVisibility({
                  hasSpace: true,
                  isFeedSpace: true,
                  isAdmin,
                  canPost,
                  isSharedSpace,
                  viewOnly,
                  isBoardView,
                  feedDefaultMode,
                });
                expect(vis.showComposer).toBe(false);
                expect(vis.showReadOnlyBar).toBe(false);
                expect(vis.showGenericFilterBar).toBe(false);
                expect(vis.showSortMenu).toBe(false);
                expect(vis.showLayoutMenu).toBe(false);
                expect(vis.showHeaderCallButtons).toBe(false);
                expect(vis.showHeaderAiSessionBadge).toBe(false);
                expect(vis.showHeaderNotifyButton).toBe(false);
                expect(vis.showSpaceMenuCalls).toBe(false);
                expect(vis.showSpaceMenuNotify).toBe(false);
                expect(vis.showSpaceMenuViewOnly).toBe(false);
                expect(vis.showSpaceMenuHistory).toBe(false);
                expect(vis.showSpaceMenuAiSession).toBe(false);
                expect(vis.allowAsWriteOrImportTarget).toBe(false);
                expect(vis.defaultFeedReadFilter).toBe('unread');
                expect(vis.showHeaderRefreshFeedButton).toBe(true);
                expect(vis.showSpaceMenuSyncFeeds).toBe(isAdmin && !viewOnly);
              }
            }
          }
        }
      }
    }
  });

  it('never shows feed newsroom or generic filter bar when locked or withheld, and keeps them mutually exclusive otherwise', () => {
    for (const isLocked of [true, false]) {
      for (const isWithheld of [true, false]) {
        for (const isAllFeedsView of [true, false]) {
          for (const isFeedSpace of [true, false]) {
            const vis = resolveSpaceChromeVisibility({
              hasSpace: true,
              isLocked,
              isWithheld,
              isAllFeedsView,
              isFeedSpace,
            });
            if (isLocked || isWithheld) {
              expect(vis.showFeedNewsroom).toBe(false);
              expect(vis.showFeedFilterBar).toBe(false);
              expect(vis.showGenericFilterBar).toBe(false);
            } else {
              expect(vis.showFeedFilterBar).toBe(vis.showFeedNewsroom);
              expect(vis.showFeedFilterBar).not.toBe(vis.showGenericFilterBar);
            }
          }
        }
      }
    }
  });
});
