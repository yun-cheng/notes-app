import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { effectiveExpiresAt } from '../domain/chatSettings';
import { formatMoment } from '../domain/dates';
import type { Card } from '../domain/types';
import { useCards, useCardsSelect } from '../state/CardsContext';
import { useInTrash, usePermissions, useViewOnly } from './viewOnly';
import { SyncOffline } from '../sync/engine';
import { addComment, deleteComment, fetchComments, resolveComment, type CardComment } from '../sync/http';
import { decryptComment, encryptComment } from '../crypto/vaultKeys';
import type { Keyring } from '../crypto/keyring';
import { useToast } from './Toast';

const when = formatMoment;

/**
 * Whether a comment can be written on it: synced, this account may comment, and others can see it (on a card only
 * its owner sees, comments would be clutter). Then its bubble has a button for one, and its sheet the box.
 */
export function useCanComment(card: Card): boolean {
  const members = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId)?.members ?? 1);
  const may = usePermissions();
  const can = may(card);
  const isViewOnce = card.type !== 'tag' && !!card.viewOnce;
  return card.seq > 0 && !isViewOnce && can.comment && (members > 1 || !!can.sharedBy);
}

/** Shown for a sealed comment this device can't open: its vault is locked here, or it was sealed in another. */
const SEALED_TEXT = 'Sealed: it can’t be read here.';

/**
 * What a sealed comment looks like: `e1:` and base64 of at least a nonce and a tag. One written out that merely starts
 * with `e1:` is shown as written.
 */
const looksSealed = (body: string) => /^e1:[A-Za-z0-9+/]{38,}={0,2}$/.test(body);

/** Comments as the server sent them, with those sealed in an encrypted vault opened by its key, if it's here. */
async function opened(comments: CardComment[], card: Card, keyring: Keyring): Promise<CardComment[]> {
  const key = keyring.key(card.vaultId);
  return Promise.all(
    comments.map(async (c) => {
      if (!looksSealed(c.body)) return c;
      const body = key && (await decryptComment(key, c.body, card.id, card.vaultId));
      return { ...c, body: body ?? SEALED_TEXT };
    }),
  );
}

/**
 * Comments live on the server only, so they need a connection. A card never synced has none yet. `focus` (opened
 * from a bubble's comment button or count) brings them into view once they've come, with the box focused.
 */
export function Comments({ card, focus = false }: { card: Card; focus?: boolean }) {
  const { accountId, engine, drafts, keyring, vaults } = useCards();
  const vault = vaults.find((v) => v.id === card.vaultId);
  // In a private, encrypted, view-once, or disappearing space/entry, drafts stay local-only and never sync to the server.
  const sealed = keyring.isEncrypted(card.vaultId);
  const isViewOnce = card.type !== 'tag' && !!card.viewOnce;
  const isEphemeral = card.type !== 'tag' && (isViewOnce || effectiveExpiresAt(card, vault?.chat) !== null);
  const keepDraftLocal = sealed || vault?.lock === 'pin' || isEphemeral;
  const viewOnly = useViewOnly();
  const inTrash = useInTrash();
  const may = usePermissions();
  const toast = useToast();
  const can = may(card);
  const [comments, setComments] = useState<CardComment[] | null>(null);
  const [offline, setOffline] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [pendingIds, setPendingIds] = useState<Set<string>>(() => new Set());
  // Kept as it's written, per entry, and on the account's other devices: a sheet that moves to another entry reads that one's.
  const stored = (id: string) => {
    const text = drafts.get('comment', id);
    return typeof text === 'string' ? text : '';
  };
  const [kept, setKept] = useState(() => ({ card: card.id, text: stored(card.id) }));
  const draft = kept.card === card.id ? kept.text : stored(card.id);
  const setDraft = (text: string) => {
    setKept({ card: card.id, text });
    drafts.set('comment', card.id, text.trim() ? text : null, keepDraftLocal);
  };
  const [showResolved, setShowResolved] = useState(false);
  const synced = card.seq > 0;
  const vaultKey = useSyncExternalStore(keyring.subscribe, () => keyring.key(card.vaultId));
  const cardIdRef = useRef(card.id);
  cardIdRef.current = card.id;

  // One from another device shows, unless something is being written here.
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(
    () =>
      drafts.subscribe((kind, key) => {
        if (kind !== 'comment' || key !== card.id) return;
        if (document.activeElement === box.current && box.current?.value.trim()) return;
        const text = drafts.get('comment', key);
        setKept({ card: key, text: typeof text === 'string' ? text : '' });
      }),
    [drafts, card.id],
  );

  useEffect(() => {
    setComments(null);
    setOffline(false);
    if (!synced || isViewOnce) return;
    let live = true;
    fetchComments(card.id)
      .then((got) => opened(got, card, keyring))
      .then((got) => live && setComments(got), () => live && setOffline(true));
    return () => {
      live = false;
    };
    // The card's vault and its key, not every edit or other vaults' locks, decide how comments are opened.
  }, [card.id, card.vaultId, synced, isViewOnce, keyring, vaultKey]);

  const run = async (work: () => Promise<CardComment[]>) => {
    const targetId = card.id;
    try {
      const next = await opened(await work(), card, keyring);
      if (cardIdRef.current === targetId) setComments(next);
      // The count on the entry's card comes with the next sync: ask for it now.
      void engine.sync();
      return true;
    } catch (err) {
      toast(err instanceof SyncOffline ? 'Comments need a connection.' : "That comment couldn't be saved.");
      return false;
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    const cardId = card.id;
    const text = draft.trim();
    if (!text) return;
    const key = keyring.key(card.vaultId);
    if (sealed && !key) return toast('Unlock the space to comment in it.');
    submittingRef.current = true;
    setSubmitting(true);
    try {
      if (await run(async () => addComment(cardId, key && sealed ? await encryptComment(key, text, cardId, card.vaultId) : text))) {
        // The entry shown may have changed while it was sending: drop the sent one's draft, not the one now shown.
        drafts.set('comment', cardId, null, keepDraftLocal);
        setKept((k) => (k.card === cardId ? { card: cardId, text: '' } : k));
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const runForComment = async (commentId: string, work: () => Promise<CardComment[]>) => {
    if (pendingIds.has(commentId)) return;
    setPendingIds((prev) => new Set(prev).add(commentId));
    try {
      await run(work);
    } finally {
      setPendingIds((prev) => {
        const next = new Set(prev);
        next.delete(commentId);
        return next;
      });
    }
  };

  const isOwnComment = (authorId: string) => authorId === accountId || (!!vault?.my_alias_id && authorId === vault.my_alias_id);

  // On a card only its owner sees, comments would be clutter. They appear once others can see it, or once there are some.
  const writable = useCanComment(card);
  const section = useRef<HTMLElement>(null);
  const brought = useRef(false);
  useEffect(() => {
    if (!focus || brought.current || (comments === null && !offline)) return;
    brought.current = true;
    if (offline && !comments) {
      toast('Comments need a connection.');
      return;
    }
    section.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    box.current?.focus({ preventScroll: true });
  }, [focus, comments, offline, toast]);
  if (!synced || (offline && !comments) || !(comments?.length || writable)) return null;
  const open = comments?.filter((c) => !c.resolved_at) ?? [];
  const resolved = comments?.filter((c) => c.resolved_at) ?? [];
  const shown = showResolved ? [...open, ...resolved] : open;

  return (
    <section className="section comments" ref={section}>
      <h2>Comments{open.length ? ` (${open.length})` : ''}</h2>
      {shown.map((c) => (
        <article key={c.id} className={`comment${c.resolved_at ? ' is-resolved' : ''}`}>
          <header>
            <strong>{c.author}</strong> <span className="muted">{when(c.created_at)}</span>
          </header>
          <p>{c.body}</p>
          <div className="comment__actions">
            {!viewOnly && !inTrash && (can.edit || (can.comment && isOwnComment(c.author_id))) && (
              <button
                type="button"
                className="btn btn--quiet"
                disabled={pendingIds.has(c.id)}
                onClick={() => void runForComment(c.id, () => resolveComment(card.id, c.id, !c.resolved_at))}
              >
                {c.resolved_at ? 'Reopen' : 'Resolve'}
              </button>
            )}
            {!viewOnly && !inTrash && (isOwnComment(c.author_id) || can.edit) && (
              <button
                type="button"
                className="btn btn--quiet"
                disabled={pendingIds.has(c.id)}
                onClick={() => void runForComment(c.id, () => deleteComment(card.id, c.id))}
              >
                Delete
              </button>
            )}
          </div>
        </article>
      ))}
      {resolved.length > 0 && (
        <button type="button" className="btn btn--quiet" onClick={() => setShowResolved(!showResolved)}>
          {showResolved ? 'Hide resolved' : `Show ${resolved.length} resolved`}
        </button>
      )}
      {!viewOnly && !inTrash && can.comment && (
        <form className="comment-form" onSubmit={(e) => void submit(e)}>
          <textarea ref={box} className="text-input" rows={2} value={draft} maxLength={5000} placeholder="Add a comment" aria-label="Add a comment" disabled={submitting} onChange={(e) => setDraft(e.target.value)} />
          <button type="submit" className="btn" disabled={submitting || !draft.trim()}>
            {submitting ? 'Sending…' : 'Comment'}
          </button>
        </form>
      )}
    </section>
  );
}
