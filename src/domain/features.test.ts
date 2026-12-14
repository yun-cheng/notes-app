import { describe, expect, it } from 'vitest';
import {
  activeGoalsFromResolved,
  defaultResolvedFeatures,
  defaultServerFeatureFlags,
  overridesFromGoals,
  resolveFeatures,
  resolveServerAllowed,
  sanitizeUsageGoals,
  sanitizeUserOverrides,
} from './features';

describe('feature flags domain', () => {
  it('resolves defaults, user overrides, and developer kill switches / owner gates', () => {
    const flags = {
      ...defaultServerFeatureFlags(),
      boards: 'owner' as const,
      templates: 'off' as const,
    };

    // Non-owner cannot see owner-only or off flags even if user override is true.
    const regular = resolveFeatures(flags, { boards: true, templates: true, planning: false }, false);
    expect(regular.boards).toBe(false);
    expect(regular.templates).toBe(false);
    expect(regular.planning).toBe(false);
    expect(regular.meetings).toBe(true);
    expect(regular.private_spaces).toBe(true);

    // Owner sees owner-only flags unless they explicitly opt out, and still respects global 'off'.
    const owner = resolveFeatures(flags, { boards: true, templates: true, planning: false }, true);
    expect(owner.boards).toBe(true);
    expect(owner.templates).toBe(false);
    expect(owner.planning).toBe(false);

    // Killing global calls also turns off meeting tools.
    const noCalls = resolveFeatures({ ...defaultServerFeatureFlags(), calls: 'off' }, { meetings: true }, true);
    expect(noCalls.calls).toBe(false);
    expect(noCalls.meetings).toBe(false);
    expect(resolveServerAllowed({ ...defaultServerFeatureFlags(), calls: 'off' }, true).meetings).toBe(false);
    expect(resolveServerAllowed(flags, false).boards).toBe(false);
    expect(resolveServerAllowed(flags, true).boards).toBe(true);
  });

  it('derives active goal chips from resolved features so toggling a single goal only changes that goal', () => {
    const allOn = defaultResolvedFeatures();
    expect(activeGoalsFromResolved(allOn)).toEqual(['projects', 'meetings', 'templates', 'private']);

    const onlySimple = { ...allOn, boards: false, planning: false, meetings: false, templates: false, private_spaces: false };
    expect(activeGoalsFromResolved(onlySimple)).toEqual(['simple']);

    const withoutProjects = { ...allOn, boards: false, planning: false };
    expect(activeGoalsFromResolved(withoutProjects)).toEqual(['meetings', 'templates', 'private']);
  });

  it('maps multi-select usage goals cleanly to user overrides', () => {
    expect(overridesFromGoals(['simple'])).toEqual({
      boards: false,
      planning: false,
      meetings: false,
      templates: false,
      private_spaces: false,
    });

    expect(overridesFromGoals(['projects', 'meetings'])).toEqual({
      boards: true,
      planning: true,
      meetings: true,
      templates: false,
      private_spaces: false,
    });
  });

  it('sanitizes untrusted overrides and goals', () => {
    expect(sanitizeUserOverrides({ boards: false, calls: false, unknown: true, planning: 'yes' })).toEqual({
      boards: false,
    });
    expect(sanitizeUsageGoals(['simple', 'projects', 'bogus', 'projects'])).toEqual(['projects']);
  });
});
