/**
 * Pausing a bad version of an app (`/admin`): the server takes no changes from it, so it can do no more harm, and it
 * tells the person to update. What they write meanwhile stays on their device and goes up once they have.
 *
 * Each app says which it is with every request (`APP_HEADER`: "android 2026.12.29.15"). Only the server decides; the
 * apps only show what its answer says (`PAUSED_HEADER`).
 */
export const APP_HEADER = 'X-App-Version';
/** On every answer to a paused app: the owner's words, URL-encoded, or "1" when there are none. */
export const PAUSED_HEADER = 'X-App-Paused';

/** `older` is any app from before apps said which they are. */
export const PAUSE_PLATFORMS = ['web', 'android', 'mac', 'ios', 'older'] as const;
export type PausePlatform = (typeof PAUSE_PLATFORMS)[number];
export const isPausePlatform = (p: unknown): p is PausePlatform => PAUSE_PLATFORMS.includes(p as PausePlatform);

export interface PausedVersions {
  platform: PausePlatform;
  /** The first version paused, or null for every one before `through` too. */
  from: string | null;
  /** The last version paused, or null for every version. */
  through: string | null;
  message: string;
  updatedAt: number;
}

/** A release's version as numbers: 2026.12.29 is that day's first, 2026.12.29.2 its second. Null for a build that isn't one. */
export function releaseNumbers(version: string): number[] | null {
  const m = /^(20\d\d)\.(\d{1,2})\.(\d{1,2})(?:\.(\d{1,4}))?$/.exec(version.trim());
  return m && [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] ?? 1)];
}

const compare = (a: number[], b: number[]) => a.map((n, i) => n - b[i]).find((d) => d !== 0) ?? 0;

/** Which app a request came from. */
export function appOf(header: string | null | undefined): { platform: PausePlatform; version: string } {
  const [platform, version = ''] = (header ?? '').trim().split(/\s+/);
  return isPausePlatform(platform) && platform !== 'older' ? { platform, version } : { platform: 'older', version: '' };
}

/** Whether a version is paused. One that isn't a release (built from Xcode, or a dev server's) is only when all are. */
export function isPaused(pause: Pick<PausedVersions, 'from' | 'through'>, version: string): boolean {
  if (!pause.through) return true;
  const through = releaseNumbers(pause.through);
  const from = pause.from ? releaseNumbers(pause.from) : null;
  const at = releaseNumbers(version);
  if (!through || !at || (pause.from && !from)) return false;
  return compare(at, through) <= 0 && (!from || compare(at, from) >= 0);
}

/** What's wrong with a range someone typed, or null. */
export function pauseProblem(platform: PausePlatform, from: string | null, through: string | null): string | null {
  if (platform === 'older' || platform === 'ios') return from || through ? 'Only every version can be paused here: these apps don’t say which release they are.' : null;
  if (from && !through) return 'Say the last version to pause too.';
  const a = from ? releaseNumbers(from) : null;
  const b = through ? releaseNumbers(through) : null;
  if ((from && !a) || (through && !b)) return 'Write a version as the releases have it, like 2026.12.29.2.';
  return a && b && compare(a, b) > 0 ? 'The first version is newer than the last.' : null;
}
