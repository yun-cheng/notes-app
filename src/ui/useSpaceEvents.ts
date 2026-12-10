import { useEffect, useState } from 'react';
import type { SpaceEvent } from '../domain/spaceEvents';
import { fetchSpaceEvents } from '../sync/http';

/** The last events had for each space, so one opened again (offline too) shows them at once. */
const known = new Map<string, SpaceEvent[]>();
const NONE: SpaceEvent[] = [];

/**
 * A shared space's events (`spaceEvents.ts`), asked for again when who's in it or its name changes, as either makes
 * a new one. None while `vaultId` is null.
 */
export function useSpaceEvents(vaultId: string | null, members?: number, name?: string): SpaceEvent[] {
  const [events, setEvents] = useState(() => (vaultId && known.get(vaultId)) || NONE);
  useEffect(() => {
    if (!vaultId) return setEvents(NONE);
    setEvents(known.get(vaultId) ?? NONE);
    let live = true;
    fetchSpaceEvents(vaultId).then(
      (got) => {
        known.set(vaultId, got);
        if (live) setEvents(got);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [vaultId, members, name]);
  return vaultId ? events : NONE;
}
