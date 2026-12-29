import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildIndex } from './cardIndex';
import { feedMuteReason, parseVaultChatSettings, type SpaceFeedSettings } from './chatSettings';
import { plainText } from './content';
import { addDays, addMonths, daysBetween, isDateKey, monthGrid, parseTime } from './dates';
import { dcardForumDisplayName } from './dcardParser';
import { parseDue, parseEntry } from './entry';
import { parseLockedDisplay, resolveLockedDisplay, type LockedDisplay, type LockedDisplayStyle } from './lockedDisplay';
import { toMarkdown, toPlainText } from './markdown';
import { effectiveNotify, isMutedNow, isQuietNow, shouldNotifyVault, type NotifyMode, type QuietSchedule, type VaultNotify } from './notifications';
import { computeAdaptiveReadingPace, learnedSourceScores, type FeedReadingBudget, type FeedSourceStat } from './feedAdaptive';
import {
  allSourcesOn,
  computeLabelTrends,
  computeTasteCheckInSuggestions,
  DEFAULT_FEED_TASTE_PROFILE,
  feedTrendBadge,
  noRoomForSources,
  toggleBatchAutoSummarize,
  type FeedCardAi,
  type FeedTasteProfile,
} from './feedDigest';
import { collectFeedEntryPhotoUrls } from './feedDisplay';
import {
  feedPlatformChoices,
  feedSourceChoices,
  formatFeedCategoryFilterLabel,
  matchesFeedCategoryFilter,
  matchesFeedGenderFilter,
  matchesFeedTopicFilter,
  type FeedGenderFilter,
  type FeedSourceChoice,
} from './feedFilters';
import { isOnlyCardedLinks, linkCardKey, linksToCard, MAX_LINK_CARDS, withSavedPhotos } from './feedPostMedia';
import { buildFeedSpacePayload, dcardBoardChoice, type FeedSourcePresetId, formatSyncedAgo, suggestFeedSpaceName } from './feedSourcesCatalog';
import { formatPttFilterSummary, parsePttBoardUrl } from './pttParser';
import { firstDue, nextDue, parseRepeat, repeatLabel, repeatWord } from './repeat';
import { vaultAllowsFeedAi, vaultIsOpenToFeedAi } from './privacyTiers';
import { completeTodo, isOverdue } from './todos';
import type { Card, CardFeedSource, FeedPlatform, JSONNode, NoteCard, Repeat, TodoCard, Vault } from './types';
import { unlockedPrivateFeedSpaces } from '../ui/feedDigestCache';
import type { ChatFolder } from './chatFolders';
import { buildSpacePickerFolders, filterSpacePickerDestinations, spaceMetaSummary } from '../ui/SpacePickerDialog';
import { mergeRemoteSeen, unreadBySpace, type SeenEntry } from '../ui/vaultSeen';

const VECTORS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../spec/vectors');
const loadJson = <T,>(name: string): T => JSON.parse(readFileSync(resolve(VECTORS_DIR, name), 'utf8')) as T;

function requireNonEmpty<T>(items: T[], label: string): T[] {
  expect(items.length, `${label} must not be empty`).toBeGreaterThan(0);
  return items;
}

interface DatesVectors {
  isDateKey: { input: string; expected: boolean }[];
  addDays: { from: string; days: number; expected: string }[];
  daysBetween: { from: string; to: string; expected: number }[];
  addMonths: { month: string; delta: number; expected: string }[];
  monthGrid: { month: string; weekStart: number; length: number; first: string; last: string }[];
  parseTime: { input: string; expected: string | null }[];
  parseRepeat: { input: string; expected: Repeat | null }[];
  nextDue: { due: string | null; repeat: Repeat; today: string; expected: string }[];
}

interface EntryParserVectors {
  today: string;
  parseDue: { word: string; expected: string | null }[];
  parseEntry: {
    name: string;
    input: string;
    expected: {
      kind: 'note' | 'todo';
      diary: boolean;
      title: string;
      done: boolean;
      due: string | null;
      dueTime: string | null;
      repeat: Repeat | null;
      tags: string[];
      plainText: string;
    } | null;
  }[];
}

interface MarkdownVectors {
  titles: Record<string, string>;
  cases: { name: string; doc: JSONNode; markdown: string; plain: string }[];
}

interface LockedDisplaySpec {
  style: LockedDisplayStyle;
  name: string | null;
  icon: string | null;
  preview: string | null;
}

interface LockedDisplayVectors {
  normalize: {
    name: string;
    input: LockedDisplaySpec;
    expected: LockedDisplaySpec | null;
  }[];
  resolve: {
    name: string;
    vault: {
      name: string;
      hidden: boolean;
      chatIcon: string | null;
      lockedDisplay: LockedDisplaySpec | null;
    };
    isLocked: boolean;
    expected: {
      style: LockedDisplayStyle;
      name: string;
      icon: string | null;
      preview: string;
      showLockIcon: boolean;
    };
  }[];
}

interface SeenSpec {
  at: number;
  feedAt?: number;
  unread: boolean;
}

interface UnreadCountsVectors {
  mergeRemote: {
    name: string;
    local: SeenSpec | null;
    remote: SeenSpec;
    expectedChanged: boolean;
    expected: SeenSpec | null;
  }[];
  unreadCounts: {
    name: string;
    accountId: string;
    locked: string[];
    vaults: {
      id: string;
      members?: number;
      lock?: 'none' | 'pin';
      hidden?: boolean;
      withheld?: boolean;
      archivedAt?: number;
      calmMode?: boolean;
      notifyMode?: NotifyMode;
      myAliasId?: string;
      telegramChat?: string;
      telegramSaved?: boolean;
      mutedKeywords?: string[];
    }[];
    cards: {
      id: string;
      vaultId: string;
      type?: 'note' | 'todo' | 'tag';
      createdAt: number;
      updatedAt?: number;
      authorId?: string;
      archived?: boolean;
      template?: boolean;
      deleted?: boolean;
      isFeed?: boolean;
      importedAt?: number;
      sealed?: boolean;
    }[];
    sharedInto: Record<string, string[]>;
    seen: Record<string, SeenSpec>;
    readFeedIds?: string[];
    expected: Record<string, number>;
  }[];
}

interface TodosAndRepeatVectors {
  isOverdue: {
    name: string;
    card: {
      type: 'todo' | 'note';
      status: 'open' | 'done';
      due: string | null;
      dueTime: string | null;
      waiting: boolean;
    };
    today: string;
    now: string;
    expected: boolean;
  }[];
  completeTodo: {
    name: string;
    todo: {
      due: string | null;
      start: string | null;
      waiting: boolean;
      repeat: Repeat | null;
    };
    today: string;
    expected: {
      status: 'open' | 'done';
      due: string | null;
      start: string | null;
      waiting: boolean;
    };
  }[];
  firstDue: { repeat: Repeat; today: string; expected: string }[];
  nextDue: { name: string; due: string | null; repeat: Repeat; today: string; expected: string }[];
  repeatFormatting: { repeat: Repeat; label: string; word: string }[];
}

interface NotificationsVectors {
  effectiveMode: {
    name: string;
    notifyMode: NotifyMode | null;
    defaultMode: NotifyMode | null;
    expected: NotifyMode;
  }[];
  isQuietNow: {
    name: string;
    quiet: { start: string; end: string; days: number[] | null };
    nowIso: string;
    timeZone: string;
    expected: boolean;
  }[];
  shouldNotify: {
    name: string;
    notify: {
      mode: NotifyMode | null;
      throttleSeconds: number | null;
      mutedUntilIso: string | null;
      quiet: { start: string; end: string; days: number[] | null } | null;
      timeZone: string | null;
    } | null;
    defaultMode: NotifyMode;
    isReplyToMe: boolean;
    lastNotifiedAtIso: string | null;
    nowIso: string;
    deviceTimeZone: string;
    expectedMuted: boolean;
    expectedNotify: boolean;
  }[];
}

describe('shared spec vectors (Web)', () => {
  it('matches spec/vectors/dates.json', () => {
    const v = loadJson<DatesVectors>('dates.json');
    for (const c of requireNonEmpty(v.isDateKey, 'isDateKey')) expect(isDateKey(c.input), c.input).toBe(c.expected);
    for (const c of requireNonEmpty(v.addDays, 'addDays')) expect(addDays(c.from, c.days), `${c.from}+${c.days}`).toBe(c.expected);
    for (const c of requireNonEmpty(v.daysBetween, 'daysBetween')) expect(daysBetween(c.from, c.to), `${c.from}->${c.to}`).toBe(c.expected);
    for (const c of requireNonEmpty(v.addMonths, 'addMonths')) expect(addMonths(c.month, c.delta), `${c.month}+${c.delta}`).toBe(c.expected);
    for (const c of requireNonEmpty(v.monthGrid, 'monthGrid')) {
      const grid = monthGrid(c.month, c.weekStart);
      expect(grid).toHaveLength(c.length);
      expect(grid[0]).toBe(c.first);
      expect(grid[grid.length - 1]).toBe(c.last);
    }
    for (const c of requireNonEmpty(v.parseTime, 'parseTime')) expect(parseTime(c.input), c.input).toBe(c.expected);
    for (const c of requireNonEmpty(v.parseRepeat, 'parseRepeat')) expect(parseRepeat(c.input), c.input).toEqual(c.expected);
    for (const c of requireNonEmpty(v.nextDue, 'nextDue')) expect(nextDue(c.due, c.repeat, c.today), `${c.due}@${c.today}`).toBe(c.expected);
  });

  it('matches spec/vectors/entry-parser.json', () => {
    const v = loadJson<EntryParserVectors>('entry-parser.json');
    for (const c of requireNonEmpty(v.parseDue, 'parseDue')) expect(parseDue(c.word, v.today), c.word).toBe(c.expected);
    for (const c of requireNonEmpty(v.parseEntry, 'parseEntry')) {
      const parsed = parseEntry(c.input, v.today);
      if (c.expected === null) {
        expect(parsed, c.name).toBeNull();
        continue;
      }
      expect(parsed, c.name).not.toBeNull();
      expect(parsed!.kind, c.name).toBe(c.expected.kind);
      expect(Boolean(parsed!.diary), c.name).toBe(c.expected.diary);
      expect(parsed!.title, c.name).toBe(c.expected.title);
      expect(Boolean(parsed!.done), c.name).toBe(c.expected.done);
      expect(parsed!.due ?? null, c.name).toBe(c.expected.due);
      expect(parsed!.dueTime ?? null, c.name).toBe(c.expected.dueTime);
      expect(parsed!.repeat ?? null, c.name).toEqual(c.expected.repeat);
      expect(parsed!.tags, c.name).toEqual(c.expected.tags);
      expect(plainText(parsed!.content), c.name).toBe(c.expected.plainText);
    }
  });

  it('matches spec/vectors/markdown.json', () => {
    const v = loadJson<MarkdownVectors>('markdown.json');
    const resolveTitle = (id: string, fallback: string) => v.titles[id] ?? fallback;
    for (const c of requireNonEmpty(v.cases, 'markdown cases')) {
      expect(toMarkdown(c.doc, resolveTitle), `${c.name} (markdown)`).toBe(c.markdown);
      expect(toPlainText(c.doc, resolveTitle), `${c.name} (plain)`).toBe(c.plain);
    }
  });

  it('matches spec/vectors/locked-display.json', () => {
    const v = loadJson<LockedDisplayVectors>('locked-display.json');
    for (const c of requireNonEmpty(v.normalize, 'locked-display normalize')) {
      const parsed = parseLockedDisplay(c.input);
      if (c.expected === null) {
        expect(parsed, c.name).toBeNull();
      } else {
        expect(parsed, c.name).not.toBeNull();
        expect(parsed, c.name).not.toBeUndefined();
        expect(parsed!.style ?? 'discreet', c.name).toBe(c.expected.style);
        expect(parsed!.name ?? null, c.name).toBe(c.expected.name);
        expect(parsed!.icon ?? null, c.name).toBe(c.expected.icon);
        expect(parsed!.preview ?? null, c.name).toBe(c.expected.preview);
      }
    }
    for (const c of requireNonEmpty(v.resolve, 'locked-display resolve')) {
      const ld: LockedDisplay | null = c.vault.lockedDisplay
        ? {
            style: c.vault.lockedDisplay.style,
            ...(c.vault.lockedDisplay.name !== null ? { name: c.vault.lockedDisplay.name } : {}),
            ...(c.vault.lockedDisplay.icon !== null ? { icon: c.vault.lockedDisplay.icon } : {}),
            ...(c.vault.lockedDisplay.preview !== null ? { preview: c.vault.lockedDisplay.preview } : {}),
          }
        : null;
      const resolved = resolveLockedDisplay(
        {
          name: c.vault.name,
          hidden: c.vault.hidden,
          chat: c.vault.chatIcon !== null ? { icon: c.vault.chatIcon } : null,
          locked_display: ld,
        },
        c.isLocked,
      );
      expect(resolved.style, `${c.name}: style`).toBe(c.expected.style);
      expect(resolved.name, `${c.name}: name`).toBe(c.expected.name);
      expect(resolved.icon ?? null, `${c.name}: icon`).toBe(c.expected.icon);
      expect(resolved.preview, `${c.name}: preview`).toBe(c.expected.preview);
      expect(resolved.showLockIcon, `${c.name}: showLockIcon`).toBe(c.expected.showLockIcon);
    }
  });

  it('matches spec/vectors/unread-counts.json', () => {
    const v = loadJson<UnreadCountsVectors>('unread-counts.json');
    const toSeen = (s: SeenSpec): SeenEntry => ({ at: s.at, ...(s.feedAt ? { feedAt: s.feedAt } : {}), ...(s.unread ? { unread: true as const } : {}) });
    for (const c of requireNonEmpty(v.mergeRemote, 'unread-counts mergeRemote')) {
      const merged = mergeRemoteSeen(c.local ? toSeen(c.local) : undefined, toSeen(c.remote));
      expect(merged !== null, c.name).toBe(c.expectedChanged);
      if (c.expected === null) {
        expect(merged, c.name).toBeNull();
      } else {
        expect(merged, c.name).not.toBeNull();
        expect(merged!.at, c.name).toBe(c.expected.at);
        expect(merged!.feedAt ?? 0, c.name).toBe(c.expected.feedAt ?? 0);
        expect(Boolean(merged!.unread), c.name).toBe(c.expected.unread);
      }
    }
    for (const c of requireNonEmpty(v.unreadCounts, 'unread-counts unreadCounts')) {
      const vaults: Vault[] = c.vaults.map((vs) => ({
        id: vs.id,
        name: vs.id,
        owner_id: c.accountId,
        lock: vs.lock ?? 'none',
        ai_access: 'off',
        created_at: 1,
        pin: null,
        hidden: vs.hidden ?? false,
        members: vs.members ?? 1,
        withheld: vs.withheld,
        archived_at: vs.archivedAt ?? null,
        my_alias_id: vs.myAliasId ?? null,
        notify: vs.notifyMode ? { mode: vs.notifyMode } : null,
        chat:
          vs.calmMode || vs.mutedKeywords || vs.telegramChat
            ? {
                ...(vs.calmMode || vs.mutedKeywords ? { feed: { calmMode: vs.calmMode, mutedKeywords: vs.mutedKeywords } } : {}),
                ...(vs.telegramChat
                  ? { telegram: { chat: vs.telegramChat, ...(vs.telegramSaved ? { saved: true as const } : {}) } }
                  : {}),
              }
            : null,
      }));
      const cards: Card[] = c.cards.map((cs): Card => {
        const content: JSONNode = cs.sealed
          ? { type: 'doc', content: [] }
          : { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: cs.id }] }] };
        const base = {
          id: cs.id,
          vaultId: cs.vaultId,
          title: cs.sealed ? '' : cs.id,
          content,
          tags: [] as string[],
          createdAt: cs.createdAt,
          updatedAt: cs.updatedAt ?? cs.createdAt,
          deleted: cs.deleted ?? false,
          seq: 1,
          ...(cs.archived ? { archived: true } : {}),
          ...(cs.template ? { template: true } : {}),
          ...(cs.authorId ? { author: { id: cs.authorId, name: cs.authorId } } : {}),
          ...(cs.isFeed ? { feed: { platform: 'rss' as const, externalId: cs.id, ...(cs.importedAt ? { importedAt: cs.importedAt } : {}) } } : {}),
        };
        if (cs.type === 'tag') return { ...base, type: 'tag', pinned: false };
        if (cs.type === 'todo') return { ...base, type: 'todo', status: 'open', due: null, completedAt: null };
        return { ...base, type: 'note' };
      });
      const lockedSet = new Set(c.locked);
      const index = buildIndex(cards, lockedSet);
      const sharedInto = new Map<string, string[]>(Object.entries(c.sharedInto));
      const seen: Record<string, SeenEntry> = {};
      for (const [vid, s] of Object.entries(c.seen)) seen[vid] = toSeen(s);
      const counts = unreadBySpace({
        index,
        sharedInto,
        vaults,
        locked: lockedSet,
        accountId: c.accountId,
        seen,
        readFeedIds: new Set(c.readFeedIds ?? []),
      });
      expect(Object.fromEntries(counts), c.name).toEqual(c.expected);
    }
  });

  it('matches spec/vectors/todos-and-repeat.json', () => {
    const v = loadJson<TodosAndRepeatVectors>('todos-and-repeat.json');
    for (const c of requireNonEmpty(v.isOverdue, 'todos isOverdue')) {
      const candidate = {
        id: 't1',
        vaultId: 'v1',
        type: c.card.type,
        title: 'Card',
        content: { type: 'doc', content: [] } as JSONNode,
        tags: [] as string[],
        createdAt: 1,
        updatedAt: 1,
        deleted: false,
        seq: 1,
        status: c.card.status,
        due: c.card.due,
        completedAt: null,
        ...(c.card.dueTime !== null ? { dueTime: c.card.dueTime } : {}),
        ...(c.card.waiting ? { waiting: true } : {}),
      };
      expect(isOverdue(candidate as unknown as TodoCard, c.today, c.now), c.name).toBe(c.expected);
    }
    for (const c of requireNonEmpty(v.completeTodo, 'todos completeTodo')) {
      const todo: TodoCard = {
        id: 't1',
        vaultId: 'v1',
        type: 'todo',
        title: 'Todo',
        content: { type: 'doc', content: [] },
        tags: [],
        createdAt: 1,
        updatedAt: 1,
        deleted: false,
        seq: 1,
        status: 'open',
        due: c.todo.due,
        completedAt: null,
        ...(c.todo.start !== null ? { start: c.todo.start } : {}),
        ...(c.todo.waiting ? { waiting: true } : {}),
        ...(c.todo.repeat !== null ? { repeat: c.todo.repeat } : {}),
      };
      const { patch } = completeTodo(todo, c.today);
      expect(patch.status ?? todo.status, `${c.name}: status`).toBe(c.expected.status);
      expect(patch.due !== undefined ? patch.due : todo.due, `${c.name}: due`).toBe(c.expected.due);
      expect(patch.start !== undefined ? patch.start : todo.start ?? null, `${c.name}: start`).toBe(c.expected.start);
      expect(patch.waiting !== undefined ? patch.waiting : Boolean(todo.waiting), `${c.name}: waiting`).toBe(c.expected.waiting);
    }
    for (const c of requireNonEmpty(v.firstDue, 'todos firstDue')) {
      expect(firstDue(c.repeat, c.today), `${c.repeat.unit}@${c.today}`).toBe(c.expected);
    }
    for (const c of requireNonEmpty(v.nextDue, 'todos nextDue')) {
      expect(nextDue(c.due, c.repeat, c.today), c.name).toBe(c.expected);
    }
    for (const c of requireNonEmpty(v.repeatFormatting, 'todos repeatFormatting')) {
      expect(repeatLabel(c.repeat), `${c.word}: label`).toBe(c.label);
      expect(repeatWord(c.repeat), `${c.word}: word`).toBe(c.word);
      expect(parseRepeat(c.word), `${c.word}: roundtrip`).toEqual(c.repeat);
    }
  });

  it('matches spec/vectors/notifications.json', () => {
    const v = loadJson<NotificationsVectors>('notifications.json');
    for (const c of requireNonEmpty(v.effectiveMode, 'notifications effectiveMode')) {
      const resolved = effectiveNotify(c.notifyMode ? { mode: c.notifyMode } : null, c.defaultMode);
      expect(resolved.mode, c.name).toBe(c.expected);
    }
    for (const c of requireNonEmpty(v.isQuietNow, 'notifications isQuietNow')) {
      const schedule: QuietSchedule = {
        start: c.quiet.start,
        end: c.quiet.end,
        ...(c.quiet.days !== null ? { days: c.quiet.days } : {}),
      };
      expect(isQuietNow(schedule, Date.parse(c.nowIso), c.timeZone), c.name).toBe(c.expected);
    }
    for (const c of requireNonEmpty(v.shouldNotify, 'notifications shouldNotify')) {
      const rawNotify: VaultNotify | null = c.notify
        ? {
            ...(c.notify.mode !== null ? { mode: c.notify.mode } : {}),
            ...(c.notify.throttleSeconds !== null ? { throttleSeconds: c.notify.throttleSeconds } : {}),
            ...(c.notify.mutedUntilIso !== null ? { mutedUntil: Date.parse(c.notify.mutedUntilIso) } : {}),
            ...(c.notify.quiet !== null
              ? {
                  quiet: {
                    start: c.notify.quiet.start,
                    end: c.notify.quiet.end,
                    ...(c.notify.quiet.days !== null ? { days: c.notify.quiet.days } : {}),
                  },
                }
              : {}),
            ...(c.notify.timeZone !== null ? { timeZone: c.notify.timeZone } : {}),
          }
        : null;
      const effective = effectiveNotify(rawNotify, c.defaultMode);
      const now = Date.parse(c.nowIso);
      const lastNotifiedAt = c.lastNotifiedAtIso !== null ? Date.parse(c.lastNotifiedAtIso) : null;
      expect(isMutedNow(effective, now, c.deviceTimeZone), `${c.name}: muted`).toBe(c.expectedMuted);
      expect(
        shouldNotifyVault(effective, {
          isReplyToMe: c.isReplyToMe,
          lastNotifiedAt,
          now,
          timeZone: c.deviceTimeZone,
        }),
        `${c.name}: shouldNotify`,
      ).toBe(c.expectedNotify);
    }
  });
});

describe('spec/vectors/feed-privacy.json', () => {
  interface SpaceCase {
    name: string;
    vault: Partial<Vault>;
    locked: boolean;
    expectedAi: boolean;
    expectedOpen: boolean;
    expectedPrivate: boolean;
  }
  const { spaces } = loadJson<{ spaces: SpaceCase[] }>('feed-privacy.json');

  it.each(requireNonEmpty(spaces, 'spaces'))('$name', (c) => {
    const vault: Vault = { id: 'v1', name: 'Feed', owner_id: 'u1', lock: 'none', pin: null, hidden: false, ai_access: 'off', created_at: 1, ...c.vault };
    expect(vaultAllowsFeedAi(vault)).toBe(c.expectedAi);
    expect(vaultIsOpenToFeedAi(vault)).toBe(c.expectedOpen);
    expect(unlockedPrivateFeedSpaces([vault], new Set(c.locked ? ['v1'] : []))).toEqual(c.expectedPrivate ? ['v1'] : []);
  });
});

describe('spec/vectors/feed-board-ai.json', () => {
  interface ToggleCase {
    name: string;
    enabled: boolean;
    sources: string[];
    known: string[];
    targets: string[];
    on: boolean;
    expectedEnabled: boolean;
    expectedSources: string[];
    expectedNoRoom: boolean;
  }
  const { toggles } = loadJson<{ toggles: ToggleCase[] }>('feed-board-ai.json');

  it.each(requireNonEmpty(toggles, 'toggles'))('$name', (c) => {
    const after = toggleBatchAutoSummarize(c.enabled, c.sources, c.known, c.targets, c.on);
    expect(after).toEqual({ enabled: c.expectedEnabled, sources: c.expectedSources });
    expect(c.on && noRoomForSources({ enabled: c.enabled, sources: c.sources }, after)).toBe(c.expectedNoRoom);
  });
});

describe('spec/vectors/feed-check-in.json', () => {
  const { now, labels, cases } = loadJson<{
    now: number;
    labels: Record<string, string>;
    cases: {
      name: string;
      profile: Partial<FeedTasteProfile>;
      allow?: string[];
      expected: { bucket: string; key: string; display: string; weight: number }[];
    }[];
  }>('feed-check-in.json');

  it.each(requireNonEmpty(cases, 'cases'))('$name', (c) => {
    const allow = c.allow && new Set(c.allow);
    const found = computeTasteCheckInSuggestions({ ...DEFAULT_FEED_TASTE_PROFILE, ...c.profile }, new Map(Object.entries(labels)), now, {
      allow: (s) => !allow || allow.has(`${s.bucket}:${s.key}`),
    });
    expect(found.map((s) => ({ bucket: s.bucket, key: s.key, display: s.display, weight: s.suggestedWeight }))).toEqual(c.expected);
  });
});

describe('spec/vectors/feed-filters.json', () => {
  const v = loadJson<{
    sources: { name: string; space: string; sensitive: string[]; feeds: CardFeedSource[]; expected: FeedSourceChoice[] }[];
    platforms: { name: string; present: FeedPlatform[]; expected: string[] }[];
    categoryLabels: { space: string | null; category: string; sourceKey: string | null; expected: string }[];
    categoryMatches: {
      filter: { category: string; sourceKey: string | null };
      category: string | null;
      sourceKey: string | null;
      expected: boolean;
    }[];
    tags: { name: string; tag: string; title: string; text: string; topics: string[]; expected: boolean }[];
    genders: { filter: FeedGenderFilter; platform: FeedPlatform; gender: 'M' | 'F' | 'D' | null; expected: boolean }[];
    topics: {
      name: string;
      now: number;
      windowMs: number;
      posts: { id: string; hoursAgo: number; labels: string[] }[];
      expected: { label: string; badge: string }[];
    }[];
  }>('feed-filters.json');

  it.each(requireNonEmpty(v.sources, 'sources'))('sources: $name', (c) => {
    expect(feedSourceChoices(c.feeds, c.space, { enabled: true, sensitiveSources: c.sensitive })).toEqual(c.expected);
  });
  it.each(requireNonEmpty(v.platforms, 'platforms'))('platforms: $name', (c) => {
    expect(feedPlatformChoices(new Set(c.present)).map((p) => p.label)).toEqual(c.expected);
  });
  it.each(requireNonEmpty(v.categoryLabels, 'categoryLabels'))('$sourceKey in $space says $expected', (c) => {
    expect(formatFeedCategoryFilterLabel({ category: c.category, sourceKey: c.sourceKey ?? undefined }, c.space)).toBe(c.expected);
  });
  it.each(requireNonEmpty(v.categoryMatches, 'categoryMatches'))('$filter with $category of $sourceKey', (c) => {
    const filter = { category: c.filter.category, sourceKey: c.filter.sourceKey ?? undefined };
    expect(matchesFeedCategoryFilter(filter, c.category, c.sourceKey)).toBe(c.expected);
  });
  it.each(requireNonEmpty(v.tags, 'tags'))('tags: $name', (c) => {
    const content = { type: 'doc', content: [{ type: 'paragraph', content: c.text ? [{ type: 'text', text: c.text }] : [] }] } as NoteCard['content'];
    expect(matchesFeedTopicFilter(c.tag, { title: c.title, content, feed: { platform: 'dcard', dcardTopics: c.topics } })).toBe(c.expected);
  });
  it.each(requireNonEmpty(v.genders, 'genders'))('$gender of $platform for "$filter"', (c) => {
    expect(matchesFeedGenderFilter(c.filter, { feed: { platform: c.platform, dcardAuthorGender: c.gender ?? undefined } })).toBe(c.expected);
  });
  it.each(requireNonEmpty(v.topics, 'topics'))('topics: $name', (c) => {
    const cards = c.posts.map((p) => ({ id: p.id, createdAt: c.now - p.hoursAgo * 3_600_000, feed: { platform: 'rss' } }) as NoteCard);
    const ai = new Map(c.posts.map((p) => [p.id, { labels: p.labels } as FeedCardAi]));
    expect(computeLabelTrends(cards, ai, c.now, c.windowMs).map((t) => ({ label: t.label, badge: feedTrendBadge(t) }))).toEqual(c.expected);
  });
});

describe('spec/vectors/feed-mute.json', () => {
  const { cases } = loadJson<{
    cases: {
      name: string;
      feed: { author?: string; source?: string };
      text: string;
      mutedAuthors?: string[];
      mutedKeywords?: string[];
      reason: string | null;
    }[];
  }>('feed-mute.json');

  it.each(requireNonEmpty(cases, 'cases'))('$name', (c) => {
    const settings: SpaceFeedSettings = { enabled: true, mutedAuthors: c.mutedAuthors, mutedKeywords: c.mutedKeywords };
    expect(feedMuteReason(c.feed, c.text, settings)).toBe(c.reason);
  });
});

describe('spec/vectors/feed-algorithm-page.json', () => {
  const { pace, learned, allOn } = loadJson<{
    pace: { name: string; budget: FeedReadingBudget; dailyReads: number; pace: string }[];
    learned: { now: number; stats: Record<string, FeedSourceStat>; expected: Record<string, number> };
    allOn: { name: string; enabled: boolean; sources: string[]; keys: string[]; expected: boolean }[];
  }>('feed-algorithm-page.json');

  it.each(requireNonEmpty(pace, 'pace'))('pace: $name', (c) => {
    expect(computeAdaptiveReadingPace(c.budget)).toMatchObject({ dailyReads: c.dailyReads, pace: c.pace });
  });
  it('learned board scores', () => {
    expect(learnedSourceScores(learned.stats, learned.now)).toEqual(learned.expected);
  });
  it.each(requireNonEmpty(allOn, 'allOn'))('all on: $name', (c) => {
    expect(allSourcesOn(c.enabled, c.sources, c.keys)).toBe(c.expected);
  });
});

describe('spec/vectors/feed-source-settings.json', () => {
  const { synced, dcardBoards, dcardSettings, pttFilters, dcardNames } = loadJson<{
    synced: { name: string; at: number | null; now: number; expected: string }[];
    dcardBoards: { name: string; picked: string[]; typed: string; boards: string[]; invalid: string | null }[];
    dcardSettings: { name: string; feed: SpaceFeedSettings; expected: SpaceFeedSettings }[];
    pttFilters: { name: string; url: string; expected: string }[];
    dcardNames: { alias: string; expected: string }[];
  }>('feed-source-settings.json');

  it.each(requireNonEmpty(synced, 'synced'))('synced: $name', (c) => {
    expect(formatSyncedAgo(c.at, c.now)).toBe(c.expected);
  });
  it.each(requireNonEmpty(dcardBoards, 'dcardBoards'))('Dcard boards: $name', (c) => {
    expect(dcardBoardChoice(c.picked, c.typed)).toEqual({ boards: c.boards, invalid: c.invalid });
  });
  it.each(requireNonEmpty(dcardSettings, 'dcardSettings'))('Dcard settings: $name', (c) => {
    expect(parseVaultChatSettings({ feed: c.feed })?.feed).toEqual(c.expected);
  });
  it.each(requireNonEmpty(pttFilters, 'pttFilters'))('PTT filters: $name', (c) => {
    expect(formatPttFilterSummary(parsePttBoardUrl(c.url)!)).toBe(c.expected);
  });
  it.each(requireNonEmpty(dcardNames, 'dcardNames'))('Dcard name: $alias', (c) => {
    expect(dcardForumDisplayName(c.alias)).toBe(c.expected);
  });
});

describe('spec/vectors/feed-new-space.json', () => {
  const { cases } = loadJson<{
    cases: {
      name: string;
      choice: { source: FeedSourcePresetId; pttBoards?: string[]; pttTyped?: string; dcardBoards?: string[]; dcardTyped?: string; url?: string; subreddit?: string; name?: string };
      suggested: string;
      space?: string;
      feeds?: { kind: string; platform: string; pttBoard?: string; url?: string; title?: string }[];
      problem?: string;
    }[];
  }>('feed-new-space.json');

  it.each(requireNonEmpty(cases, 'cases'))('$name', ({ choice, ...c }) => {
    const input = {
      presetId: choice.source,
      pttBoards: choice.pttBoards,
      pttBoard: choice.pttTyped,
      dcardForums: choice.dcardBoards,
      dcardForum: choice.dcardTyped,
      url: choice.url,
      subreddit: choice.subreddit,
      spaceName: choice.name,
    };
    expect(suggestFeedSpaceName(choice.source, input)).toBe(c.suggested);
    const built = buildFeedSpacePayload(input);
    if (!built.ok) return expect(built.error).toBe(c.problem);
    expect(c.problem).toBeUndefined();
    expect(built.spaceName).toBe(c.space);
    expect(built.feeds.map(({ kind, platform, pttBoard, url, title }) => ({ kind, platform, pttBoard, url, title }))).toEqual(c.feeds);
  });
});

describe('spec/vectors/space-picker.json', () => {
  const v = loadJson<{
    spaces: { id: string; name: string; members?: number; pinned_at?: number; encrypted?: boolean }[];
    folders: ChatFolder[];
    tabs: { name: string; spaces: string[]; expected: [string, string, number][] }[];
    cases: { name: string; folder: string; query: string; expected: string[] }[];
    about: { space: string; expected: string }[];
  }>('space-picker.json');
  const spaces = v.spaces.map(({ encrypted, ...s }) => ({ ...s, encryption: encrypted ? {} : null }) as unknown as Vault);

  it.each(requireNonEmpty(v.tabs, 'tabs'))('tabs: $name', (c) => {
    const tabs = buildSpacePickerFolders(spaces.filter((s) => c.spaces.includes(s.id)), v.folders);
    expect(tabs.map((t) => [t.id, t.label, t.count])).toEqual(c.expected);
  });
  it.each(requireNonEmpty(v.cases, 'cases'))('$name', (c) => {
    expect(filterSpacePickerDestinations(spaces, c.folder, v.folders, c.query).map((s) => s.id)).toEqual(c.expected);
  });
  it.each(requireNonEmpty(v.about, 'about'))('about $space', (c) => {
    expect(spaceMetaSummary(spaces.find((s) => s.id === c.space)!)).toBe(c.expected);
  });
});

describe('spec/vectors/feed-post-media.json', () => {
  interface PostCase {
    name: string;
    card: Pick<NoteCard, 'title' | 'content' | 'feed'>;
    lines: string[];
    savedUrls: string[];
    expectedLinks: string[];
    expectedCarded: boolean[];
    expectedPhotos: string[];
    expectedSaved: Pick<NoteCard, 'content' | 'feed'>;
  }
  const { posts } = loadJson<{ posts: PostCase[] }>('feed-post-media.json');

  it.each(requireNonEmpty(posts, 'posts'))('$name', (c) => {
    const links = linksToCard(c.card);
    expect(links).toEqual(c.expectedLinks);
    const carded = new Set(links.slice(0, MAX_LINK_CARDS).map(linkCardKey));
    expect(c.lines.map((line) => isOnlyCardedLinks(line, carded))).toEqual(c.expectedCarded);
    expect(collectFeedEntryPhotoUrls(c.card)).toEqual(c.expectedPhotos);
    const nodes = c.savedUrls.map((_, i) => ({ type: 'photo', attrs: { id: `p${i}` } }));
    expect(withSavedPhotos(c.card, nodes, new Set(c.savedUrls))).toEqual(c.expectedSaved);
  });
});
