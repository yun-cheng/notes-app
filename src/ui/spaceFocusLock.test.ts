import { describe, expect, it } from 'vitest';
import { lockAfterMs, locksOnSpaceLeave } from './displayPrefs';
import { focusedVaultForLocation, focusedVaultForRoute, isStagingRouteForLock, spaceFocusLockAction } from './spaceFocusLock';

describe('displayPrefs lockAfter: space', () => {
  it('uses no idle timer and enables space-leave locking', () => {
    expect(lockAfterMs({ lockAfter: 'space' })).toBeNull();
    expect(locksOnSpaceLeave({ lockAfter: 'space' })).toBe(true);
    expect(locksOnSpaceLeave({ lockAfter: '5' })).toBe(false);
    expect(locksOnSpaceLeave({ lockAfter: 'leave' })).toBe(false);
  });
});

describe('focusedVaultForRoute', () => {
  const cardVault = (id: string) => (id === 'c1' ? 'v-secret' : null);

  it('recognizes space journal, layouts, archive, trash, history, settings, and entry pages', () => {
    expect(focusedVaultForRoute('/journal', '?vault=v-secret', cardVault)).toBe('v-secret');
    expect(focusedVaultForRoute('/archive', '?vault=v-secret', cardVault)).toBe('v-secret');
    expect(focusedVaultForRoute('/calendar', '?vault=v-secret', cardVault)).toBe('v-secret');
    expect(focusedVaultForRoute('/photos', '?vault=v-secret', cardVault)).toBe('v-secret');
    expect(focusedVaultForRoute('/trash', '?vault=v-secret', cardVault)).toBe('v-secret');
    expect(focusedVaultForRoute('/history', '?vault=v-secret', cardVault)).toBe('v-secret');
    expect(focusedVaultForRoute('/vault/v-secret', '', cardVault)).toBe('v-secret');
    expect(focusedVaultForRoute('/vault/v-secret/privacy', '', cardVault)).toBe('v-secret');
    expect(focusedVaultForRoute('/vault/v-secret/feeds', '', cardVault)).toBe('v-secret');
    expect(focusedVaultForRoute('/card/c1', '', cardVault)).toBe('v-secret');
    expect(focusedVaultForRoute('/card/c1/history', '', cardVault)).toBe('v-secret');
    expect(focusedVaultForRoute('/journal/c1', '', cardVault)).toBe('v-secret');
  });

  it('returns null for across-spaces and app-level routes', () => {
    expect(focusedVaultForRoute('/journal', '', cardVault)).toBeNull();
    expect(focusedVaultForRoute('/journal', '?status=today', cardVault)).toBeNull();
    expect(focusedVaultForRoute('/calendar', '?vault=v-secret&across=1', cardVault)).toBeNull();
    expect(focusedVaultForRoute('/search', '', cardVault)).toBeNull();
    expect(focusedVaultForRoute('/settings/privacy', '', cardVault)).toBeNull();
    expect(focusedVaultForRoute('/vaults/spaces', '', cardVault)).toBeNull();
  });

  it('does not throw on malformed percent-encoded segments', () => {
    expect(focusedVaultForRoute('/vault/%E0%A4%A', '', cardVault)).toBe('%E0%A4%A');
    expect(focusedVaultForRoute('/card/%ZZ', '', cardVault)).toBeNull();
  });

  it('tracks EntrySheet focus over both a space and across-spaces views', () => {
    // Entry sheet opened from Space A for a card belonging to another vault keeps Space A focused.
    expect(
      focusedVaultForLocation({ pathname: '/journal/c1', search: '' }, { pathname: '/journal', search: '?vault=v-host' }, cardVault),
    ).toBe('v-host');

    // Entry sheet opened over Today/Search focuses the card's vault, then drops back to null when dismissed.
    const opened = focusedVaultForLocation({ pathname: '/journal/c1', search: '' }, { pathname: '/journal', search: '?status=today' }, cardVault);
    expect(opened).toBe('v-secret');
    const dismissed = focusedVaultForLocation({ pathname: '/journal', search: '?status=today' }, undefined, cardVault);
    expect(dismissed).toBeNull();
    expect(spaceFocusLockAction({ enabled: true, wasEnabled: true, prevFocused: opened, nextFocused: dismissed, isStaging: false })).toEqual({
      kind: 'lock-except',
      keepVaultId: null,
    });
  });
});

describe('spaceFocusLockAction', () => {
  it('does nothing when disabled', () => {
    expect(spaceFocusLockAction({ enabled: false, wasEnabled: false, prevFocused: 'v1', nextFocused: 'v2', isStaging: false })).toEqual({ kind: 'none' });
  });

  it('locks unfocused spaces immediately when turned on', () => {
    expect(spaceFocusLockAction({ enabled: true, wasEnabled: false, prevFocused: null, nextFocused: null, isStaging: true })).toEqual({
      kind: 'lock-except',
      keepVaultId: null,
    });
    expect(spaceFocusLockAction({ enabled: true, wasEnabled: false, prevFocused: 'v1', nextFocused: 'v1', isStaging: false })).toEqual({
      kind: 'lock-except',
      keepVaultId: 'v1',
    });
  });

  it('keeps the focused space unlocked across its own sub-views', () => {
    expect(spaceFocusLockAction({ enabled: true, wasEnabled: true, prevFocused: 'v1', nextFocused: 'v1', isStaging: false })).toEqual({
      kind: 'lock-except',
      keepVaultId: 'v1',
    });
  });

  it('locks the previous space immediately when switching spaces or leaving to Settings/SpacesHome', () => {
    expect(spaceFocusLockAction({ enabled: true, wasEnabled: true, prevFocused: 'v1', nextFocused: 'v2', isStaging: false })).toEqual({
      kind: 'lock-except',
      keepVaultId: 'v2',
    });
    expect(spaceFocusLockAction({ enabled: true, wasEnabled: true, prevFocused: 'v1', nextFocused: null, isStaging: true })).toEqual({
      kind: 'lock-except',
      keepVaultId: null,
    });
  });

  it('preserves a hidden space unlocked on a staging route until entering another space or across-spaces view', () => {
    expect(isStagingRouteForLock('/vaults/spaces', '')).toBe(true);
    expect(isStagingRouteForLock('/vaults/hidden', '')).toBe(true);
    expect(isStagingRouteForLock('/vaults/new', '')).toBe(true);
    expect(isStagingRouteForLock('/settings/privacy', '')).toBe(true);
    expect(isStagingRouteForLock('/journal', '')).toBe(true);
    expect(isStagingRouteForLock('/search', '')).toBe(false);
    expect(isStagingRouteForLock('/journal', '?status=today')).toBe(false);

    // Staging -> staging (e.g. /vaults/hidden -> /vaults/spaces) keeps freshly unlocked hidden space open.
    expect(spaceFocusLockAction({ enabled: true, wasEnabled: true, prevFocused: null, nextFocused: null, isStaging: true })).toEqual({ kind: 'none' });
    // Staging -> Search locks all open spaces.
    expect(spaceFocusLockAction({ enabled: true, wasEnabled: true, prevFocused: null, nextFocused: null, isStaging: false })).toEqual({ kind: 'lock-all' });
    // Staging -> entering a different space keeps only that space.
    expect(spaceFocusLockAction({ enabled: true, wasEnabled: true, prevFocused: null, nextFocused: 'v2', isStaging: false })).toEqual({
      kind: 'lock-except',
      keepVaultId: 'v2',
    });
  });
});
