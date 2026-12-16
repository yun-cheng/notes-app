import type { ChatFolder } from '../domain/chatFolders';
import { parseVaultChatSettings } from '../domain/chatSettings';
import type { NotifyMode, VaultNotify } from '../domain/notifications';
import type { SettingsChange } from '../domain/settingsChanges';
import type { AiAccess, Vault } from '../domain/types';
import { setNotifyDefaultLocal } from '../state/notifyDefault';
import type { CardRepository } from '../storage/repository';
import type { SyncEngine } from '../sync/engine';
import { updateNotifyDefault } from '../sync/http';

export interface RevertSettingsDeps {
  repo: CardRepository;
  engine: SyncEngine;
  vaults: readonly Vault[];
  locked?: ReadonlySet<string>;
  accountId: string;
}

/** Sets a revertible setting back to its previous value through the normal client path, then syncs. */
export async function revertSettingsChange(c: SettingsChange, { repo, engine, vaults, locked, accountId }: RevertSettingsDeps): Promise<void> {
  const vault = c.vault_id ? vaults.find((v) => v.id === c.vault_id) : undefined;
  if (vault && locked?.has(vault.id)) throw new Error('locked');
  if (c.field === 'notify_default') {
    await updateNotifyDefault(c.before as NotifyMode);
    setNotifyDefaultLocal(accountId, c.before as NotifyMode);
  } else if (c.field === 'ai_default') {
    await repo.setAiDefaultLocal(accountId, c.before as AiAccess);
  } else if (c.field === 'folders') {
    await repo.setChatFoldersLocal(c.before as ChatFolder[]);
  } else if (vault) {
    const id = vault.id;
    if (c.field === 'name') await repo.updateVaultLocal(id, { name: String(c.before) });
    else if (c.field === 'ai_access') await repo.updateVaultLocal(id, { ai_access: c.before as AiAccess | 'default' });
    else if (c.field === 'notify') await repo.updateVaultLocal(id, { notify: (c.before as VaultNotify | null) ?? null });
    else if (c.field === 'pinned') await repo.updateVaultLocal(id, { pinned_at: c.before ? Date.now() : null });
    else if (c.field === 'cloud_translate' || c.field === 'photo_ocr') await repo.updateVaultLocal(id, { [c.field]: c.before !== false });
    else {
      const chat = parseVaultChatSettings({ ...vault.chat, [c.field]: c.before ?? undefined });
      if (chat === undefined) throw new Error('refused');
      await repo.updateVaultLocal(id, { chat });
    }
  } else {
    throw new Error('gone');
  }
  await engine.sync();
}
