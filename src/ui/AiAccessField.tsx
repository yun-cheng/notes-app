import { Link } from 'react-router';
import { AI_ACCESS_LABEL } from '../domain/privacyTiers';
import type { AiAccess, AiAccessSetting, Vault } from '../domain/types';
import { useCards } from '../state/CardsContext';
import type { VaultChanges } from '../sync/http';
import { TempAiSessionControls } from './AiSession';
import { useToast } from './Toast';

export { AI_ACCESS_LABEL };

export function useVaultSaver() {
  const { repo, engine } = useCards();
  const toast = useToast();
  return async (vaultId: string, changes: VaultChanges, done?: string): Promise<boolean> => {
    try {
      await repo.updateVaultLocal(vaultId, changes);
      await engine.sync().catch(() => undefined);
      if (changes.ai_access !== undefined && engine.getStatus().state === 'offline') {
        toast("Saved on this device — AI apps won't see this change until you're back online.");
      } else if (done) {
        toast(done);
      }
      return true;
    } catch {
      toast("That change couldn't be saved.");
      return false;
    }
  };
}

const AI_HINT: Record<AiAccess, string> = {
  off: 'AI apps see nothing in this space.',
  read: 'Connected AI apps can search and read this space.',
  write: 'Connected AI apps can also add and edit cards here. Every change is kept in history and can be undone.',
};

/**
 * What connected AI apps may do in a non-encrypted vault, and (not compact) its timed AI session. Screen-Locked vaults
 * default to off; encrypted vaults are always off.
 */
export function AiAccessField({ vault, defaultAccess, compact }: { vault: Vault; defaultAccess?: AiAccess; compact?: boolean }) {
  const save = useVaultSaver();
  const isPrivate = vault.lock === 'pin';
  const value: AiAccessSetting = isPrivate ? vault.ai_access : (vault.ai_access_override ?? 'default');
  const defaultLabel = defaultAccess ? `Default (${AI_ACCESS_LABEL[defaultAccess]})` : value === 'default' ? `Default (${AI_ACCESS_LABEL[vault.ai_access]})` : 'Default';
  const set = (next: AiAccessSetting) => void save(vault.id, { ai_access: isPrivate && next === 'off' ? 'default' : next });

  if (compact) {
    const sub = isPrivate ? (vault.ai_access !== 'off' ? 'Screen-Locked · Custom' : 'Screen-Locked') : value !== 'default' ? 'Custom' : null;
    return (
      <div className="row ai-vault-row">
        <span className="row__body">
          <span className="row__title">{vault.name}</span>
          {sub && <span className="row__preview">{sub}</span>}
        </span>
        <select value={value} aria-label={`AI access for ${vault.name}`} onChange={(e) => set(e.target.value as AiAccessSetting)}>
          {isPrivate ? (
            <>
              <option value="off">Off (default)</option>
              <option value="read">Read</option>
              <option value="write">Read and write</option>
            </>
          ) : (
            <>
              <option value="default">{defaultLabel}</option>
              <option value="off">Off</option>
              <option value="read">Read</option>
              <option value="write">Read and write</option>
            </>
          )}
        </select>
      </div>
    );
  }
  return (
    <div className="ai-field">
      <label className="field-row">
        AI access
        <select value={value} aria-label={`AI access for ${vault.name}`} onChange={(e) => set(e.target.value as AiAccessSetting)}>
          {isPrivate ? (
            <>
              <option value="off">Off (default)</option>
              <option value="read">Read</option>
              <option value="write">Read and write</option>
            </>
          ) : (
            <>
              <option value="default">{defaultLabel}</option>
              <option value="off">Off</option>
              <option value="read">Read</option>
              <option value="write">Read and write</option>
            </>
          )}
        </select>
      </label>
      <p className="prose-note">
        {isPrivate
          ? `Screen-Locked spaces default to off and don’t follow your account default. ${AI_HINT[vault.ai_access]}`
          : value === 'default'
            ? `As your default for open spaces. ${AI_HINT[vault.ai_access]}`
            : `This space’s own, whatever the default. ${AI_HINT[vault.ai_access]}`}{' '}
        {!isPrivate && <Link to="/settings/ai">Change the default</Link>}
      </p>

      {!vault.encryption && <TempAiSessionControls vault={vault} />}
    </div>
  );
}
