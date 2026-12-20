import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router';
import { parseFilter } from '../domain/stream';
import { useServices } from '../state/CardsContext';
import { locksOnSpaceLeave, useDisplayPrefs } from './displayPrefs';
import type { SheetState } from './paths';

export type FocusLockAction = { kind: 'none' } | { kind: 'lock-all' } | { kind: 'lock-except'; keepVaultId: string | null };

interface RouteLocationLike {
  pathname: string;
  search: string;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Resolves the single space currently in focus for a route (including its Settings, Archive, layouts, and entry
 * detail pages), or `null` when on an across-spaces or app-level route.
 */
export function focusedVaultForRoute(
  pathname: string,
  search: string,
  vaultOfCard: (cardId: string) => string | null,
): string | null {
  const vaultMatch = pathname.match(/^\/vault\/([^/]+)(?:\/[^/]+)?$/);
  if (vaultMatch) return safeDecode(vaultMatch[1]);

  const cardMatch = pathname.match(/^\/(?:card|journal)\/([^/]+)(?:\/history)?$/);
  if (cardMatch) {
    const filter = parseFilter(new URLSearchParams(search));
    if (filter.vaultId && !filter.across) return filter.vaultId;
    return vaultOfCard(safeDecode(cardMatch[1]));
  }

  const filter = parseFilter(new URLSearchParams(search));
  if (filter.vaultId && !filter.across) return filter.vaultId;
  return null;
}

/**
 * Resolves the focused space for a router location that may have a `background` page underneath an `EntrySheet`.
 * When opened from a space, the background space stays focused (so viewing a card shared into that space keeps it
 * unlocked); when opened over an across-spaces view (Today, Search), the sheet's entry vault is focused so closing
 * the sheet locks it again.
 */
export function focusedVaultForLocation(
  location: RouteLocationLike,
  background: RouteLocationLike | undefined,
  vaultOfCard: (cardId: string) => string | null,
): string | null {
  if (background) {
    const bgVault = focusedVaultForRoute(background.pathname, background.search, vaultOfCard);
    if (bgVault) return bgVault;
  }
  return focusedVaultForRoute(location.pathname, location.search, vaultOfCard);
}

/**
 * Routes where a hidden or newly created private space may be unlocked before entering it (so staying on them
 * when `prevFocused` was already `null` does not immediately re-lock the freshly unlocked space).
 */
export function isStagingRouteForLock(pathname: string, search: string): boolean {
  if (
    pathname === '/vaults' ||
    pathname === '/vaults/spaces' ||
    pathname === '/vaults/new' ||
    pathname === '/vaults/hidden' ||
    pathname === '/settings' ||
    pathname.startsWith('/settings/')
  ) {
    return true;
  }
  if (pathname === '/journal') {
    const f = parseFilter(new URLSearchParams(search));
    return !f.vaultId && !f.tagId && !f.status && !f.template && !f.when && !f.archived;
  }
  return false;
}

/**
 * Decides what to lock when "Lock after: Leaving the space" is active across a route transition.
 */
export function spaceFocusLockAction(input: {
  enabled: boolean;
  wasEnabled: boolean;
  prevFocused: string | null;
  nextFocused: string | null;
  isStaging: boolean;
}): FocusLockAction {
  if (!input.enabled) return { kind: 'none' };
  // Turning "Leaving the space" on immediately locks any open space that isn't currently focused.
  if (!input.wasEnabled) return { kind: 'lock-except', keepVaultId: input.nextFocused };
  // Leaving a space for any other space or non-space route locks it right away.
  if (input.prevFocused !== null && input.nextFocused !== input.prevFocused) {
    return { kind: 'lock-except', keepVaultId: input.nextFocused };
  }
  // Entering a space locks any other open space (e.g. a hidden space unlocked on a staging page).
  if (input.nextFocused !== null) {
    return { kind: 'lock-except', keepVaultId: input.nextFocused };
  }
  // Navigating to an across-spaces content view (Search, Today, Calendar, etc.) locks all open spaces.
  if (!input.isStaging) {
    return { kind: 'lock-all' };
  }
  return { kind: 'none' };
}

/**
 * Enforces "Lock after: Leaving the space" on SPA route and EntrySheet transitions.
 * Mounted at the signed-in root so `useLocation()` observes overlay sheet routes alongside `background`.
 */
export function SpaceFocusLock() {
  const location = useLocation();
  const background = (location.state as SheetState | null)?.background;
  const { locks, latest } = useServices();
  const prefs = useDisplayPrefs();
  const enabled = locksOnSpaceLeave(prefs);
  const prevFocusedRef = useRef<string | null>(null);
  const wasEnabledRef = useRef(false);

  const focused = focusedVaultForLocation(location, background, (cardId) => {
    const { index } = latest();
    return index.byId.get(cardId)?.vaultId ?? index.lockedCards.get(cardId) ?? null;
  });
  const baseLoc = background ?? location;
  const staging = isStagingRouteForLock(baseLoc.pathname, baseLoc.search);

  useEffect(() => {
    const action = spaceFocusLockAction({
      enabled,
      wasEnabled: wasEnabledRef.current,
      prevFocused: prevFocusedRef.current,
      nextFocused: focused,
      isStaging: staging,
    });
    prevFocusedRef.current = focused;
    wasEnabledRef.current = enabled;
    if (action.kind === 'lock-all') locks.lockAll();
    else if (action.kind === 'lock-except') locks.lockExcept(action.keepVaultId);
  }, [enabled, focused, staging, location.pathname, location.search, locks]);

  return null;
}
