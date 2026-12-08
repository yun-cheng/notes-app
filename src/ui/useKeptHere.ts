import { useNavigate } from 'react-router';
import { useCards } from '../state/CardsContext';
import { useToast } from './Toast';

/**
 * Says what was just added to a space stays on this device when it can't go up, so other devices won't have it.
 * `these` starts the sentence ("This photo stays"). Returns whether anything was said: what waits in another space
 * doesn't count. Only the space's owner can connect the Google Drive it needs, so only they get the way to Settings.
 */
export function useKeptHere() {
  const { photos, vaults } = useCards();
  const toast = useToast();
  const navigate = useNavigate();
  return (these: string, vaultId: string): boolean => {
    const { problem, noDrive } = photos.getState();
    if (noDrive.includes(vaultId)) {
      if ((vaults.find((v) => v.id === vaultId)?.role ?? 'owner') === 'owner')
        toast(`${these} on this device until Google Drive is connected.`, { action: { label: 'Settings', run: () => void navigate('/settings/data') } });
      else toast(`${these} on this device until the space's owner connects Google Drive.`);
      return true;
    }
    if (problem !== 'not_configured') return false;
    toast(`${these} on this device for now: storage isn't set up on the server yet.`);
    return true;
  };
}
