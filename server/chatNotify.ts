import { extractMentionHandles, mentionHandle } from '../src/domain/aliases';
import { displayTitle, plainText } from '../src/domain/content';
import { parseLockedDisplay } from '../src/domain/lockedDisplay';
import { effectiveNotify, parseNotifyMode, parseVaultNotify, shouldNotifyVault } from '../src/domain/notifications';
import { parsePayload } from '../src/domain/payload';
import { extractCardTranslationPieces, matchesSkipLang, parseSkipLangsDraft, parseTranslateDraft, TRANSLATE_PREFS_KEY, translatedSnippet, validSentTranslation } from '../src/domain/translatePieces';
import type { Account } from '../src/sync/protocol';
import { jsonColumn, type Bindings, type Database } from './db';
import { pushSubject, vapidKeys } from './reminders';
import {
  autoTranslateIncomingCards,
  dbLang,
  sameLanguage,
  translateIncomingSnippet,
  translateSigningSecret,
  type AiBinding,
  type IncomingTranslation,
} from './translate';
import type { Written } from './versions';
import { webPushSender, type PushTarget, type SendPush } from './webpush';

/** Only notify for fresh messages (skip 12-year demo history backfills while allowing offline-queued sends). */
const MAX_MESSAGE_AGE_MS = 24 * 60 * 60_000;

interface SharedVaultInfo {
  id: string;
  name: string;
  encrypted: boolean;
  pinned: boolean;
}

interface RecipientRow extends PushTarget {
  sub_id: string;
  user_id: string;
  time_zone: string;
  notify: string | null;
  notify_default: string | null;
  last_notified_at: number | null;
  pinned: number;
  is_hidden: number;
  locked_display: string | null;
  translate_draft: string | null;
  translate_prefs: string | null;
}

/** What the server says of a vault to tell whether, and how, its members are told of something new in it. */
const VAULT_INFO = `v.id, v.name, v.encryption, v.lock, (SELECT COUNT(*) FROM vault_members m WHERE m.vault_id = v.id) AS members`;
type VaultInfoRow = { id: string; name: string; encryption: string | null; lock: string; members: number };

type PushEnv = Pick<Bindings, 'VAPID_PUBLIC_KEY' | 'VAPID_PRIVATE_KEY' | 'PUSH_SUBJECT' | 'GOOGLE_CLIENT_SECRET'> & { AI?: Bindings['AI'] };

/** How pushes are sent: the one given (tests), else Web Push with the server's keys, or none without them. */
export function pushSender(env: PushEnv, now: number, override?: SendPush): SendPush | null {
  if (override) return override;
  const keys = vapidKeys(env);
  return keys ? webPushSender(keys, pushSubject(env), () => now) : null;
}

/** Resolves who authored `cardId`, for evaluating `mode: 'replies'` on shared vaults. */
async function authorOfCard(db: Database, cardId: string): Promise<string | null> {
  const row = await db.prepare(`SELECT payload FROM cards WHERE id = ?`).bind(cardId).first<{ payload: string }>();
  if (row && !row.payload.startsWith('e1:')) {
    try {
      const card = parsePayload(row.payload);
      if (card.author?.id) return card.author.id;
    } catch {
      // Fall through to version creator.
    }
  }
  const creator = await db
    .prepare(`SELECT author_id AS user_id FROM card_versions WHERE card_id = ? ORDER BY id ASC LIMIT 1`)
    .bind(cardId)
    .first<{ user_id: string }>();
  return creator?.user_id ?? null;
}

interface DispatchMessage {
  vault: Pick<SharedVaultInfo, 'id' | 'name' | 'encrypted' | 'pinned'>;
  senderId: string;
  senderName: string;
  snippet: string;
  /** Translated snippet attached by "Translate on send", used when a recipient has space translation OFF. */
  sentSnippet?: string;
  isComment: boolean;
  repliedToUserIds: Set<string>;
  /** Present for single-card message notifications so each recipient's space translation can replace `snippet`. */
  cardId?: string;
  /** Raw comment text for translating comment notifications per recipient language. */
  rawText?: string;
  translations?: ReadonlyMap<string, IncomingTranslation>;
  ai?: AiBinding;
}

async function dispatchVaultPush(
  db: Database,
  msg: DispatchMessage,
  send: SendPush,
  now: number,
): Promise<number> {
  // Query recipients who currently have access to the vault (not withheld) and at least one push subscription.
  const { results } = await db
    .prepare(
      `SELECT s.id AS sub_id, s.user_id, s.endpoint, s.p256dh, s.auth, s.time_zone, m.notify, u.notify_default, m.last_notified_at,
              (m.pin_hash IS NOT NULL OR m.encryption IS NOT NULL) AS pinned,
              (CASE WHEN m.role = 'owner' THEN v.hidden ELSE m.hidden END) AS is_hidden,
              (CASE WHEN m.role = 'owner' THEN v.locked_display ELSE m.locked_display END) AS locked_display,
              td.body AS translate_draft,
              tp.body AS translate_prefs
       FROM vault_access a
       JOIN vaults v ON v.id = a.vault_id
       JOIN vault_members m ON m.vault_id = a.vault_id AND m.user_id = a.user_id
       JOIN users u ON u.id = a.user_id
       JOIN push_subscriptions s ON s.user_id = a.user_id
       LEFT JOIN drafts td ON td.user_id = a.user_id AND td.kind = 'translate' AND td.key = a.vault_id
       LEFT JOIN drafts tp ON tp.user_id = a.user_id AND tp.kind = 'translate' AND tp.key = ?
       WHERE a.vault_id = ? AND a.user_id != ? AND m.archived_at IS NULL`,
    )
    .bind(TRANSLATE_PREFS_KEY, msg.vault.id, msg.senderId)
    .all<RecipientRow>();

  if (!results.length) return 0;

  // Group subscriptions by user so throttle & last_notified_at apply once per user across all their browsers.
  const byUser = new Map<string, RecipientRow[]>();
  for (const row of results) {
    const list = byUser.get(row.user_id) ?? [];
    list.push(row);
    byUser.set(row.user_id, list);
  }

  let sent = 0;
  const gone = new Set<string>();
  const notifiedUsers: string[] = [];
  const commentTranslations = new Map<string, { from: string; text: string } | null>();

  // Pre-compute eligible users and group comment translation requests by target language so if one
  // recipient is over their daily quota, another eligible recipient's budget can still translate it.
  const prepared: {
    userId: string;
    eligibleSubs: RecipientRow[];
    title: string;
    isPrivate: boolean;
    baseBody: string;
    url: string;
    tag: string;
    trPref: { enabled: boolean; to: string } | null;
    skipLangs: string[];
  }[] = [];
  const commentUsersByLang = new Map<string, { to: string; userIds: string[] }>();

  for (const [userId, subs] of byUser) {
    // The space's own, or the account's default for its spaces.
    const notify = effectiveNotify(jsonColumn(subs[0].notify, parseVaultNotify), parseNotifyMode(subs[0].notify_default));
    const lastNotifiedAt = subs[0].last_notified_at ?? null;
    const isReplyToMe = msg.repliedToUserIds.has(userId);
    const isPrivate = msg.vault.encrypted || msg.vault.pinned || !!subs[0].pinned;
    const isHidden = isPrivate && !!subs[0].is_hidden;
    const ld = isPrivate ? jsonColumn(subs[0].locked_display, parseLockedDisplay) : null;
    const shownSpace = ld?.style === 'disguise' && ld.name ? ld.name : msg.vault.name;
    // Never reveal a hidden space's name/sender/vaultId or a disguised space's sender on the lockscreen.
    const title = isHidden
      ? 'Notes'
      : ld?.style === 'disguise'
        ? shownSpace
        : msg.isComment
          ? `${msg.senderName} commented in ${shownSpace}`
          : isReplyToMe
            ? `${msg.senderName} replied in ${shownSpace}`
            : `${msg.senderName} in ${shownSpace}`;

    const baseBody = isPrivate
      ? isHidden
        ? (msg.isComment ? 'New comment' : 'New message')
        : ld?.style === 'disguise'
          ? (ld.preview || (msg.isComment ? 'New comment' : 'New message'))
          : ld?.style === 'locked'
            ? msg.vault.encrypted
              ? (msg.isComment ? 'New encrypted comment' : 'New encrypted message')
              : (msg.isComment ? 'New private comment' : 'New private message')
            : (msg.isComment ? 'New comment' : 'New message')
      : msg.snippet;

    // Reply/@mention headers are inside E2EE ciphertext, so treat E2EE messages under 'replies' mode as eligible rather than silently dropping them.
    const effectiveReply = isReplyToMe || (msg.vault.encrypted && !msg.isComment);
    const eligibleSubs = subs.filter(
      (sub) => !gone.has(sub.sub_id) && shouldNotifyVault(notify, { isReplyToMe: effectiveReply, lastNotifiedAt, now, timeZone: sub.time_zone || 'UTC' }),
    );
    if (!eligibleSubs.length) continue;

    const trPref = isPrivate ? null : parseTranslateDraft(subs[0].translate_draft);
    const skipLangs = trPref ? parseSkipLangsDraft(subs[0].translate_prefs) : [];
    if (msg.isComment && !isPrivate && trPref?.enabled && msg.rawText && msg.ai) {
      const storedTo = dbLang(trPref.to);
      const bucket = commentUsersByLang.get(storedTo) ?? { to: trPref.to, userIds: [] };
      bucket.userIds.push(userId);
      commentUsersByLang.set(storedTo, bucket);
    }
    const url = isHidden ? '/vaults/hidden' : `/journal?vault=${encodeURIComponent(msg.vault.id)}`;
    const tag = isHidden ? 'chat:private' : `chat:${msg.vault.id}`;
    prepared.push({ userId, eligibleSubs, title, isPrivate, baseBody, url, tag, trPref, skipLangs });
  }

  for (const [storedTo, { to, userIds }] of commentUsersByLang) {
    const tr = await translateIncomingSnippet(db, msg.ai, userIds, msg.rawText!, to, now, msg.vault.id).catch(() => null);
    commentTranslations.set(storedTo, tr);
  }

  for (const { userId, eligibleSubs, title, isPrivate, baseBody, url, tag, trPref, skipLangs } of prepared) {
    let body = !isPrivate && !trPref?.enabled && msg.sentSnippet ? msg.sentSnippet : baseBody;
    if (!isPrivate && trPref?.enabled) {
      const storedTo = dbLang(trPref.to);
      if (!msg.isComment && msg.cardId && msg.translations) {
        const hit = msg.translations.get(`${msg.cardId}:${storedTo}`);
        if (hit && hit.snippet && !sameLanguage(hit.from, trPref.to) && !matchesSkipLang(hit.from, skipLangs)) {
          body = hit.snippet;
        }
      } else if (msg.isComment) {
        const hit = commentTranslations.get(storedTo);
        if (hit && hit.text && !sameLanguage(hit.from, trPref.to) && !matchesSkipLang(hit.from, skipLangs)) {
          body = hit.text;
        }
      }
    }

    let userSent = false;
    for (const sub of eligibleSubs) {
      if (gone.has(sub.sub_id)) continue;
      const outcome = await send(sub, { title, body, url, tag });
      if (outcome === 'gone') {
        gone.add(sub.sub_id);
        continue;
      }
      if (outcome === 'sent') {
        sent++;
        userSent = true;
      }
    }
    if (userSent) notifiedUsers.push(userId);
  }

  const updates = [
    ...notifiedUsers.map((uid) =>
      db.prepare(`UPDATE vault_members SET last_notified_at = ? WHERE vault_id = ? AND user_id = ?`).bind(now, msg.vault.id, uid),
    ),
    ...[...gone].map((id) => db.prepare(`DELETE FROM push_subscriptions WHERE id = ?`).bind(id)),
  ];
  if (updates.length) await db.batch(updates);
  return sent;
}

/**
 * Sends Web Push notifications to other members of shared vaults when new entries are pushed,
 * honoring each member's per-vault notification settings (mode, throttle, temporary mute, quiet hours).
 */
/** Resolves an anonymous member's space alias if set, else their real name, and finds user IDs matching `@mentions`. */
async function spaceMemberIdentities(db: Database, vaultId: string): Promise<{ user_id: string; name: string; alias: string | null }[]> {
  const { results } = await db
    .prepare(
      `SELECT m.user_id, u.name, m.alias
       FROM vault_members m JOIN users u ON u.id = m.user_id
       WHERE m.vault_id = ?`,
    )
    .bind(vaultId)
    .all<{ user_id: string; name: string; alias: string | null }>();
  return results;
}

function mentionedUserIds(
  members: readonly { user_id: string; name: string; alias: string | null }[],
  text: string,
  senderId: string,
): string[] {
  const handles = extractMentionHandles(text);
  if (!handles.length) return [];
  const wanted = new Set(handles);
  const out: string[] = [];
  for (const m of members) {
    if (m.user_id === senderId) continue;
    const h = mentionHandle(m.alias ?? m.name).toLowerCase();
    if (h && wanted.has(h)) out.push(m.user_id);
  }
  return out;
}

export async function notifyNewMessages(
  db: Database,
  env: PushEnv,
  sender: Pick<Account, 'id' | 'name'>,
  written: Written[],
  now: number,
  sendOverride?: SendPush,
  pretranslated?: ReadonlyMap<string, IncomingTranslation>,
): Promise<number> {
  const fresh = written.filter((w) => !w.previous && !w.record.deleted && now - w.record.updated_at <= MAX_MESSAGE_AGE_MS);
  if (!fresh.length) return 0;

  const send = pushSender(env, now, sendOverride);
  if (!send) return 0;

  const vaultIds = [...new Set(fresh.map((w) => w.record.vault_id))];
  const { results: vaultRows } = await db
    .prepare(`SELECT ${VAULT_INFO} FROM vaults v WHERE v.id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(vaultIds))
    .all<VaultInfoRow>();

  const sharedVaults = new Map<string, SharedVaultInfo>();
  for (const v of vaultRows) {
    if (v.members > 1) sharedVaults.set(v.id, { id: v.id, name: v.name, encrypted: !!v.encryption, pinned: v.lock === 'pin' });
  }
  if (!sharedVaults.size) return 0;

  const translations =
    pretranslated ??
    (env.AI
      ? await autoTranslateIncomingCards(
          db,
          env.AI,
          sender.id,
          fresh.filter((w) => sharedVaults.has(w.record.vault_id)),
          now,
          translateSigningSecret(env),
        ).catch(() => new Map<string, IncomingTranslation>())
      : undefined);

  const membersByVault = new Map<string, { user_id: string; name: string; alias: string | null }[]>();
  const membersFor = async (vaultId: string) => {
    let list = membersByVault.get(vaultId);
    if (!list) {
      list = await spaceMemberIdentities(db, vaultId);
      membersByVault.set(vaultId, list);
    }
    return list;
  };

  // Coalesce entries per vault into one clean notification when a batch pushes several cards at once.
  const byVault = new Map<
    string,
    { vault: SharedVaultInfo; count: number; cardId?: string; senderName: string; snippet: string; sentSnippet?: string; repliedToUserIds: Set<string> }
  >();
  for (const w of fresh) {
    if (w.silent) continue;
    const vault = sharedVaults.get(w.record.vault_id);
    if (!vault) continue;

    const members = await membersFor(vault.id);
    const senderRow = members.find((m) => m.user_id === sender.id);
    let senderName = senderRow?.alias || sender.name;
    let snippet = 'New message';
    let sentSnippet: string | undefined;
    let replyToId: string | null = null;
    let fullText = '';
    let isViewOnce = false;

    if (vault.encrypted || w.record.payload.startsWith('e1:')) {
      snippet = 'New encrypted message';
    } else {
      try {
        const card = parsePayload(w.record.payload);
        if (card.type === 'tag' || card.archived || card.template || card.silent) continue;
        if (senderRow?.alias) senderName = senderRow.alias;
        else if (card.author?.name) senderName = card.author.name;
        const hydratedCard = { ...card, id: w.record.id, vaultId: w.record.vault_id, updatedAt: w.record.updated_at, deleted: false, seq: w.record.seq };
        if (card.viewOnce) {
          isViewOnce = true;
          snippet = card.type === 'note' && card.media === 'photo' ? 'View-once photo' : card.type === 'note' && card.media === 'video' ? 'View-once video' : 'View-once message';
        } else {
          const preview = displayTitle(hydratedCard);
          snippet = preview && preview !== 'Untitled' ? preview.slice(0, 140) : card.liveLocation?.active ? 'Shared live location' : card.location ? 'Shared a location' : 'New message';
          const validSent = card.sentTranslation ? validSentTranslation(card.sentTranslation, extractCardTranslationPieces(hydratedCard)) : null;
          const trSnip = validSent ? translatedSnippet(validSent.pieces) : '';
          if (trSnip) sentSnippet = trSnip;
          fullText = `${card.title} ${plainText(card.content)}`;
        }
        replyToId = card.replyTo?.id ?? null;
      } catch {
        continue;
      }
    }

    const entry = byVault.get(vault.id) ?? { vault, count: 0, cardId: isViewOnce ? undefined : w.record.id, senderName, snippet, sentSnippet, repliedToUserIds: new Set<string>() };
    entry.count++;
    entry.cardId = entry.count === 1 && !isViewOnce ? w.record.id : undefined;
    entry.senderName = senderName;
    entry.snippet = entry.count > 1 ? `${entry.count} new messages` : snippet;
    entry.sentSnippet = entry.count === 1 ? sentSnippet : undefined;
    if (replyToId) {
      const targetUser = await authorOfCard(db, replyToId);
      if (targetUser && targetUser !== sender.id) entry.repliedToUserIds.add(targetUser);
    }
    if (fullText) {
      for (const uid of mentionedUserIds(members, fullText, sender.id)) entry.repliedToUserIds.add(uid);
    }
    byVault.set(vault.id, entry);
  }

  let total = 0;
  for (const item of byVault.values()) {
    total += await dispatchVaultPush(
      db,
      {
        vault: item.vault,
        senderId: sender.id,
        senderName: item.senderName,
        snippet: item.snippet,
        sentSnippet: item.sentSnippet,
        isComment: false,
        repliedToUserIds: item.repliedToUserIds,
        cardId: item.cardId,
        translations,
      },
      send,
      now,
    );
  }
  return total;
}

/** Sends Web Push notifications to other members of a shared vault when a comment is posted on a card. */
export async function notifyNewComment(
  db: Database,
  env: PushEnv,
  sender: Pick<Account, 'id' | 'name'>,
  cardId: string,
  body: string,
  now: number,
  sendOverride?: SendPush,
): Promise<number> {
  const send = pushSender(env, now, sendOverride);
  if (!send) return 0;

  const row = await db
    .prepare(`SELECT ${VAULT_INFO} FROM cards c JOIN vaults v ON v.id = c.vault_id WHERE c.id = ? AND c.deleted = 0`)
    .bind(cardId)
    .first<VaultInfoRow>();
  if (!row || row.members <= 1) return 0;

  const encrypted = !!row.encryption || body.startsWith('e1:');
  const snippet = encrypted ? 'New encrypted comment' : body.slice(0, 140);
  const members = await spaceMemberIdentities(db, row.id);
  const senderRow = members.find((m) => m.user_id === sender.id);
  const repliedToUserIds = new Set<string>();
  const cardAuthor = await authorOfCard(db, cardId);
  if (cardAuthor && cardAuthor !== sender.id) repliedToUserIds.add(cardAuthor);
  if (!encrypted) {
    for (const uid of mentionedUserIds(members, body, sender.id)) repliedToUserIds.add(uid);
  }

  return dispatchVaultPush(
    db,
    {
      vault: { id: row.id, name: row.name, encrypted: !!row.encryption, pinned: row.lock === 'pin' },
      senderId: sender.id,
      senderName: senderRow?.alias || sender.name,
      snippet,
      isComment: true,
      repliedToUserIds,
      rawText: encrypted ? undefined : body,
      ai: env.AI,
    },
    send,
    now,
  );
}
