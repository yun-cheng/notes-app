import { useSyncExternalStore } from 'react';
import {
  defaultResolvedFeatures,
  defaultServerFeatureFlags,
  resolveFeatures,
  resolveServerAllowed,
  sanitizeUsageGoals,
  sanitizeUserOverrides,
  type FeatureKey,
  type UsageGoalId,
  type UserFeatureOverrides,
  type UserFeaturesState,
} from '../domain/features';
import { fetchUserFeatures, updateUserFeatures } from '../sync/http';

/**
 * Per-account reactive feature flags store (backed by `GET/PUT /api/me/features` with localStorage cache
 * for offline-first startup without UI flicker).
 */

const STORAGE_PREFIX = 'notes:features:';

function defaultState(): UserFeaturesState {
  return {
    resolved: defaultResolvedFeatures(),
    serverAllowed: defaultResolvedFeatures(),
    serverFlags: defaultServerFeatureFlags(),
    overrides: {},
    goals: [],
  };
}

let activeAccountId: string | null = null;
let currentState: UserFeaturesState = defaultState();
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function loadCached(accountId: string): UserFeaturesState {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(`${STORAGE_PREFIX}${accountId}`) : null;
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw) as Partial<UserFeaturesState>;
    const serverFlags = { ...defaultServerFeatureFlags(), ...(parsed.serverFlags ?? {}) };
    const overrides = sanitizeUserOverrides(parsed.overrides);
    const goals = sanitizeUsageGoals(parsed.goals);
    const serverAllowed = parsed.serverAllowed
      ? { ...defaultResolvedFeatures(), ...parsed.serverAllowed }
      : resolveServerAllowed(serverFlags, false);
    const resolved = parsed.resolved ? { ...defaultResolvedFeatures(), ...parsed.resolved } : resolveFeatures(serverFlags, overrides, false);
    return { resolved, serverAllowed, serverFlags, overrides, goals };
  } catch {
    return defaultState();
  }
}

function saveCached(accountId: string, state: UserFeaturesState) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${STORAGE_PREFIX}${accountId}`, JSON.stringify(state));
    }
  } catch {
    // Storage unavailable or full.
  }
}

/** Removes cached feature state from localStorage (e.g. when deleting an account). */
export function forgetFeaturesCache(accountId: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(`${STORAGE_PREFIX}${accountId}`);
    }
  } catch {
    // Ignore storage errors.
  }
}

/** Switches the active account and hydrates its cached features immediately, then refreshes from the server. */
export function setFeaturesAccount(accountId: string | null): void {
  if (activeAccountId === accountId) return;
  activeAccountId = accountId;
  askedAt = 0;
  currentState = accountId ? loadCached(accountId) : defaultState();
  emit();
  if (accountId) {
    void refreshFeatures();
  }
}

/** Hydrates feature state received directly from `/api/me` or `/api/me/features`. */
export function hydrateFeatures(accountId: string, state: UserFeaturesState): void {
  saveCached(accountId, state);
  if (activeAccountId === accountId) {
    currentState = state;
    emit();
  }
}

/** How long an answer about the owner's switches is good for, before something that can't be taken back. */
const ANSWER_GOOD_FOR = 5 * 60_000;
let askedAt = 0;

/**
 * Whether a feature is on, asking the server again when its last answer is old: for what can't be taken back, such as
 * writing to Telegram, so switching it off in /admin stops apps already open within minutes. Offline, the last answer
 * holds.
 */
export async function stillAllowed(key: FeatureKey): Promise<boolean> {
  if (Date.now() - askedAt > ANSWER_GOOD_FOR) {
    askedAt = Date.now();
    // Not held up by a server that doesn't answer.
    await Promise.race([refreshFeatures(), new Promise((r) => setTimeout(r, 5_000))]);
  }
  return isFeatureEnabled(key);
}

/** Refreshes the active account's feature state from `GET /api/me/features`. */
export async function refreshFeatures(): Promise<void> {
  const id = activeAccountId;
  if (!id) return;
  try {
    const next = await fetchUserFeatures();
    if (activeAccountId !== id) return;
    currentState = next;
    saveCached(id, next);
    emit();
  } catch {
    // Offline or unauthenticated; keep cached/default state.
  }
}

/** Updates the signed-in user's feature overrides and/or usage goals optimistically and persists to the server. */
export async function saveFeaturePreferences(patch: {
  overrides?: UserFeatureOverrides;
  goals?: UsageGoalId[];
}): Promise<UserFeaturesState> {
  const id = activeAccountId;
  const prev = currentState;
  const mergedOverrides = patch.overrides !== undefined ? { ...prev.overrides, ...patch.overrides } : prev.overrides;
  const nextGoals = patch.goals !== undefined ? sanitizeUsageGoals(patch.goals) : prev.goals;
  const optimisticResolved = { ...prev.resolved };
  for (const [k, v] of Object.entries(mergedOverrides)) {
    const key = k as FeatureKey;
    if (prev.serverAllowed[key]) {
      optimisticResolved[key] = v !== false;
    }
  }
  if (!optimisticResolved.calls) optimisticResolved.meetings = false;

  currentState = {
    ...prev,
    overrides: mergedOverrides,
    goals: nextGoals,
    resolved: optimisticResolved,
  };
  if (id) saveCached(id, currentState);
  emit();

  try {
    const saved = await updateUserFeatures({ overrides: mergedOverrides, goals: nextGoals });
    if (activeAccountId === id) {
      currentState = saved;
      if (id) saveCached(id, saved);
      emit();
    }
    return saved;
  } catch (err) {
    if (activeAccountId === id) {
      currentState = prev;
      if (id) saveCached(id, prev);
      emit();
    }
    throw err;
  }
}

export function getFeaturesState(): UserFeaturesState {
  return currentState;
}

export function isFeatureEnabled(key: FeatureKey): boolean {
  return currentState.resolved[key];
}

export function useFeatures(): UserFeaturesState {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => currentState,
    defaultState,
  );
}

export function useFeature(key: FeatureKey): boolean {
  return useFeatures().resolved[key];
}
