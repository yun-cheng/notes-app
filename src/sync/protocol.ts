import type { AiScope } from '../domain/aiScope';
import type { ChatFolder } from '../domain/chatFolders';
import type { ServerFeatureFlags, UserFeaturesState } from '../domain/features';
import type { NotifyMode } from '../domain/notifications';
import type { SettingsChange } from '../domain/settingsChanges';
import type { MemberRole, VaultRole } from '../domain/chatSettings';
import type { FeedBoardDiscovery } from '../domain/feedAdaptive';
import type { FeedBriefing, FeedBriefingWindow, FeedCardAi, FeedFeedbackSignal, FeedTasteProfile } from '../domain/feedDigest';
import type { FeedPass } from '../domain/feedPasses';
import type { PttComment } from '../domain/pttParser';
import type { ShortMediaHost } from '../domain/shortMediaLink';
import type { AiAccess, CardRecord, FeedPlatform, Vault } from '../domain/types';

export const PUSH_LIMIT = 40;
export const PULL_LIMIT = 200;
export const MAX_PAYLOAD_BYTES = 1_900_000;

export interface Account {
  id: string;
  email: string;
  name: string;
  /** The Google profile photo's address. Missing from a server older than photos, and for an account without one. */
  picture?: string | null;
}

/** The accounts signed in on this browser, the newest sign-in first. */
export interface SignedInAccounts {
  accounts: Account[];
}

/** What deleting an account would take: the vaults it owns, with their entries and other members, and how many vaults of other people it's in. */
export interface AccountSummary {
  vaults: { id: string; name: string; cards: number; others: number }[];
  joined: number;
}

export interface SessionInfo {
  user: Account;
  vaults: Vault[];
  features?: UserFeaturesState;
}

export interface AdminFeaturesResponse {
  flags: ServerFeatureFlags;
}

export interface ConfigResponse {
  googleClientId: string;
  /** The Google client the Mac and iPhone apps sign in with; empty where the server has none. */
  googleAppleClientId?: string;
  /** Optional public PostHog project API key (cookieless explicit events only, never autocapture or replay). */
  posthogKey?: string;
  /** Optional PostHog ingest host (defaults to https://us.i.posthog.com). */
  posthogHost?: string;
  /** Optional public Sentry DSN (errors-only crash reporting, no replay). */
  sentryDsn?: string;
}

/** A record's `seq` on push is the last server version this device saw. */
export type PushResult =
  | { id: string; status: 'ok'; seq: number }
  /** Both sides changed. This device's version was newer and was saved; `loser` is what it replaced. */
  | { id: string; status: 'conflict_client_won'; seq: number; loser: CardRecord }
  /** Both sides changed. The server's version was newer and was kept. */
  | { id: string; status: 'conflict_server_won'; server: CardRecord }
  /**
   * This account may not make that change (no longer an editor, say). `server` is the card as the server has it, when
   * the account can still read it, for the device to take instead.
   */
  | { id: string; status: 'forbidden'; server?: CardRecord }
  /** `bad_clock`: the device's clock is more than a day ahead of the server's. */
  | { id: string; status: 'retry' | 'too_large' | 'bad_clock' };

export interface PushResponse {
  results: PushResult[];
}

/** A card shared with everyone in one of this account's vaults. It shows in that vault as well as its own. */
export interface VaultShare {
  card_id: string;
  vault_id: string;
}

/** What `/shared` answers. `vaults` is left out by servers from before it, and then there are none. */
export interface SharedResponse {
  cards: SharedCard[];
  vaults?: VaultShare[];
  /** Cards this account can see that have comments not yet resolved, and how many. Missing from older servers. */
  comments?: CommentCount[];
  /** User's custom chat folders grouping vaults. Missing from older servers. */
  folders?: ChatFolder[];
  /** The account's default for being told of what's new in its shared spaces; null is every message. Missing from older servers. */
  notify_default?: NotifyMode | null;
}

/** How many comments on a card are still open (not resolved). */
export interface CommentCount {
  card_id: string;
  open: number;
}

/** A card shared with this account from outside its vaults, and the strongest role it has. */
export interface SharedCard {
  card_id: string;
  role: 'view' | 'comment' | 'edit';
  shared_by: string;
}

/** An AI app the user connected, as Settings lists it. */
export interface ConnectedApp {
  id: string;
  name: string;
  /** What it reaches: the notes open to AI, or only the reports people send. */
  scope: AiScope;
  created_at: number;
  last_used_at: number | null;
}

export interface AiAppsResponse {
  apps: ConnectedApp[];
  /** Default AI access for open vaults owned by this account. Missing on older servers. */
  default_access?: AiAccess;
  /** Whether AI apps may change this account's settings (the few they're let). Missing on older servers. */
  settings?: boolean;
}

export type AiCardAction = 'created' | 'edited' | 'trashed' | 'restored';

/** Snapshot carried on the newest unencrypted AI version of a card so the AI Activity feed can offer inline Undo. */
export interface AiCardUndoData {
  started_at: number;
  after_payload: string;
  after_deleted: boolean;
  before: { payload: string; deleted: boolean } | null;
}

export interface AiCardActivityItem {
  kind: 'card';
  id: string;
  at: number;
  via: string;
  action: AiCardAction;
  card_id: string;
  version_id: number;
  vault_id: string;
  vault_name: string | null;
  title: string | null;
  card_type: 'note' | 'todo' | 'tag' | null;
  deleted: boolean;
  locked: boolean;
  /** Present only when this AI version is the card's latest version and is not encrypted. */
  undo?: AiCardUndoData;
}

export interface AiSettingActivityItem {
  kind: 'setting';
  id: string;
  at: number;
  via: string;
  change: SettingsChange;
  /** True when no newer change has been logged for this same setting yet. */
  is_latest?: boolean;
}

export type AiActivityItem = AiCardActivityItem | AiSettingActivityItem;

export interface AiActivityResponse {
  items: AiActivityItem[];
  /** Count of edits & settings changes made per AI app name in the last 7 days. */
  counts_7d: Record<string, number>;
}

export interface PullResponse {
  records: CardRecord[];
  /** Cards that moved out of this account's reach, to remove from the device. */
  gone?: string[];
  next: number;
  more: boolean;
}

/** One entry on a card's history page. Times come from the editing device's clock. */
export interface VersionInfo {
  id: number;
  started_at: number;
  saved_at: number;
  /** Who made it, or null for a card's state from before history was kept. */
  author: string | null;
  /** The AI app that made it on the author's behalf, or null. */
  via: string | null;
}

export interface VersionsResponse {
  versions: VersionInfo[];
}

export interface VersionResponse extends VersionInfo {
  payload: string;
}

/**
 * One change in the app-wide history: a saved version of a card this account can read, with the version it
 * replaced. Payloads are as the cards store them, so an encrypted vault's are encrypted here too.
 */
export interface RecentVersion extends VersionInfo {
  card_id: string;
  /** The vault the card is in now. */
  vault_id: string;
  payload: string;
  /** Whether the card was in the Trash at this version. */
  deleted: boolean;
  /** The version before it, or null when this is the card's first. */
  before: { payload: string; deleted: boolean } | null;
  /** Made by the account asking. */
  mine: boolean;
  /**
   * For the asker's own versions made by a device that said which it was: whether that is the device asking, and
   * what the device calls itself. Null for other people's versions, AI apps, and apps that don't say.
   */
  device: { here: boolean; name: string | null } | null;
}

export interface RecentVersionsResponse {
  /** Newest first, by when they were last saved. */
  versions: RecentVersion[];
  /** Pass as `before` for the next, older page. Null when there is none. */
  next: string | null;
}

/** Current user's server translation usage for today (UTC). Saved/cached hits don't count toward `limit`. */
export interface TranslateUsage {
  used: number;
  limit: number;
  day: string;
}

/**
 * An entry's words translated by the server, for a browser that can't on the device: the language they were in,
 * and the pieces in order. `same` when they're in that language already and there's nothing else to turn them into.
 */
export type ServerTranslation =
  | { kind: 'done'; from: string; to: string; pieces: string[]; usage?: TranslateUsage; sig?: string }
  | { kind: 'same'; from: string; usage?: TranslateUsage };

/** One entry's result inside a whole-space batch translation (`POST /api/translate/batch`). */
export type ServerBatchTranslationItem =
  | { cardId: string; kind: 'done'; from: string; to: string; pieces: string[] }
  | { cardId: string; kind: 'same'; from: string }
  | { cardId: string; kind: 'skipped' };

export interface ServerBatchTranslation {
  results: ServerBatchTranslationItem[];
  usage?: TranslateUsage;
}

/** A durable translation stored in D1 and synced across devices (and shared-space members). */
export interface SyncedTranslation {
  cardId: string;
  source: string;
  from: string;
  to: string;
  pieces: string[];
  updatedAt: number;
}

export interface TranslationsResponse {
  translations: SyncedTranslation[];
  next: number;
  more: boolean;
}

/** Who receives an entry reminder: only the person who set it (`me`) or everyone in the space (`everyone`). */
export type EntryReminderScope = 'me' | 'everyone';

/** An upcoming reminder attached to an existing entry (note, todo, photo, or chat message). */
export interface EntryReminderItem {
  id: string;
  cardId: string;
  vaultId: string;
  userId: string;
  scope: EntryReminderScope;
  remindAt: number;
  /** Preview title for notifications (empty string for encrypted vaults so server never holds plaintext). */
  title: string;
  createdAt: number;
  updatedAt: number;
}

/** A Telegram-style scheduled message waiting to be published at `sendAt`. */
export interface ScheduledCardItem {
  id: string;
  vaultId: string;
  userId: string;
  sendAt: number;
  /** Card JSON payload (or `e1:` ciphertext for encrypted vaults). */
  payload: string;
  /** Whether to also send a reminder notification when published. */
  remind: boolean;
  remindScope: EntryReminderScope;
  createdAt: number;
  updatedAt: number;
}

export interface EntryRemindersResponse {
  reminders: EntryReminderItem[];
  scheduled: ScheduledCardItem[];
  /** Server epoch ms when this snapshot was built (used by clients to avoid clock-skew delivery loops). */
  serverNow?: number;
}

/** What the server heard in one piece of a voice message: its words, their language, and when each stretch starts, in seconds. */
export interface ServerTranscript {
  text: string;
  language: string | null;
  cues: { start: number; text: string }[];
}

/** What a link's page says about itself, for a preview card. Only `url` is certain. */
export interface LinkPreview {
  url: string;
  title?: string;
  description?: string;
  /** An https image address from the page. */
  image?: string;
  site?: string;
}

/** The boxes whose drafts are kept for an account: journal/comment drafts, synced read state (`seen`), sticker metadata (`stickers`), and per-space translation settings (`translate`). */
export const DRAFT_KINDS = ['journal', 'comment', 'seen', 'stickers', 'translate'] as const;
export type DraftKind = (typeof DRAFT_KINDS)[number];

/** A draft as a device sends it (`PUT /api/drafts`): `value` is the draft, or null once it's sent or emptied. */
export interface DraftChange {
  kind: DraftKind;
  key: string;
  value: unknown;
}

/** A draft as the server gives it back, with when it arrived there, by the server's clock. */
export interface ServerDraft extends DraftChange {
  at: number;
}

/** `GET /api/drafts?since=`: those changed after `since`, and the time to ask from next. */
export interface DraftsResponse {
  drafts: ServerDraft[];
  at: number;
}

/** A feed post read, or marked unread again, as a device sends it (`PUT /api/feeds/reads`) and gets others' back. */
export interface FeedReadChange {
  cardId: string;
  /**
   * When it was: the latest wins, whichever device's reaches the server last. By the device's clock as sent, along with
   * what that clock says `now`, for the server to put it right; by the server's as answered.
   */
  at: number;
  read: boolean;
}

/** `GET /api/feeds/reads?since=`: those changed after `since`, and the time to ask from next. */
export interface FeedReadsResponse {
  reads: FeedReadChange[];
  at: number;
}

/** Someone in a vault, as its People list shows them. */
export interface Member {
  user_id: string;
  name: string;
  email: string;
  picture?: string | null;
  role: VaultRole;
  /** Whether they've locked the vault with a PIN of their own, as its owner may ask everyone to. */
  locked: boolean;
  /** True when this member joined anonymously; their real name, email, and user ID are hidden behind `name` and `user_id` (`anon:…`). */
  anonymous?: boolean;
  /** True when this member row is the signed-in account viewing the list (needed because anonymous rows carry `alias_id`). */
  isYou?: boolean;
  /**
   * In an encrypted vault, someone who asked for its key: their public key, for the owner to seal it to and to show as
   * a code to compare, and whether the owner let them in.
   */
  key?: { public: string; given: boolean } | null;
}

export interface VaultPeople {
  members: Member[];
  /** Invited by email, not signed in yet. */
  invites: { email: string; role: MemberRole }[];
}

/** An active invite link for joining a shared space. */
export interface VaultInviteLink {
  token: string;
  role: 'editor' | 'viewer';
  allowAnonymous: boolean;
  createdAt: number;
  expiresAt: number | null;
  maxUses: number | null;
  uses: number;
  createdByName: string;
}

/** Public preview of a space invite link before joining. */
export interface InviteLinkPreview {
  vaultName: string;
  inviterName: string;
  role: 'editor' | 'viewer';
  allowAnonymous: boolean;
  suggestedAlias?: string;
  encrypted: boolean;
  membersNeedPin: boolean;
  membersCount: number;
  expiresAt: number | null;
  remainingUses: number | null;
}

/** Result of accepting a space invite link. */
export interface JoinInviteResult {
  vaultId: string;
  vaultName: string;
  role: VaultRole;
  alreadyMember: boolean;
  anonymous?: boolean;
  alias?: string | null;
  aliasId?: string | null;
  encrypted: boolean;
  membersNeedPin: boolean;
}

/** Account-level reciprocal chat privacy settings and custom avatar state. */
export interface ChatPrivacy {
  shareOnline: boolean;
  shareRead: boolean;
  avatar: string | null;
  googlePicture: string | null;
}

/** Per-member live presence & read-receipt state inside a shared space. */
export interface SpaceMemberPresence {
  id: string;
  name: string;
  picture?: string | null;
  anonymous?: boolean;
  isYou?: boolean;
  /** Null when either viewer or member disabled online status sharing. */
  online: boolean | null;
  /** Epoch ms when last active, or null when hidden/unknown. */
  lastSeenAt: number | null;
  /** Epoch ms of the newest message read by this member, or null when read receipts are disabled. */
  readAt: number | null;
}

/** Live presence, typing indicators, and read receipts for a shared space. */
export interface SpacePresenceResponse {
  shareOnline: boolean;
  shareRead: boolean;
  members: SpaceMemberPresence[];
  typing: { id: string; name: string }[];
}

export interface AdminMcpToolStat {
  operation: string;
  scope: string;
  calls: number;
  errors: number;
  avgMs: number;
  maxMs: number;
}

export interface AdminMcpClientStat {
  client: string;
  calls: number;
  errors: number;
  avgMs: number;
}

export interface AdminMcpDailyPoint {
  day: string;
  calls: number;
  errors: number;
}

export interface AdminServerErrorRow {
  day: string;
  method: string;
  route: string;
  status: number;
  errorName: string;
  count: number;
  lastAt: number;
}

export interface AdminClientErrorRow {
  day: string;
  platform: string;
  appVersion: string;
  route: string;
  errorName: string;
  messageKey: string;
  count: number;
  lastAt: number;
}

export interface AdminSlowRouteRow {
  method: string;
  route: string;
  count: number;
  avgMs: number;
  maxMs: number;
  lastAt: number;
}

export interface AdminCronJobRow {
  job: string;
  lastRunAt: number;
  lastOkAt: number | null;
  lastStatus: string;
  lastMs: number;
  lastError: string | null;
  runCount: number;
  failCount: number;
}

export interface AdminDauPoint {
  day: string;
  dau: number;
}

export interface AdminEventCount {
  event: string;
  count: number;
}

export interface AdminPageCount {
  route: string;
  views: number;
}

export interface AdminAnalyticsDailyPoint {
  day: string;
  pageViews: number;
  actions: number;
}

export interface AdminTranslateDailyPoint {
  day: string;
  calls: number;
  users: number;
}

/** Owner-only aggregate health, usage, MCP, product analytics, and error summary (`GET /api/admin/health`). Metadata only, zero user content. */
export interface AdminAlertStateRow {
  alertKey: string;
  lastSentAt: number;
  lastCount: number;
}

export interface AdminHealthResponse {
  generatedAt: number;
  days: number;
  platform: string | null;
  users: {
    total: number;
    dau: number;
    wau: number;
    mau: number;
    activeSessions: number;
    new7d: number;
    new30d: number;
    dailyActive: AdminDauPoint[];
  };
  content: {
    vaults: number;
    sharedVaults: number;
    encryptedVaults: number;
    pinLockedVaults: number;
    activeCards: number;
    trashedCards: number;
    attachments: number;
    attachmentBytes: number;
    openReports: number;
  };
  integrations: {
    drive: number;
    notion: number;
    googlePhotos: number;
    telegramUsers: number;
    aiApps: number;
  };
  mcp: {
    totalCalls: number;
    totalErrors: number;
    avgMs: number;
    maxMs: number;
    byTool: AdminMcpToolStat[];
    byClient: AdminMcpClientStat[];
    daily: AdminMcpDailyPoint[];
  };
  translations: {
    model: string;
    dailyLimit: number;
    todayCalls: number;
    todayUsers: number;
    cappedUsersToday: number;
    windowCalls: number;
    windowUsers: number;
    storedEntries: number;
    daily: AdminTranslateDailyPoint[];
    byTargetLang: { lang: string; count: number }[];
  };
  analytics: {
    pageViews: number;
    featureActions: number;
    topPages: AdminPageCount[];
    topFeatures: AdminEventCount[];
    byPlatform: { platform: string; count: number }[];
    daily: AdminAnalyticsDailyPoint[];
  };
  clientErrors: {
    total24h: number;
    totalWindow: number;
    byPlatform: { platform: string; count: number }[];
    recent: AdminClientErrorRow[];
  };
  slowRequests: {
    totalWindow: number;
    routes: AdminSlowRouteRow[];
  };
  crons: {
    jobs: AdminCronJobRow[];
    queues: {
      driveDeletions: number;
      pendingReports: number;
      activeUploads: number;
    };
  };
  alerts: {
    thresholds: {
      serverErrors24h: number;
      clientErrors24h: number;
    };
    cooldownHours: number;
    sent: AdminAlertStateRow[];
  };
  external: {
    posthogConfigured: boolean;
    posthogUrl: string | null;
    sentryConfigured: boolean;
    sentryUrl: string | null;
  };
  errors: {
    total24h: number;
    totalWindow: number;
    recent: AdminServerErrorRow[];
  };
}

export type SpaceFeedKind = 'rss' | 'push';

export interface SpaceFeedItem {
  id: string;
  vaultId: string;
  kind: SpaceFeedKind;
  platform: FeedPlatform;
  url: string | null;
  title: string;
  intervalMinutes: number;
  nextPollAt: number;
  lastPolledAt: number | null;
  lastError: string | null;
  lastItemCount: number;
  paused: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SpaceFeedListResponse {
  feeds: SpaceFeedItem[];
}

export interface CreateSpaceFeedResponse {
  feed: SpaceFeedItem;
  imported?: number;
  skipped?: number;
  /** Returned ONCE when creating or rotating a `push` bridge feed. */
  token?: string;
  pushUrl?: string;
}

export interface SyncSpaceFeedResponse {
  feed: SpaceFeedItem;
  imported: number;
  skipped: number;
}

export interface ClearSpaceFeedsResponse {
  cleared: number;
  keptPinned: number;
  /** Posts kept because someone in the space saved them, and that aren't pinned too. Missing from an older server. */
  keptSaved?: number;
  hasMore?: boolean;
}

export type FeedFetchLogKind = 'board' | 'post' | 'comments' | 'topic';
export type FeedFetchLogStatus = 'ok' | 'rate_limited' | 'verify' | 'error' | 'skipped';

export interface FeedFetchLogItem {
  id: string;
  at: number;
  kind: FeedFetchLogKind;
  platform: FeedPlatform | 'web';
  target: string;
  source: string;
  status: FeedFetchLogStatus;
  imported?: number;
  updated?: number;
  count?: number;
  message?: string;
}

export interface SpaceFeedLogsResponse {
  logs: FeedFetchLogItem[];
}

export interface RefetchFeedCardResponse {
  ok: true;
  syncedAt: number;
  updated: boolean;
  commentCount?: number;
}

export interface FeedAiUsage {
  used: number;
  limit: number;
  remaining: number;
  resetsAt: string;
}

export interface FeedDigestStateResponse {
  enrichments: FeedCardAi[];
  profile: FeedTasteProfile;
  votes: Record<string, -1 | 0 | 1>;
  /** Per-user bookmarked/saved feed posts (`cardId -> savedAt` epoch ms). */
  saved?: Record<string, number>;
  /** Posts scrolled past without being opened, the latest first (`cardId -> how often`). */
  passes?: Record<string, FeedPass>;
  unenrichedCount: number;
  usage: FeedAiUsage;
  aiAvailable: boolean;
  /** Fresh (<24h) cached 24h global briefing, e.g. from the scheduled Morning Briefing. */
  latestMorningBriefing?: FeedBriefing | null;
  /** Compact Int8 BGE-M3 embeddings keyed by cardId (from shared public-URL cache). */
  embeddings?: Record<string, string>;
  /** Unfollowed PTT boards matching the user's learned interests. */
  discoveries?: FeedBoardDiscovery[];
  /** Configured board/source keys across open, non-encrypted, Cloud-AI-enabled Feed Spaces (even before cards sync). */
  configuredSources?: Array<{ vaultId: string; key: string }>;
}

export interface EnrichFeedDigestResponse {
  enriched: FeedCardAi[];
  /** Number of returned cards satisfied from cache (shared public URL cache or already-fresh) at 0 AI quota. */
  cacheHits?: number;
  /** Number of returned cards newly generated by the LLM in this request. */
  freshCount?: number;
  remainingUnenriched: number;
  usage: FeedAiUsage;
  embeddings?: Record<string, string>;
}

export interface FeedTasteResponse {
  profile: FeedTasteProfile;
}

export interface FeedFeedbackResponse {
  profile: FeedTasteProfile;
  vote: -1 | 0 | 1;
  saved?: boolean;
}

export interface FeedFeedbackBatchResponse {
  profile: FeedTasteProfile;
  processed: number;
}

export interface FeedBriefingResponse {
  briefing: FeedBriefing;
  usage: FeedAiUsage;
  /** Over all feeds: whether PIN or hidden spaces were in it, so it mustn't show while they're locked. */
  includesPrivate?: boolean;
}

export interface FeedAskCitation {
  cardId: string;
  note: string;
}

export interface FeedAskResponse {
  answer: string;
  citations: FeedAskCitation[];
  cardCount: number;
  usage: FeedAiUsage;
}

export interface PttCommentsResponse {
  board: string;
  articleId: string;
  url: string;
  author: string;
  authorId: string;
  title: string;
  publishedAt: number;
  pushCount: number;
  booCount: number;
  arrowCount: number;
  netScore: number;
  pushLabel: string;
  comments: PttComment[];
  fetchedAt: number;
  cached: boolean;
  /** `'bbs'` when served from a real-time PyPtt BBS bridge snapshot; `'web'` when fetched from `www.ptt.cc`. */
  source?: 'bbs' | 'web';
}

export interface PttCommentsSummaryResponse {
  summary: string;
  highlights: string[];
  contrarian: string;
  commentCount: number;
  cached?: boolean;
  usage: FeedAiUsage;
}

export type { FeedBoardDiscovery, FeedBriefing, FeedBriefingWindow, FeedCardAi, FeedFeedbackSignal, FeedTasteProfile, PttComment };

/** One GIF returned by `GET /api/gifs/trending` or `GET /api/gifs/search`. */
export interface GifItem {
  id: string;
  title: string;
  previewUrl: string;
  url: string;
  mime: string;
  width: number;
  height: number;
}

export interface GifSearchResponse {
  configured: boolean;
  provider: 'tenor' | 'giphy' | 'klipy' | null;
  next: string | null;
  items: GifItem[];
}

export interface ViewOnceRecord {
  viewedAt: number | null;
  viewedByOther: boolean;
}

export interface ViewOnceResponse {
  viewed: Record<string, ViewOnceRecord>;
}

/** Shareable bundle invite link for a folder of Spaces (`folder_invite_links`). */
export interface FolderInviteLink {
  token: string;
  name: string;
  vaultIds: string[];
  role: 'editor' | 'viewer';
  createdAt: number;
  expiresAt: number | null;
  maxUses: number | null;
  uses: number;
}

export interface FolderInvitePreview {
  name: string;
  inviterName: string;
  role: 'editor' | 'viewer';
  spaces: { id: string; name: string; membersCount: number }[];
  expiresAt: number | null;
  remainingUses: number | null;
}

export interface JoinFolderResult {
  folder: ChatFolder;
  joinedVaultIds: string[];
  alreadyMemberVaultIds: string[];
  skippedVaultIds: string[];
}

/** Response from `POST /api/feeds/resolve-short-media` for allowlisted Taiwan short-media previews across all entries. */
export interface ShortMediaResolveResponse {
  status: 'ok' | 'password_required' | 'external_only';
  url: string;
  host: ShortMediaHost;
  images?: string[];
  /** Direct playable HTTPS video URLs (`.mp4` / `.webm` / `.m3u8` / `.mov`) extracted from unlocked pages. */
  videos?: string[];
  /** Optional HTTPS poster thumbnail image URL for video previews. */
  poster?: string;
  mediaKind?: 'image' | 'video' | 'mixed';
  title?: string;
  description?: string;
  /** Visible upload date/time parsed from the page (e.g. `2026-12-21 15:30`). */
  uploadDate?: string;
  /** Visible file size string when present on the page (e.g. `4.2 MB`). */
  fileSize?: string;
  /** Visible expiration note when present on the page (e.g. `2026-12-28`). */
  expiresText?: string;
  passwordProtected?: boolean;
  unlockedWith?: string;
  triedPasswords?: string[];
  wrongPassword?: boolean;
  reason?: 'challenge' | 'expired' | 'video' | 'no_image' | 'unreachable';
  message?: string;
}
