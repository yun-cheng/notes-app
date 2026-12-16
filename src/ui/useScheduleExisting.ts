import { useNavigate } from 'react-router';
import { canPostWithRole } from '../domain/chatSettings';
import { cardToScheduledPayload, formatReminderTime } from '../domain/entryReminders';
import { isStack } from '../domain/stacks';
import type { NoteCard, TodoCard, Vault } from '../domain/types';
import { useServices } from '../state/CardsContext';
import { addScheduledCard, deleteScheduledCard } from '../state/entryReminders';
import { askToDeleteInTelegram, cancelDeleteInTelegram, canDeleteInTelegram } from '../telegram/deleting';
import { telegramOn } from '../telegram/status';
import { journalPath } from './paths';
import type { ReminderPickerResult } from './ReminderPicker';
import { authorForVault } from './spaceMembers';
import { useToast } from './Toast';
import { useAuthor } from './useSaveEntry';
import { useUndo } from './useUndo';

type Entry = NoteCard | TodoCard;

/** Whether an existing sent entry can be turned into a future scheduled entry in its space. */
export function canScheduleExistingCard(
  card: Entry,
  vault: Vault | undefined,
  locked: ReadonlySet<string>,
  canManage: boolean,
  viewOnly: boolean,
): boolean {
  if (viewOnly || !canManage || card.deleted || card.archived || card.template) return false;
  if (card.type === 'note' && (card.service || card.call || card.telegram?.coming)) return false;
  if (isStack(card)) return false;
  if (!vault || locked.has(vault.id) || vault.withheld) return false;
  return canPostWithRole(vault.role, vault.chat);
}

/**
 * Turns an already-sent entry into a future scheduled message in the same space:
 * creates the encrypted/plaintext scheduled card, soft-deletes the sent copy (rolling back on error, with Telegram
 * delete notice + Keep in Telegram when applicable), and offers View + safe Undo.
 */
export function useScheduleExistingEntry() {
  const { repo, latest, accountId, keyring } = useServices();
  const author = useAuthor();
  const toast = useToast();
  const { undoButton } = useUndo();
  const navigate = useNavigate();

  return async (card: Entry, pick: ReminderPickerResult): Promise<void> => {
    const homeVault = latest().vaults.find((v) => v.id === card.vaultId);
    const id = crypto.randomUUID();
    const payloadObj = cardToScheduledPayload(card, pick.at, authorForVault(author, homeVault));
    const encoded = await keyring.encode(payloadObj, { id, vaultId: card.vaultId });
    const created = await addScheduledCard({
      id,
      vaultId: card.vaultId,
      sendAt: pick.at,
      payload: encoded,
      remind: !!pick.remind,
      remindScope: pick.scope,
    });

    const action = repo.action();
    try {
      await repo.setDeleted(card.id, true);
    } catch (err) {
      await deleteScheduledCard(created.id).catch(() => undefined);
      throw err;
    }

    let tgQueued: string[] = [];
    if (telegramOn(accountId) && canDeleteInTelegram(card, homeVault, accountId)) {
      tgQueued = await askToDeleteInTelegram(repo, [{ id: card.id, chatId: card.telegram!.chat }]);
    }

    const undo = undoButton(action);
    const runUndo = () => {
      void (async () => {
        try {
          await deleteScheduledCard(created.id);
        } catch {
          toast('Couldn’t undo: scheduled message may have already been sent.');
          return;
        }
        if (tgQueued.length) void cancelDeleteInTelegram(repo, tgQueued);
        undo.run();
      })();
    };

    const label = tgQueued.length
      ? `Scheduled for ${formatReminderTime(pick.at)} · Deleting in Telegram…`
      : `Scheduled for ${formatReminderTime(pick.at)}`;
    toast(label, {
      actions: [
        {
          label: 'View',
          run: () => void navigate(journalPath({ vaultId: card.vaultId, reminder: true })),
        },
        {
          label: undo.label,
          run: runUndo,
        },
        ...(tgQueued.length
          ? [
              {
                label: 'Keep in Telegram',
                run: () => {
                  void cancelDeleteInTelegram(repo, tgQueued);
                  toast('Kept in Telegram');
                },
              },
            ]
          : []),
      ],
    });
  };
}
