import { planBatch } from '../domain/batch';
import { linkTitle } from '../domain/cardIndex';
import { count } from '../domain/plural';
import { displayTitle } from '../domain/content';
import { encodeEntries, entriesClipboard, ENTRIES_TYPE, isPlainText, toEntries } from '../domain/clipboard';
import type { Entry } from '../domain/entry';
import type { EntryType } from '../domain/retype';
import type { Card, NoteCard, TodoCard } from '../domain/types';
import { useServices } from '../state/CardsContext';
import { entryOnScreen, offerStylesOn } from './clipboardChoice';
import { clipboardPrefs, COPY_STYLES, COPY_WORDS, type CopyStyle } from './clipboardPrefs';
import { useCanRestore, usePermissions } from './viewOnly';
import { useToast } from './Toast';
import { useUndo } from './useUndo';
import { useSaveEntries, type SaveOptions } from './useSaveEntry';
import { canWriteIn } from '../domain/access';
import { archiveFeedImagesToDrive, runBounded, safeFeedImageUrls } from './feedMediaArchive';
import { askToDeleteInTelegram, cancelDeleteInTelegram, canDeleteInTelegram } from '../telegram/deleting';
import { telegramOn } from '../telegram/status';

export const entries = (n: number) => count(n, 'entry', 'entries');

/** What the clipboard should get on the next copy, set just before asking the browser to copy. */
let pending: { text: string; json?: string; html?: string } | null = null;

if (typeof document !== 'undefined') {
  document.addEventListener('copy', (e) => {
    if (!pending || !e.clipboardData) return;
    e.preventDefault();
    // Whatever an editor put there first goes, so no stale HTML rides along.
    e.clipboardData.clearData();
    e.clipboardData.setData('text/plain', pending.text);
    if (pending.html) e.clipboardData.setData('text/html', pending.html);
    if (pending.json) e.clipboardData.setData(ENTRIES_TYPE, pending.json);
  });
}

/** Whether a copy now is one `writeClipboard` asked for, so an editor's own copy handling leaves it alone. */
export const writingClipboard = () => pending !== null;

/**
 * Puts text, with HTML and an exact copy of entries when given, on the clipboard. The browser's own copy command fires a copy
 * event, which is the one place a page can add a type of its own; without it, the text alone is copied, which can
 * be refused. Plain text (a code block's) goes the same way, since the copy command works where the newer way is refused.
 */
export async function writeClipboard(text: string, json?: string, html?: string): Promise<boolean> {
  pending = { text, json, html };
  try {
    if (document.execCommand('copy')) return true;
  } catch {
    // Not allowed here; try the newer way below.
  } finally {
    pending = null;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Entries to copy: those in the Trash too, where they can be read. */
const copyable = (c: Card | undefined): c is NoteCard | TodoCard => !!c && c.type !== 'tag';
const live = (c: Card | undefined): c is NoteCard | TodoCard => copyable(c) && !c.deleted;

/** Copy, cut, trash, restore, archive and paste for journal entries, each with a toast and, where it changes something, an undo. */
export function useEntryActions() {
  // The cards as they are when acting: drawing nothing, it needn't redraw each time they change (every bubble has it).
  const { repo, photos, latest, accountId } = useServices();
  const may = usePermissions();
  const canRestore = useCanRestore();
  const toast = useToast();
  const { saveEntries } = useSaveEntries();
  const { said, undoButton } = useUndo();

  const cardsFor = (ids: string[]) => ids.map((id) => latest().index.byId.get(id)).filter(live);

  /**
   * Puts entries on the clipboard for other apps in the style the Copy setting picks, and exactly for this one, so
   * pasted back into the journal they come back whole whatever the setting.
   */
  const write = (cards: (NoteCard | TodoCard)[], style = clipboardPrefs().copy) => {
    const tagName = (id: string) => latest().index.tags.find((t) => t.id === id)?.title;
    const { text, html } = entriesClipboard(cards, tagName, (id, label) => linkTitle(latest().index, id, label), style);
    return writeClipboard(text, encodeEntries(toEntries(cards, tagName)), html);
  };

  /**
   * Copies in the setting's style, with a chip offering the others beside the first of the entries on the screen,
   * or by `anchor` (a copy button outside the entries, as in the batch bar); pressing one copies the entries again
   * that way. With neither, it's the toast.
   */
  const copyCards = (cards: (NoteCard | TodoCard)[], style: CopyStyle = clipboardPrefs().copy, anchor?: Element | null) => {
    if (!cards.length) return;
    const ids = cards.map((c) => c.id);
    // What was copied, in what style: "Copied as rich text", or "Copied 3 entries as Markdown" for several.
    const copiedAs = (s: CopyStyle) => `Copied ${cards.length > 1 ? `${entries(cards.length)} ` : ''}as ${COPY_WORDS[s]}`;
    // Plain text copies as it is: no style to choose, so no chip (since 2026-12-09).
    if (isPlainText(cards)) {
      void write(cards, 'plain').then((ok) => toast(ok ? copiedAs('plain') : "Couldn't copy here. Select the text instead."));
      return;
    }
    void write(cards, style).then((ok) => {
      if (!ok) return toast("Couldn't copy here. Select the text instead.");
      const title = copiedAs(style);
      // The copy button pressed, or, copied another way (Cmd+C, a menu), the entry's own on the screen.
      const used = anchor?.isConnected ? anchor : (entryOnScreen(ids)?.querySelector(':scope > .bubble__copy') ?? null);
      const offer = used instanceof HTMLElement && matchMedia('(pointer: fine)').matches ? used : null;
      const options = (Object.keys(COPY_STYLES) as CopyStyle[]).map((s) => ({ label: COPY_STYLES[s], current: s === style, run: () => copyCards(cards, s, offer) }));
      // The toast says what was copied, as for plain text, and the copy button offers the other styles when pointed
      // at (since 2026-12-09; before, a chip beside the entry, its words only in its tooltip). With no such button (on
      // a touch screen, or a bubble with none), the toast offers them.
      if (offer) {
        toast(title);
        offerStylesOn(offer, { kind: 'copy', title, options });
      } else toast(title, { actions: options.filter((o) => !o.current) });
    });
  };

  const copy = (ids: string[], style: CopyStyle = clipboardPrefs().copy, anchor?: Element | null) => {
    const cards = ids.map((id) => latest().index.byId.get(id)).filter(copyable);
    copyCards(cards, style, anchor);
  };

  /**
   * Moves the entries this account may remove to the Trash. In linked Telegram chats (when connected on this device),
   * eligible messages are also queued to delete in Telegram after the 5-second Undo window unless `keepInTelegram` is
   * set or the user clicks Undo / Keep in Telegram. `verb` starts the toast ("Cut 3 entries").
   */
  const trash = async (ids: string[], verb = 'Moved', opts?: { keepInTelegram?: boolean }) => {
    const cards = cardsFor(ids);
    const removableCards = cards.filter((c) => may(c).manage);
    const removable = removableCards.map((c) => c.id);
    const skipped = cards.length - removable.length;
    const note = skipped ? `; ${entries(skipped)} couldn't be removed` : '';
    if (!removable.length) {
      if (skipped) toast(`${entries(skipped)} couldn't be removed`);
      return;
    }
    const action = repo.action();
    await Promise.all(removable.map((id) => repo.setDeleted(id, true)));
    let tgQueued: string[] = [];
    if (!opts?.keepInTelegram && telegramOn(accountId)) {
      const vaults = latest().vaults;
      const tgItems = removableCards
        .filter((c) => canDeleteInTelegram(c, vaults.find((v) => v.id === c.vaultId), accountId))
        .map((c) => ({ id: c.id, chatId: c.telegram!.chat }));
      if (tgItems.length) tgQueued = await askToDeleteInTelegram(repo, tgItems);
    }
    const base = `${verb} ${entries(removable.length)}${verb === 'Moved' ? ' to Trash' : ''}${note}`;
    if (tgQueued.length) {
      const undo = undoButton(action);
      toast(`${base} · Deleting in Telegram…`, {
        actions: [
          {
            label: undo.label,
            run: () => {
              void cancelDeleteInTelegram(repo, tgQueued);
              undo.run();
            },
          },
          {
            label: 'Keep in Telegram',
            run: () => {
              void cancelDeleteInTelegram(repo, tgQueued);
              toast('Kept in Telegram');
            },
          },
        ],
      });
      return;
    }
    toast(base, { action: undoButton(action) });
  };

  /**
   * Moves entries (or a tag) into another vault, where this account may, as one action with an undo. One alone is
   * said as "Moved to Family"; several with their count, and how many couldn't be moved.
   */
  const move = async (ids: string[], vaultId: string) => {
    const { vaults, locked, index } = latest();
    const dest = vaults.find((v) => v.id === vaultId);
    if (!dest || !canWriteIn(dest, locked)) return;
    const cards = ids.map((id) => index.byId.get(id)).filter((c): c is Card => !!c && !c.deleted);
    const allowed = cards.filter((c) => may(c).manage);
    const moving = allowed.filter((c) => c.vaultId !== vaultId);
    if (!moving.length) return;
    const skipped = cards.length - allowed.length;
    const action = repo.action();
    await Promise.all(moving.map((c) => repo.moveToVault(c.id, vaultId)));
    const name = dest.name || 'another space';
    said(`Moved ${ids.length === 1 ? '' : `${entries(moving.length)} `}to ${name}${skipped ? `; ${entries(skipped)} couldn't be moved` : ''}`, action);
    // Automatically archive expiring external CDN preview photos into the destination space so promoted feed posts never break.
    const toArchive = moving.filter((c): c is NoteCard | TodoCard => c.type !== 'tag' && safeFeedImageUrls(c).length > 0);
    if (toArchive.length) {
      void runBounded(toArchive, async (c) => {
        await archiveFeedImagesToDrive(c, { photos, repo }, { targetVaultId: vaultId, auto: true });
      });
    }
  };

  /** Brings entries, or tags, back from the Trash, where this account may, as one action with an undo. */
  const restore = async (ids: string[]) => {
    const cards = ids.map((id) => latest().index.byId.get(id)).filter((c): c is Card => !!c && canRestore(c));
    if (!cards.length) return;
    const action = repo.action();
    await Promise.all(cards.map((c) => repo.setDeleted(c.id, false)));
    const what = cards.length === 1 ? `“${displayTitle(cards[0])}”` : cards.some((c) => c.type === 'tag') ? `${cards.length} items` : entries(cards.length);
    said(`Restored ${what}`, action);
  };

  /**
   * Archives the entries (`on`), or brings them back, where this account may: like the Trash, only members of an
   * entry's vault can. Entries already that way are left out of the count.
   */
  const archive = async (ids: string[], on = true) => {
    const cards = cardsFor(ids);
    const allowed = cards.filter((c) => may(c).manage);
    const changing = allowed.filter((c) => !!c.archived !== on);
    const skipped = cards.length - allowed.length;
    const note = skipped ? `; ${entries(skipped)} couldn't be changed` : '';
    if (!changing.length) {
      if (skipped) toast(`${entries(skipped)} couldn't be changed`);
      return;
    }
    const action = repo.action();
    await Promise.all(changing.map((c) => repo.update(c.id, { archived: on })));
    toast(`${on ? 'Archived' : 'Unarchived'} ${entries(changing.length)}${note}`, {
      action: undoButton(action),
    });
  };

  const cut = async (ids: string[]) => {
    const cards = cardsFor(ids);
    if (!cards.length) return;
    if (!(await write(cards))) return toast("Couldn't copy here, so nothing was cut.");
    await trash(ids, 'Cut');
  };

  /** Makes copied entries again, as new entries written now, in whatever the journal is narrowed to. */
  const paste = async (list: Entry[], opts: SaveOptions) => {
    const result = await saveEntries(list, { ...opts, writtenHere: false }).catch((err: unknown) => {
      console.error('Pasting failed', err);
      return null;
    });
    if (!result) return toast("Couldn't paste all of it. Check the journal before pasting again.");
    if (result.unlock) return toast(`Unlock ${latest().vaults.find((v) => v.id === result.unlock)?.name ?? 'the space'} to paste into it.`);
    if (!result.saved) return;
    const { action } = result;
    toast(`Pasted ${entries(result.saved)}`, { action: action ? undoButton(action) : undefined });
  };

  /** Turns a note into a todo or a todo into a note, in one click, with an undo. */
  const retype = async (id: string, type: EntryType) => {
    const action = repo.action();
    if (await repo.retype(id, type)) said(type === 'todo' ? 'Made it a todo' : 'Made it a note', action);
  };

  /** Pins entries to the top of their space, or unpins them, where this account may, as one action with an undo. */
  const pin = async (ids: string[], on: boolean) => {
    const pinnable = cardsFor(ids).filter((c) => !c.archived && !c.template && may(c).pin);
    const steps = planBatch(pinnable, { kind: 'pin', pinnedAt: on ? Date.now() : null });
    if (!steps.length) return;
    const action = repo.action();
    await Promise.all(steps.map((s) => repo.update(s.id, s.patch)));
    said(`${on ? 'Pinned' : 'Unpinned'} ${entries(steps.length)}`, action);
    if (on) {
      const newlyPinnedIds = new Set(steps.map((s) => s.id));
      const toArchive = pinnable.filter((c) => newlyPinnedIds.has(c.id) && may(c).edit && safeFeedImageUrls(c).length > 0);
      if (toArchive.length) {
        void runBounded(toArchive, async (c) => {
          await archiveFeedImagesToDrive(c, { photos, repo }, { auto: true });
        });
      }
    }
  };

  return { copy, copyCards, cut, trash, restore, archive, move, paste, retype, pin };
}
