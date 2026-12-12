import { createContext, createElement, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { mentionHandle } from '../domain/aliases';
import type { CardAuthor, Vault } from '../domain/types';
import { fetchVaultPeople } from '../sync/http';

/** Author stamped on entries written into `vault`: uses the space's pseudonymous alias when joined anonymously. */
export function authorForVault(
  author: CardAuthor | undefined,
  vault: Pick<Vault, 'my_alias' | 'my_alias_id'> | undefined,
): CardAuthor | undefined {
  if (vault?.my_alias && vault?.my_alias_id) {
    return { id: vault.my_alias_id, name: vault.my_alias };
  }
  return author;
}

/** Whether `authorId` belongs to the signed-in user in `vault` (either real `accountId` or space `my_alias_id`). */
export function isOwnAuthor(
  authorId: string | undefined,
  accountId: string,
  vault?: Pick<Vault, 'my_alias_id'>,
): boolean {
  if (!authorId) return false;
  return authorId === accountId || (!!vault?.my_alias_id && authorId === vault.my_alias_id);
}

/** A member of a shared space formatted for `@mention` autocomplete and bubble highlighting. */
export interface SpaceMemberItem {
  id: string;
  name: string;
  handle: string;
  anonymous: boolean;
  isYou: boolean;
}

const cache = new Map<string, SpaceMemberItem[]>();

/** Fetches and caches members (including anonymous aliases) for a shared space. */
export function useSpaceMembers(
  vaultId: string | null | undefined,
  memberCount?: number,
  accountId?: string,
  refreshKey?: string | null,
): readonly SpaceMemberItem[] {
  const active = !!vaultId && (memberCount ?? 1) > 1;
  const cacheKey = active ? `${accountId ?? ''}:${vaultId}:${memberCount}:${refreshKey ?? ''}` : '';
  const [members, setMembers] = useState<readonly SpaceMemberItem[]>(() => (cacheKey ? (cache.get(cacheKey) ?? []) : []));

  useEffect(() => {
    if (!active || !vaultId) {
      setMembers([]);
      return;
    }
    const cached = cache.get(cacheKey);
    if (cached) {
      setMembers(cached);
      return;
    }
    let live = true;
    fetchVaultPeople(vaultId)
      .then((people) => {
        if (!live) return;
        const list: SpaceMemberItem[] = people.members
          .map((m) => ({
            id: m.user_id,
            name: m.name,
            handle: mentionHandle(m.name),
            anonymous: !!m.anonymous,
            isYou: !!m.isYou || (!!accountId && m.user_id === accountId),
          }))
          .filter((m) => m.handle.length >= 2);
        cache.set(cacheKey, list);
        setMembers(list);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [active, vaultId, cacheKey, accountId]);

  return members;
}

const EMPTY_MAP: ReadonlyMap<string, SpaceMemberItem> = new Map();
const SpaceMembersContext = createContext<ReadonlyMap<string, SpaceMemberItem>>(EMPTY_MAP);

export function SpaceMembersProvider({ members, children }: { members: readonly SpaceMemberItem[]; children: ReactNode }) {
  const byHandle = useMemo(() => {
    if (!members.length) return EMPTY_MAP;
    const map = new Map<string, SpaceMemberItem>();
    for (const m of members) map.set(m.handle.toLowerCase(), m);
    return map;
  }, [members]);
  return createElement(SpaceMembersContext.Provider, { value: byHandle }, children);
}

/** Map of lowercased `@handle` -> member info for the active shared space (used to highlight mentions in bubbles). */
export function useSpaceMentionMap(): ReadonlyMap<string, SpaceMemberItem> {
  return useContext(SpaceMembersContext);
}
