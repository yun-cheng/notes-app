/**
 * Shared feature flag schema used by Server, `/admin`, Web, Android, and Apple.
 *
 * Two layers:
 * 1. Developer flags (owner-managed in `/admin`): `'on' | 'owner' | 'off'` for live kill switches & staged rollouts.
 * 2. User feature toggles (in Settings -> Features, synced across devices): ONLY specialized features with real UI
 *    surface area or learning curve. Everyday basics (Journal, Notes/Todos, Photos, Links, Files, Map, Stickers,
 *    and simple 1-tap Voice/Video calls) stay always on for users.
 *
 * Turning a feature off only hides its UI — never deletes data.
 */

export const USER_FEATURE_KEYS = ['boards', 'planning', 'meetings', 'templates', 'private_spaces'] as const;
export type UserFeatureKey = (typeof USER_FEATURE_KEYS)[number];

export const DEV_FEATURE_KEYS = ['calls', 'ai_mcp', 'photo_ai', 'telegram_sync', 'integrations'] as const;
export type DevFeatureKey = (typeof DEV_FEATURE_KEYS)[number];

export const ALL_FEATURE_KEYS = [...USER_FEATURE_KEYS, ...DEV_FEATURE_KEYS] as const;
export type FeatureKey = (typeof ALL_FEATURE_KEYS)[number];

export const DEVELOPER_FLAG_MODES = ['on', 'owner', 'off'] as const;
export type DeveloperFlagMode = (typeof DEVELOPER_FLAG_MODES)[number];

export const USER_FEATURE_SET: ReadonlySet<string> = new Set(USER_FEATURE_KEYS);
export const ALL_FEATURE_SET: ReadonlySet<string> = new Set(ALL_FEATURE_KEYS);
export const DEVELOPER_FLAG_MODE_SET: ReadonlySet<string> = new Set(DEVELOPER_FLAG_MODES);

export interface FeatureMeta {
  key: FeatureKey;
  title: string;
  description: string;
  userToggleable: boolean;
}

export const FEATURE_META: readonly FeatureMeta[] = [
  {
    key: 'boards',
    title: 'Project Boards',
    description: 'Kanban board layout and tag-group columns for organizing work.',
    userToggleable: true,
  },
  {
    key: 'planning',
    title: 'Timeline & Planning',
    description: 'Calendar and Timeline views in the sidebar and space layout switcher.',
    userToggleable: true,
  },
  {
    key: 'meetings',
    title: 'Meeting Tools',
    description: 'Drop-in voice rooms, external guest links, screen sharing, captions, and host moderation. Simple voice & video calls always stay on.',
    userToggleable: true,
  },
  {
    key: 'templates',
    title: 'Templates',
    description: 'Reusable note and checklist templates.',
    userToggleable: true,
  },
  {
    key: 'private_spaces',
    title: 'Private & Encrypted Spaces',
    description: 'PIN locks, end-to-end encryption recovery keys, and hidden spaces.',
    userToggleable: true,
  },
  {
    key: 'calls',
    title: 'Voice & Video Calls (global)',
    description: 'Developer kill switch for all voice and video calling across the app.',
    userToggleable: false,
  },
  {
    key: 'ai_mcp',
    title: 'AI & MCP Connector (global)',
    description: 'Developer kill switch for MCP / AI app settings and OAuth.',
    userToggleable: false,
  },
  {
    key: 'photo_ai',
    title: 'AI Photo Search (global)',
    description: 'Developer kill switch for Workers AI photo scanning and semantic search.',
    userToggleable: false,
  },
  {
    key: 'telegram_sync',
    title: 'Telegram Live Sync (global)',
    description: 'Off stops every app writing to Telegram, within minutes: new messages, edits, reactions and deletes.',
    userToggleable: false,
  },
  {
    key: 'integrations',
    title: 'External Integrations (global)',
    description: 'Developer kill switch for Notion, Google Photos, and Calendar sync.',
    userToggleable: false,
  },
] as const;

export const USAGE_GOALS = [
  {
    id: 'simple',
    label: 'Simple notes & chat',
    hint: 'Keep it calm — hides boards, timeline, meeting tools, templates, and locks',
    enables: [] as readonly UserFeatureKey[],
  },
  {
    id: 'projects',
    label: 'Projects & planning',
    hint: 'Project Boards, Calendar & Timeline',
    enables: ['boards', 'planning'] as readonly UserFeatureKey[],
  },
  {
    id: 'meetings',
    label: 'Team meetings',
    hint: 'Screen sharing, guest call links, voice rooms & moderation',
    enables: ['meetings'] as readonly UserFeatureKey[],
  },
  {
    id: 'templates',
    label: 'Reusable templates',
    hint: 'Checklists and repeat note templates',
    enables: ['templates'] as readonly UserFeatureKey[],
  },
  {
    id: 'private',
    label: 'Private & locked spaces',
    hint: 'PIN locks, end-to-end encryption & hidden spaces',
    enables: ['private_spaces'] as readonly UserFeatureKey[],
  },
] as const;

export type UsageGoalId = (typeof USAGE_GOALS)[number]['id'];
export const USAGE_GOAL_SET: ReadonlySet<string> = new Set(USAGE_GOALS.map((g) => g.id));

export type ServerFeatureFlags = Record<FeatureKey, DeveloperFlagMode>;
export type UserFeatureOverrides = Partial<Record<UserFeatureKey, boolean>>;
export type ResolvedFeatures = Record<FeatureKey, boolean>;

export interface UserFeaturesState {
  resolved: ResolvedFeatures;
  /** Whether each feature is permitted by server developer flags for this user (independent of user opt-outs). */
  serverAllowed: ResolvedFeatures;
  serverFlags: ServerFeatureFlags;
  overrides: UserFeatureOverrides;
  goals: UsageGoalId[];
}

export function defaultServerFeatureFlags(): ServerFeatureFlags {
  return {
    boards: 'on',
    planning: 'on',
    meetings: 'on',
    templates: 'on',
    private_spaces: 'on',
    calls: 'on',
    ai_mcp: 'on',
    photo_ai: 'on',
    telegram_sync: 'on',
    integrations: 'on',
  };
}

export function defaultResolvedFeatures(): ResolvedFeatures {
  return {
    boards: true,
    planning: true,
    meetings: true,
    templates: true,
    private_spaces: true,
    calls: true,
    ai_mcp: true,
    photo_ai: true,
    telegram_sync: true,
    integrations: true,
  };
}

/** Whether a server developer flag allows the feature for this user (ignoring user overrides). */
export function isAllowedByServer(mode: DeveloperFlagMode | undefined, isOwner: boolean): boolean {
  const effective = mode ?? 'on';
  if (effective === 'off') return false;
  if (effective === 'owner') return isOwner;
  return true;
}

/** Computes which features are permitted by server developer flags for this user. */
export function resolveServerAllowed(serverFlags: Partial<ServerFeatureFlags>, isOwner: boolean): ResolvedFeatures {
  const out = defaultResolvedFeatures();
  for (const key of ALL_FEATURE_KEYS) {
    out[key] = isAllowedByServer(serverFlags[key], isOwner);
  }
  if (!out.calls) out.meetings = false;
  return out;
}

/** Resolves effective on/off booleans for every feature given server developer flags and user overrides. */
export function resolveFeatures(
  serverFlags: Partial<ServerFeatureFlags>,
  overrides: UserFeatureOverrides,
  isOwner: boolean,
): ResolvedFeatures {
  const allowed = resolveServerAllowed(serverFlags, isOwner);
  const out = defaultResolvedFeatures();
  for (const key of ALL_FEATURE_KEYS) {
    if (!allowed[key]) {
      out[key] = false;
      continue;
    }
    if (USER_FEATURE_SET.has(key)) {
      const userKey = key as UserFeatureKey;
      out[key] = overrides[userKey] !== false;
    } else {
      out[key] = true;
    }
  }
  if (!out.calls) out.meetings = false;
  return out;
}

/** Derives currently active usage goal IDs directly from effective user-toggleable feature booleans. */
export function activeGoalsFromResolved(resolved: ResolvedFeatures): UsageGoalId[] {
  const active: UsageGoalId[] = [];
  for (const goal of USAGE_GOALS) {
    if (goal.id === 'simple') continue;
    if (goal.enables.length > 0 && goal.enables.every((k) => resolved[k])) {
      active.push(goal.id);
    }
  }
  if (active.length === 0 && USER_FEATURE_KEYS.every((k) => !resolved[k])) {
    return ['simple'];
  }
  return active;
}

/** Computes user feature overrides from a set of selected usage goals. */
export function overridesFromGoals(goals: readonly UsageGoalId[]): UserFeatureOverrides {
  const clean = goals.filter((g) => USAGE_GOAL_SET.has(g));
  const enabled = new Set<UserFeatureKey>();
  for (const id of clean) {
    const goal = USAGE_GOALS.find((g) => g.id === id);
    if (goal) {
      for (const k of goal.enables) enabled.add(k);
    }
  }
  const next: UserFeatureOverrides = {};
  for (const key of USER_FEATURE_KEYS) {
    next[key] = enabled.has(key);
  }
  return next;
}

/** Sanitizes untrusted user overrides to valid `UserFeatureKey -> boolean` entries only. */
export function sanitizeUserOverrides(raw: unknown): UserFeatureOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: UserFeatureOverrides = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (USER_FEATURE_SET.has(k) && typeof v === 'boolean') {
      out[k as UserFeatureKey] = v;
    }
  }
  return out;
}

/** Sanitizes untrusted usage goals to valid `UsageGoalId[]`. */
export function sanitizeUsageGoals(raw: unknown): UsageGoalId[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<UsageGoalId>();
  for (const item of raw) {
    if (typeof item === 'string' && USAGE_GOAL_SET.has(item)) {
      seen.add(item as UsageGoalId);
    }
  }
  // If any specialized goal is picked alongside 'simple', drop 'simple'.
  if (seen.size > 1 && seen.has('simple')) seen.delete('simple');
  return [...seen];
}
