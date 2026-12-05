import { isVaultAdmin, parseVaultChatSettings } from '../domain/chatSettings';
import type { Vault } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { useToast } from './Toast';

/** Saves a change to a space, here first, then sends it; says so. */
function useSaver() {
  const { repo, engine } = useCards();
  const toast = useToast();
  return async (vaultId: string, chat: NonNullable<Vault['chat']> | null, done: string) => {
    try {
      await repo.updateVaultLocal(vaultId, { chat });
      void engine.sync();
      toast(done);
    } catch {
      toast("That change couldn't be saved.");
    }
  };
}

/**
 * Whether everyone in the space sees where photos were taken (since 2026-12-05), as a shared album's "Share photo
 * locations": owners and admins set it, off unless they do, and it's offered as the space is first shared too. Each
 * always sees their own photos' places; off, the others don't, and the originals they get don't say.
 */
export function SharePlacesField({ vault }: { vault: Vault }) {
  const save = useSaver();
  const on = !!vault.chat?.sharePlaces;
  if (!isVaultAdmin(vault.role))
    return <p className="prose-note">{on ? 'Everyone here sees where photos were taken.' : 'Only whoever added a photo sees where it was taken.'}</p>;
  const set = (next: boolean) => {
    const chat = parseVaultChatSettings({ ...vault.chat, sharePlaces: next });
    if (chat !== undefined) void save(vault.id, chat, next ? 'Photo locations shared in this space' : 'Photo locations kept to whoever added each');
  };
  return (
    <>
      <label className="check-row">
        <input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} />
        <span>Share photo locations</span>
      </label>
      <p className="prose-note">
        {on ? 'Everyone in this space sees where photos were taken, on the map and in their details, and gets originals as they came.' : 'Each person sees where their own photos were taken; the others don’t, and the originals they get don’t say.'}
        {vault.encryption && !on ? ' In this encrypted space it’s taken out of photos as they’re added, so turning this on later shows it only for photos added after.' : ''}
      </p>
    </>
  );
}

