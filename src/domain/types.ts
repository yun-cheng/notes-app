import type { AnyEncryption } from '../crypto/vaultKeys';
import type { CallInfo } from './calls';
import type { VaultChatSettings, VaultRole } from './chatSettings';
export type { CallInfo, CallKind, CallOutcome } from './calls';
import type { LockedDisplay } from './lockedDisplay';
import type { VaultNotify } from './notifications';
import type { VaultPin } from './pin';

export interface JSONNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: JSONNode[];
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  text?: string;
}

export const EMPTY_DOC: JSONNode = { type: 'doc', content: [{ type: 'paragraph' }] };

/** Fields the sync server can see. Everything else lives in the payload. */
interface CardEnvelope {
  id: string;
  vaultId: string;
  updatedAt: number;
  deleted: boolean;
  seq: number;
}

/** How a web link in an entry is previewed under it: a card with the page's title, description and image, one line, or not at all. */
export type LinkStyle = 'card' | 'compact' | 'off';
/** How an entry's photos show under it: large, as small thumbnails, or as a count that opens them. */
export type PhotoStyle = 'large' | 'thumbs' | 'off';

/** One entry's own preview style. What it leaves out follows the device's setting. */
export interface PreviewStyle {
  links?: LinkStyle;
  photos?: PhotoStyle;
}

/** A place attached to an entry: coordinates, with an optional human-readable label. */
export interface CardLocation {
  lat: number;
  lng: number;
  label?: string;
}

/** Live location sharing state attached alongside `location`: updates periodically until `expiresAt` or stopped. */
export interface LiveLocation {
  /** Epoch ms when live sharing automatically stops. */
  expiresAt: number;
  /** False once the sender stops sharing or the timer expires. */
  active: boolean;
  /** Epoch ms when coordinates were last refreshed. */
  updatedAt: number;
  /** Optional bearing in degrees (0–360) when available from GPS. */
  heading?: number;
  /** Optional speed in m/s when available from GPS. */
  speed?: number;
}

/** Who wrote an entry, stored in the payload so shared vaults work like chat rooms, even offline or encrypted. */
export interface CardAuthor {
  id: string;
  name: string;
  picture?: string | null;
}

/** An entry this entry replies to, keeping a short snapshot in case the original is filtered out or deleted. */
export interface CardReply {
  id: string;
  authorName?: string;
  preview?: string;
  /** Highlighted excerpt quoted from the original entry (shown instead of its whole title). */
  quote?: string;
}

/** A color an entry's bubble can be tinted with. */
export const CARD_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'gray'] as const;
export type CardColor = (typeof CARD_COLORS)[number];
export const isCardColor = (v: unknown): v is CardColor => typeof v === 'string' && (CARD_COLORS as readonly string[]).includes(v);

interface CardCommon extends CardEnvelope {
  createdAt: number;
  title: string;
  content: JSONNode;
  /** IDs of tag cards. Tagging is a typed link to the tag card. */
  tags: string[];
  /** Set from the entry's style menu; missing on most cards. */
  preview?: PreviewStyle;
  /** The bubble's tint, or none. */
  color?: CardColor | null;
  /** Kept from being changed by mistake: it opens to read until this is turned off. Missing on most cards. */
  viewOnly?: boolean;
  /** Put away: kept, searchable and linkable, but out of the journal and the todo counts until unarchived. Missing on most cards. */
  archived?: boolean;
  /**
   * Its place in a board column, set by dragging it there: lower comes first. Missing until it's dragged, when it
   * sits by `createdAt` instead. See `board.ts`.
   */
  position?: number;
  /**
   * Its pages after the first (`content`), in order, shown one at a time in the bubble with a pager. Missing or null
   * on most cards; a blank page is skipped. See `cardPages` in `content.ts`.
   */
  pages?: JSONNode[] | null;
  /**
   * Its one page after the first, from before a card could have more: read as its only page while `pages` is
   * missing, and cleared when its pages are next written.
   */
  back?: JSONNode | null;
  /**
   * Kept to start new entries from: listed under the journal's Templates filter, and out of the rest of the journal,
   * the todo counts and the calendar.
   * See `templates.ts`. Missing on most cards.
   */
  template?: boolean;
  /** Emoji reactions, each with the accounts that put it on. Missing on most cards. See `reactions.ts`. */
  reactions?: Record<string, string[]> | null;
  /** Optional current location attached to the entry. Missing or null on most cards. */
  location?: CardLocation | null;
  /** Live location sharing state paired with `location`. Missing or null on most cards. */
  liveLocation?: LiveLocation | null;
  /** Sent without notification sound / push alert ("Send without sound"). Missing on most cards. */
  silent?: boolean;
  /** Epoch ms when this disappearing entry automatically deletes itself. Missing or null on most cards. */
  expiresAt?: number | null;
  /** View-once entry: sealed until opened, hidden from Photos/search/notification previews. Missing on most cards. */
  viewOnce?: boolean;
  /** Who wrote the entry, for shared vaults acting as chat rooms. Missing on older cards. */
  author?: CardAuthor | null;
  /** Entry this one replies to, rendered as a quoted header inside the bubble. Missing on most cards. */
  replyTo?: CardReply | null;
  /** Epoch ms when pinned inside its vault, rendered in the pinned banner at the top of the vault. Missing on most cards. */
  pinnedAt?: number | null;
  /** The Telegram message it was imported from (since 2026-12-10, `telegramImport.ts`). Missing on most cards. */
  telegram?: TelegramSource | null;
  /** Social / RSS feed attribution when imported into a Feed-Linked Space. Missing on most cards. */
  feed?: CardFeedSource | null;
  /** Who it was forwarded from, shown over it as Telegram shows it. Missing on most cards. */
  forwardedFrom?: string | null;
  /** When its words were last changed after it was sent, shown as "edited". Only imported messages have it so far. */
  editedAt?: number | null;
  /**
   * Translation created at send time ("Translate on send") while preserving the sender's exact original text on the
   * card. Inside our app this renders with native translation UI; on external Telegram bridges it is sent alongside the
   * original so recipients who don't use our app see both.
   */
  sentTranslation?: SentTranslation | null;
  /**
   * A line about the chat rather than a message in it ("Ann added Sam"), shown small in the middle as Telegram does.
   * `pinned` is one written when its author pinned the entry it replies to (since 2026-12-10, `spaceEvents.ts`), its
   * words made as it's shown, so each member reads You for themself. The other kinds are only on the lines made, never
   * stored, from a shared space's record, saying which icon each shows.
   */
  service?: boolean | ServiceKind;
}

/** What a line about a chat says happened: its icon. */
export type ServiceKind = 'pinned' | 'created' | 'added' | 'joined' | 'left' | 'removed' | 'renamed';

/** Translation generated when sending an entry with "Translate on send" enabled, while keeping the original text intact. */
export interface SentTranslation {
  /** Detected BCP 47 source language of the original text. */
  from: string;
  /** Target BCP 47 language code the sender translated into. */
  to: string;
  /** Translated pieces matching `extractCardTranslationPieces(card)` (title + body text chunks). */
  pieces: string[];
  /** Snapshot of the original source text (`origPieces.join('\n')`) so edits automatically invalidate stale translations. */
  source: string;
  /** Where this translation was produced (`server` = Gemma 4 Workers AI, `device` = browser on-device fallback). */
  via?: 'server' | 'device';
  /** Server HMAC proof returned by `/api/translate/text` so sync push can verify Gemma 4 provenance before caching in D1. */
  sig?: string;
}

/** Supported social / feed platforms for Feed-Linked Spaces. */
export type FeedPlatform = 'instagram' | 'threads' | 'x' | 'facebook' | 'youtube' | 'reddit' | 'bluesky' | 'mastodon' | 'ptt' | 'dcard' | 'rss' | 'web';

/** Dcard poster/commenter gender icon indicator (`M` = male blue, `F` = female pink, `D` = neutral/Dcard). */
export type DcardGender = 'M' | 'F' | 'D';

/** Sanitized nested reply (`B{floor}-{subFloor}`) inside a Dcard comment thread. */
export interface DcardSubComment {
  subFloor: number;
  author: string;
  content: string;
  likeCount?: number;
  isHost?: boolean;
  gender?: DcardGender;
  /** Custom HTTPS avatar image URL for persona/creator commenters when present. */
  avatar?: string;
  /** Verified unique commenter identity (`'op'` or `'persona:<handle>'`); omitted for non-unique school/department/anonymous commenters. */
  authorKey?: string;
  createdAt?: number;
}

/** Sanitized embedded/quoted Dcard post referenced inside another Dcard post. */
export interface DcardQuotedPost {
  postId: string;
  url: string;
  title: string;
  excerpt?: string;
  forum?: string;
  forumName?: string;
  author?: string;
  gender?: DcardGender;
  /** Custom HTTPS avatar image URL for persona/creator authors when present. */
  avatar?: string;
  likeCount?: number;
  commentCount?: number;
}

/** Sanitized B1/B2 comment snapshot captured from a Dcard article. */
export interface DcardComment {
  floor: number;
  /** Optional opaque Dcard comment ID used for single-call on-demand subcomment loading. */
  commentId?: string;
  author: string;
  content: string;
  likeCount?: number;
  isHost?: boolean;
  /** True when the post author (OP) pinned this comment to the top of the thread (`置頂留言`). */
  isPinned?: boolean;
  /** True when Dcard's popular-comments endpoint (`popular=true`) featured this comment. */
  isPopular?: boolean;
  gender?: DcardGender;
  /** Custom HTTPS avatar image URL for persona/creator commenters when present. */
  avatar?: string;
  /** Verified unique commenter identity (`'op'` or `'persona:<handle>'`); omitted for non-unique school/department/anonymous commenters. */
  authorKey?: string;
  createdAt?: number;
  /** Total nested reply count reported by Dcard (may exceed cached `subComments.length`). */
  subCommentCount?: number;
  /** Sanitized nested replies (`B{floor}-{subFloor}`) rendered in Threads style. */
  subComments?: DcardSubComment[];
}

/** Origin metadata stored on entries imported from a connected RSS / RSSHub / social push feed. */
export interface CardFeedSource {
  platform: FeedPlatform;
  /** Human-readable source label (e.g. "Instagram @natgeo" or "RSSHub Threads"). */
  source?: string;
  /** Original post author name or @handle. */
  author?: string;
  /** Original post permalink. */
  url?: string;
  /** Up to 6 HTTPS media preview URLs (shown inline when not yet archived to Drive). */
  images?: string[];
  /** External image URLs already archived to Drive attachments on this card, so they aren't re-rendered or re-saved. */
  archivedImages?: string[];
  /** Stable deduplication ID from the upstream feed or bridge. */
  externalId?: string;
  /** Taiwan PTT board name (e.g. "Gossiping", "Stock", "Soft_Job"). */
  pttBoard?: string;
  /** Taiwan PTT push display label ("爆", "42", "X1"). */
  pttPushLabel?: string;
  /** Taiwan PTT numeric net push score at import time. */
  pttPushScore?: number;
  /** Taiwan PTT comment (推文) count at import time. */
  pttCommentCount?: number;
  /** Taiwan Dcard forum alias (e.g. "tech_job", "stock", "trending"). */
  dcardForum?: string;
  /** Taiwan Dcard forum display name (e.g. "科技業", "股票"). */
  dcardForumName?: string;
  /** Taiwan Dcard heart (❤️) like count at import/sync time. */
  dcardLikeCount?: number;
  /** Taiwan Dcard comment (留言) count at import/sync time. */
  dcardCommentCount?: number;
  /** Taiwan Dcard bookmark / saved (收藏) count at import/sync time. */
  dcardCollectionCount?: number;
  /** Taiwan Dcard post impression / reach count (e.g. `200000` for `20萬+次曝光`, `>= 1000000` for 紫爆). */
  dcardImpressions?: number;
  /** Exact Dcard impression mark label when provided (e.g. `"20萬+次曝光"`, `"100萬+次曝光"`). */
  dcardImpressionLabel?: string;
  /** Taiwan Dcard post author gender icon indicator (`M` / `F` / `D`). */
  dcardAuthorGender?: DcardGender;
  /** Custom HTTPS avatar image URL for Dcard persona/creator post authors. */
  dcardAuthorAvatar?: string;
  /** Native Dcard topic tags attached to the post (e.g. `["台積電", "面試", "請益"]`). */
  dcardTopics?: string[];
  /** Embedded or referenced Dcard posts quoted inside this post. */
  dcardQuotedPosts?: DcardQuotedPost[];
  /** Up to 50 sanitized B1/B2 Dcard comments captured via extension or bridge. */
  dcardComments?: DcardComment[];
  /** Epoch ms when the full Dcard post detail was last captured (prevents repeat re-syncs of short/0-comment posts). */
  dcardDetailSyncedAt?: number;
  /** Epoch ms when this feed post was last imported or refreshed from its source. */
  syncedAt?: number;
  /**
   * Epoch ms when this post reached the space, by the server's clock, never changed after: what a space's unread count
   * goes by, as a post can arrive long after it was published. Missing from posts imported before 2026-12-26.
   */
  importedAt?: number;
}

/** Where an imported entry came from in Telegram: the chat's ID and the message's. */
export interface TelegramSource {
  chat: string;
  id: number;
  /**
   * Its photo or video, still to come from Telegram (a linked chat brings words first): what it is, its size in
   * pixels and Telegram's own tiny blurred picture of it (a `data:` JPEG of about 1 KB), to stand in at its shape
   * until it comes. Gone once it's here.
   */
  coming?: TelegramComing;
}

export interface TelegramComing {
  kind: 'photo' | 'video';
  look?: 'round' | 'gif';
  width?: number;
  height?: number;
  thumb?: string;
}

/** The kind of a pure media entry (one photo, video, voice message or file, with optional caption). */
export type MediaKind = 'photo' | 'video' | 'audio' | 'file';

export interface NoteCard extends CardCommon {
  type: 'note';
  /**
   * Set on a stack, and only there: the entries grouped in it, in their order. Its own title and text describe it.
   * See `stacks.ts`.
   */
  stack?: string[];
  /**
   * Set on a pure photo, video, voice or file entry (since 2026-12-06): shown as a frameless media bubble in the
   * stream, opened straight in its viewer, and managed as its own item. See `mediaEntry.ts`.
   */
  media?: MediaKind | null;
  /**
   * Shared ID across pure photo/video entries sent together in one batch, so the stream groups consecutive ones into
   * a single collage bubble while each stays its own independent entry.
   */
  batch?: string | null;
  /** Structured voice/video/group call record (since 2026-12-12, `calls.ts`), rendered as a CallBubble. */
  call?: CallInfo | null;
}
/** How a todo comes back: every N days, weeks, months or years, or every weekday (Monday to Friday, `every` 1). */
export type RepeatUnit = 'day' | 'week' | 'month' | 'year' | 'weekday';
export interface Repeat {
  unit: RepeatUnit;
  every: number;
}

export interface TodoCard extends CardCommon {
  type: 'todo';
  status: 'open' | 'done';
  /** Local date key (YYYY-MM-DD), or null for no due date. */
  due: string | null;
  /** Local time on the due date (HH:MM, 24-hour). Missing or null: any time that day. */
  dueTime?: string | null;
  /**
   * The day work on it starts (YYYY-MM-DD), on or before its due date: the calendar and the timeline show the todo
   * from then until it's due. Missing or null on most todos.
   */
  start?: string | null;
  /** Set on a repeating todo: ticking it moves `due` to the next time instead of finishing it. See `repeat.ts`. */
  repeat?: Repeat | null;
  /**
   * Open but on hold, waiting on someone or something: left out of what's due, and never overdue. Ticking it done
   * takes this off. Missing on most todos.
   */
  waiting?: boolean;
  completedAt: number | null;
}
export interface TagCard extends CardCommon {
  type: 'tag';
  /** A pinned tag appears in the sidebar and acts as a folder. */
  pinned: boolean;
  /**
   * Set on a tag group, like Priority or Topics, and never on a tag put on entries: the tags in it, in order.
   * See `tagGroups.ts`.
   */
  members?: string[];
  /** A group's rule: an entry takes one of its tags (Priority) or any number (Topics). */
  choice?: 'one' | 'many';
  /** A group whose order ranks its tags (High before Low), so the journal can sort by it. */
  ordered?: boolean;
  /**
   * Kept to its vault: offered only on entries living there, and seen by everyone in it. Without it, a tag is for
   * every vault, as tags made before 2026-11-22 and a group's are. See `tagScope.ts`.
   */
  scope?: 'vault';
}

export type Card = NoteCard | TodoCard | TagCard;
export type CardType = Card['type'];
export const CARD_TYPES: readonly CardType[] = ['note', 'todo', 'tag'];

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type CardPayload = DistributiveOmit<Card, keyof CardEnvelope>;

/** The stored and synced shape. `payload` is opaque: JSON now, ciphertext later. */
export interface CardRecord {
  id: string;
  vault_id: string;
  updated_at: number;
  deleted: boolean;
  seq: number;
  payload: string;
  /** Optional server-visible expiry timestamp (epoch ms) so disappearing entries prune even in E2EE spaces. */
  expires_at?: number | null;
  /** Optional transient push-only flag so silent E2EE sends suppress server push notifications. */
  silent?: boolean;
}

export type AiAccess = 'off' | 'read' | 'write';
export type AiAccessSetting = AiAccess | 'default';

export interface Vault {
  id: string;
  name: string;
  owner_id: string;
  lock: 'none' | 'pin';
  /** Effective permanent AI access for this vault. Encrypted vaults are always 'off'. */
  ai_access: AiAccess;
  /** Explicit per-vault override, or null when following the owner's default AI access. */
  ai_access_override?: AiAccess | null;
  /** Active temporary MCP/AI access grant ('read' | 'write') while `ai_access_until > now`. Owner-only, non-E2EE. */
  ai_temp_access?: Exclude<AiAccess, 'off'> | null;
  /** Epoch ms when `ai_temp_access` expires, or null/undefined when inactive. */
  ai_access_until?: number | null;
  /** Owner-controlled toggle for server-side Gemma 4 translation (always false for E2EE). Missing defaults to true. */
  cloud_translate?: boolean;
  /** Owner-controlled toggle for server-side photo OCR & object search (always false for E2EE). Missing defaults to true. */
  photo_ocr?: boolean;
  created_at: number;
  /** Set when `lock` is 'pin'. */
  pin: VaultPin | null;
  /** Left out of the app entirely until unlocked. */
  hidden: boolean;
  /** How this account chooses to show this private space while locked (discreet, disguised name/icon/preview, or classic lock). */
  locked_display?: LockedDisplay | null;
  /** This account's role in the vault, from the server. Missing for a vault made before sign-in. */
  role?: VaultRole;
  /** How many people can see it, including the owner. */
  members?: number;
  /**
   * Set when the vault is end-to-end encrypted. Only ever with a PIN. Its owner gets the vault key wrapped under their
   * PIN and the recovery key; anyone else gets their own copy (see `MemberKey`), or `member: null` before they ask.
   */
  encryption?: AnyEncryption | null;
  /** For the owner of an encrypted vault: how many members asked for its key and wait to be let in. */
  waiting?: number;
  /**
   * Set by the owner of a vault locked by their PIN: everyone in it must lock it with a PIN of their own before they
   * see anything in it. `lock`, `pin` and `hidden` are this account's own, as each member's lock is theirs.
   */
  members_need_pin?: boolean;
  /**
   * True while this account is a member who hasn't yet set the PIN the owner asks for, or, in an encrypted vault,
   * hasn't been let in by the owner: the server sends none of its cards.
   */
  withheld?: boolean;
  /** This account's notification settings for this vault (mode, throttle, mute, quiet schedule). */
  notify?: VaultNotify | null;
  /** Admin-controlled room settings (description, broadcast mode, pin restriction, slow mode). */
  chat?: VaultChatSettings | null;
  /** Epoch ms when this account pinned this vault to the top of its vault list, or null/undefined if unpinned. */
  pinned_at?: number | null;
  /** Epoch ms when this account archived this whole space out of the main sidebar list, or null/undefined if active. */
  archived_at?: number | null;
  /** This account's pseudonymous display alias in this space when joined anonymously, or null/undefined. */
  my_alias?: string | null;
  /** Space-scoped pseudonymous author ID (`anon:<uuid>`) paired with `my_alias`, never exposing `user_id` to others. */
  my_alias_id?: string | null;
  /** In a 2-member shared space, the other member's display identity (or anonymous alias) for sidebar/header avatars. */
  peer?: { id: string; name: string; picture?: string | null; anonymous?: boolean } | null;
}
