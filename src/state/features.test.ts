import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defaultResolvedFeatures, defaultServerFeatureFlags, type UserFeaturesState } from '../domain/features';

const fetchUserFeatures = vi.hoisted(() => vi.fn());
vi.mock('../sync/http', () => ({ fetchUserFeatures, updateUserFeatures: vi.fn() }));

const { hydrateFeatures, setFeaturesAccount, stillAllowed } = await import('./features');

const answer = (on: boolean): UserFeaturesState => ({
  resolved: { ...defaultResolvedFeatures(), telegram_sync: on },
  serverAllowed: { ...defaultResolvedFeatures(), telegram_sync: on },
  serverFlags: defaultServerFeatureFlags(),
  overrides: {},
  goals: [],
});

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  fetchUserFeatures.mockReset().mockResolvedValue(answer(true));
  setFeaturesAccount('ann');
});
afterEach(() => {
  setFeaturesAccount(null);
  vi.useRealTimers();
});

it('hears within minutes that a feature was switched off, without asking each time', async () => {
  expect(await stillAllowed('telegram_sync')).toBe(true);
  const asked = fetchUserFeatures.mock.calls.length;
  fetchUserFeatures.mockResolvedValue(answer(false));
  expect(await stillAllowed('telegram_sync')).toBe(true);
  expect(fetchUserFeatures).toHaveBeenCalledTimes(asked);
  vi.advanceTimersByTime(5 * 60_000 + 1);
  expect(await stillAllowed('telegram_sync')).toBe(false);
});

it('keeps the last answer offline, or when the server doesn’t answer', async () => {
  hydrateFeatures('ann', answer(false));
  fetchUserFeatures.mockRejectedValue(new Error('offline'));
  expect(await stillAllowed('telegram_sync')).toBe(false);
  vi.advanceTimersByTime(5 * 60_000 + 1);
  fetchUserFeatures.mockReturnValue(new Promise(() => undefined));
  const waiting = stillAllowed('telegram_sync');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await waiting).toBe(false);
});
