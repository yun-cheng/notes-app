import { useMemo, useSyncExternalStore } from 'react';
import { EMPTY_PEOPLE, visiblePeople, type PeopleData, type PersonSummary } from '../domain/photoPeople';
import type { PeopleProgress } from '../photos/people';
import { useCards, useServices } from '../state/CardsContext';

const IDLE: PeopleProgress = { running: false, loadingModel: false, done: 0, total: 0, error: null };
const noop = () => () => undefined;

/** On-device People / face clustering state (`PhotoPeopleStore`). */
export function usePhotoPeople(): PeopleData {
  const { photos } = useServices();
  const people = photos.people;
  return useSyncExternalStore(people?.subscribe ?? noop, people?.getState ?? (() => EMPTY_PEOPLE));
}

/** Live progress of an active on-device face scan. */
export function usePhotoPeopleProgress(): PeopleProgress {
  const { photos } = useServices();
  const people = photos.people;
  return useSyncExternalStore(people?.subscribe ?? noop, people?.getProgress ?? (() => IDLE));
}

/** Vault IDs currently unlocked and readable on this device (ensuring locked spaces never expose faces). */
export function useUnlockedVaultIds(): ReadonlySet<string> {
  const { vaults, locked } = useCards();
  return useMemo(() => new Set(vaults.filter((v) => !locked.has(v.id)).map((v) => v.id)), [vaults, locked]);
}

/** Visible People summaries within unlocked spaces, optionally narrowed to a single space. */
export function useVisiblePeople(vaultId?: string, includeHidden = false): PersonSummary[] {
  const data = usePhotoPeople();
  const unlocked = useUnlockedVaultIds();
  const allowed = useMemo(() => (vaultId ? new Set(unlocked.has(vaultId) ? [vaultId] : []) : unlocked), [unlocked, vaultId]);
  return useMemo(() => visiblePeople(data, allowed, includeHidden), [data, allowed, includeHidden]);
}
