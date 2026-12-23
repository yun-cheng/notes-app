import { buildIndex, updateIndex, type CardIndex } from '../src/domain/cardIndex';
import { isFeedSpace, parseVaultChatSettings, type VaultChatSettings } from '../src/domain/chatSettings';
import { cardPages, linkedCardIds } from '../src/domain/content';
import { isDateKey } from '../src/domain/dates';
import type { AiAccess, Card, CardRecord, Vault } from '../src/domain/types';
import { ROLE_SQL } from './access';
import { jsonColumn, type Database } from './db';
import {
  AI_READABLE_HOME,
  filterTagIds,
  lockedPlaceholder,
  parseVisibleCardRow,
  type RawCardRow,
  type Scope,
  type ScopeVault,
  type Tool,
  type VaultMeta,
} from './mcpHelpers';
import type { Json } from './mcpRpc';

const IN_JSON = '(SELECT value FROM json_each(?))';
const CARD_COLS = 'id, vault_id, updated_at, deleted, seq, payload, expires_at';
const jsonField = (path: string) => `CASE WHEN substr(payload, 1, 1) = '{' AND json_valid(payload) THEN json_extract(payload, '${path}') END`;
const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');
const MAX_SCAN_TEXT = 200_000;

const AI_RANK: Record<AiAccess, number> = { off: 0, read: 1, write: 2 };

async function loadVaultMeta(db: Database, userId: string, nowMs: number): Promise<VaultMeta> {
  const { results: rows } = await db
    .prepare(
      // End-to-end encrypted vaults are always closed to AI. Non-encrypted PIN-locked vaults default to off (never
      // inheriting the account default) and open to AI when their owner explicitly opts them in or opens a timed
      // temporary session (`ai_temp_access` + `ai_access_until > now`); a member's own PIN or withheld status keeps a
      // shared vault closed for that member.
      `SELECT v.id, v.name,
         CASE WHEN m.role = 'owner' THEN CASE WHEN v.encryption IS NOT NULL THEN 'pin' ELSE 'none' END
              WHEN (v.members_need_pin = 1 AND m.pin_hash IS NULL) OR (v.encryption IS NOT NULL AND m.key_grant IS NULL) THEN 'pin'
              WHEN m.pin_hash IS NOT NULL THEN 'pin'
              ELSE 'none' END AS lock,
         CASE WHEN v.encryption IS NOT NULL THEN 'off'
              WHEN v.lock != 'none' THEN COALESCE(v.ai_access_override, 'off')
              ELSE COALESCE(v.ai_access_override, o.ai_default_access) END AS ai_access,
         CASE WHEN m.role = 'owner' AND v.encryption IS NULL AND v.ai_access_until > ? THEN v.ai_temp_access END AS temp_access,
         CASE WHEN m.role = 'owner' AND v.encryption IS NULL AND v.ai_access_until > ? THEN v.ai_access_until END AS temp_until,
         CASE WHEN m.role = 'owner' THEN v.hidden ELSE m.hidden END AS hidden,
         v.chat_settings,
         v.owner_id, ${ROLE_SQL('m')} AS role
       FROM vaults v
       JOIN vault_members m ON m.vault_id = v.id
       JOIN users o ON o.id = v.owner_id
       WHERE m.user_id = ? ORDER BY v.created_at, v.id`,
    )
    .bind(nowMs, nowMs, userId)
    .all<
      Pick<Vault, 'id' | 'name' | 'lock' | 'ai_access' | 'owner_id'> & {
        role: string;
        temp_access: AiAccess | null;
        temp_until: number | null;
        hidden: number;
        chat_settings: string | null;
      }
    >();
  // The higher of the vault's permanent access and its owner's timed session, if one is running.
  const tempUntilById = new Map<string, number>();
  const chatByVault = new Map<string, VaultChatSettings | null | undefined>();
  const all = rows.map(({ temp_access, temp_until, hidden, chat_settings, ...v }) => {
    chatByVault.set(v.id, jsonColumn(chat_settings, parseVaultChatSettings));
    const base = { ...v, hidden: !!hidden };
    if (temp_access && temp_until && AI_RANK[temp_access] > AI_RANK[v.ai_access]) {
      tempUntilById.set(v.id, temp_until);
      return { ...base, ai_access: temp_access };
    }
    return base;
  });
  const vaults = new Map<string, ScopeVault>();
  for (const v of all) {
    if (v.lock !== 'none' || v.ai_access === 'off') continue;
    // Shared vaults stay read-only to AI: their text may be written by someone trying to steer it.
    const tempUntil = tempUntilById.get(v.id);
    const feedSpace = isFeedSpace({ chat: chatByVault.get(v.id) ?? undefined });
    vaults.set(v.id, {
      id: v.id,
      name: v.name,
      write: v.ai_access === 'write' && v.role === 'owner',
      shared: v.role !== 'owner',
      ...(feedSpace ? { feedSpace: true } : {}),
      ...(tempUntil ? { tempUntil } : {}),
    });
  }
  const open = [...vaults.keys()];
  const closed = all.map((v) => v.id).filter((id) => !vaults.has(id));
  return { vaults, all, open, closed, closedSet: new Set(closed), chatByVault };
}

async function loadOpenShares(
  db: Database,
  userId: string,
  open: string[],
  closedSet: Set<string>,
  nowMs: number,
): Promise<{ sharedInto: Map<string, string[]>; sharedCardIds: string[]; sharedHomeChats: Map<string, VaultChatSettings | null | undefined> }> {
  if (!open.length) return { sharedInto: new Map(), sharedCardIds: [], sharedHomeChats: new Map() };
  const { results } = await db
    .prepare(
      // Cards shared into an open vault: only from a home vault AI may read (`AI_READABLE_HOME`: never encrypted, and a
      // locked one only when opted in or in this account's own timed session), and never from this account's closed vaults.
      `SELECT s.card_id, s.target_id AS vault_id, c.vault_id AS home_vault_id, v.chat_settings
       FROM card_shares s
       JOIN cards c ON c.id = s.card_id
       JOIN vaults v ON v.id = c.vault_id
       JOIN users o ON o.id = v.owner_id
       WHERE s.target_type = 'vault' AND s.target_id IN ${IN_JSON}
         AND ${AI_READABLE_HOME}
       ORDER BY s.card_id, s.target_id`,
    )
    .bind(JSON.stringify(open), userId, nowMs)
    .all<{ card_id: string; vault_id: string; home_vault_id: string; chat_settings: string | null }>();
  const sharedInto = new Map<string, string[]>();
  const sharedCardIds: string[] = [];
  const sharedHomeChats = new Map<string, VaultChatSettings | null | undefined>();
  const openSet = new Set(open);
  const seenExtra = new Set<string>();
  for (const share of results) {
    if (closedSet.has(share.home_vault_id)) continue;
    const list = sharedInto.get(share.card_id);
    if (list) list.push(share.vault_id);
    else sharedInto.set(share.card_id, [share.vault_id]);
    if (!sharedHomeChats.has(share.home_vault_id)) {
      sharedHomeChats.set(share.home_vault_id, jsonColumn(share.chat_settings, parseVaultChatSettings));
    }
    if (!openSet.has(share.home_vault_id) && !seenExtra.has(share.card_id)) {
      seenExtra.add(share.card_id);
      sharedCardIds.push(share.card_id);
    }
  }
  return { sharedInto, sharedCardIds, sharedHomeChats };
}

/** The most cards the AI cache keeps across accounts: about 20,000 parsed cards is tens of MB of a Worker's 128. */
const MAX_CACHED_CARDS = 20_000;

/** How often a warm cache counts the account's cards again, even with no write marked. */
const FULL_CHECK_MS = 60_000;

interface CachedScope {
  vaultsKey: string;
  /** `users.live_mark` when the cards were last checked, and when that was. */
  liveMark: number;
  checkedAt: number;
  maxSeq: number;
  rowCount: number;
  /**
   * How many of the `rowCount` cards aren't kept (shared in, but not readable by the AI). A card that leaves the
   * account's reach, or is deleted for good, while another arrives leaves `rowCount` as it was but changes this.
   */
  uncounted: number;
  /** Earliest future expiration timestamp among cached disappearing cards; cache rebuilds once `nowMs >= earliestExpiry`. */
  earliestExpiry: number | null;
  chatByVault: Map<string, VaultChatSettings | null | undefined>;
  closedSet: Set<string>;
  cardsById: Map<string, Card>;
  /** The same cards sorted by ID, which `updateIndex` compares to work out the index from the last one. */
  sorted: Card[];
  records: Map<string, CardRecord>;
  sharedInto: Map<string, string[]>;
  index: CardIndex;
}

const byId = (a: Card, b: Card) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** `cards` (sorted by ID) with `changed` put in their places, as a new array. */
function withChanged(cards: readonly Card[], changed: readonly Card[]): Card[] {
  if (changed.length > 16) {
    const map = new Map(cards.map((c) => [c.id, c]));
    for (const card of changed) map.set(card.id, card);
    return [...map.values()].sort(byId);
  }
  const out = cards.slice();
  for (const card of changed) {
    let lo = 0;
    let hi = out.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (out[mid].id < card.id) lo = mid + 1;
      else hi = mid;
    }
    if (out[lo]?.id === card.id) out[lo] = card;
    else out.splice(lo, 0, card);
  }
  return out;
}

/** Each account's cards as last read for its AI apps, in this Worker's memory, incrementally updated by `seq`. */
const scopes = new Map<string, CachedScope>();

/** Clears the in-memory MCP scope cache (used by tests to verify cold-start behavior). */
export function clearMcpScopeCache() {
  scopes.clear();
}

/** Full scope load with incremental delta sync: after a write, only rows with `seq > maxSeq` are read and parsed. */
export async function loadScope(db: Database, userId: string, withCards = true, now: () => number = Date.now): Promise<Scope> {
  const nowMs = now();
  const meta = await loadVaultMeta(db, userId, nowMs);
  const { vaults, all, open, closed, closedSet } = meta;
  if (!withCards) return { vaults, all, index: buildIndex([], new Set()), records: new Map(), sharedInto: new Map() };

  const ids = all.map((v) => v.id);
  const [mark, sharesMeta] = await Promise.all([
    db.prepare(`SELECT live_mark FROM users WHERE id = ?`).bind(userId).first<{ live_mark: number }>(),
    open.length
      ? db
          .prepare(
            `SELECT COUNT(*) AS n, MAX(s.created_at) AS at,
               SUM(CASE WHEN ${AI_READABLE_HOME} THEN 1 ELSE 0 END) AS readable,
               GROUP_CONCAT(DISTINCT c.vault_id) AS homes,
               GROUP_CONCAT(DISTINCT v.id || ':' || COALESCE(json_extract(v.chat_settings, '$.autoDeleteSeconds'), '')) AS home_ttl
             FROM card_shares s JOIN cards c ON c.id = s.card_id JOIN vaults v ON v.id = c.vault_id JOIN users o ON o.id = v.owner_id
             WHERE s.target_type = 'vault' AND s.target_id IN ${IN_JSON}`,
          )
          .bind(userId, nowMs, JSON.stringify(open))
          .first<{ n: number; at: number | null; readable: number | null; homes: string | null; home_ttl: string | null }>()
      : Promise.resolve(null),
  ]);
  const vaultsKey = JSON.stringify([
    all,
    [...meta.chatByVault.entries()].map(([vid, ch]) => [vid, ch?.autoDeleteSeconds ?? null]),
    sharesMeta?.n ?? 0,
    sharesMeta?.at ?? 0,
    sharesMeta?.readable ?? 0,
    sharesMeta?.homes ?? '',
    sharesMeta?.home_ttl ?? '',
  ]);
  const liveMark = mark?.live_mark ?? 0;
  const kept = scopes.get(userId);
  const checkedAt = nowMs;
  const expiryPassed = !!kept && kept.earliestExpiry !== null && nowMs >= kept.earliestExpiry;
  if (kept && !expiryPassed && kept.vaultsKey === vaultsKey && kept.liveMark === liveMark && checkedAt - kept.checkedAt < FULL_CHECK_MS) {
    return { vaults, all, index: kept.index, records: kept.records, sharedInto: kept.sharedInto };
  }
  const latest = ids.length
    ? open.length
      ? await db
          .prepare(
            `SELECT MAX(seq) AS seq, COUNT(*) AS n FROM cards
             WHERE vault_id IN ${IN_JSON}
                OR id IN (SELECT card_id FROM card_shares WHERE target_type = 'vault' AND target_id IN ${IN_JSON})`,
          )
          .bind(JSON.stringify(ids), JSON.stringify(open))
          .first<{ seq: number | null; n: number }>()
      : await db.prepare(`SELECT MAX(seq) AS seq, COUNT(*) AS n FROM cards WHERE vault_id IN ${IN_JSON}`).bind(JSON.stringify(ids)).first<{ seq: number | null; n: number }>()
    : null;
  const latestSeq = latest?.seq ?? 0;
  const latestCount = latest?.n ?? 0;
  if (kept && !expiryPassed && kept.vaultsKey === vaultsKey && kept.maxSeq === latestSeq && kept.rowCount === latestCount) {
    kept.liveMark = liveMark;
    kept.checkedAt = checkedAt;
    return { vaults, all, index: kept.index, records: kept.records, sharedInto: kept.sharedInto };
  }

  // Incremental delta refresh when the vault/share layout didn't change, no disappearing cards expired, and no cards were hard-deleted.
  if (kept && !expiryPassed && kept.vaultsKey === vaultsKey && latestSeq > kept.maxSeq && latestCount >= kept.rowCount) {
    const sharedIds = [...kept.sharedInto.keys()];
    const clauses: string[] = [];
    const binds: unknown[] = [kept.maxSeq];
    if (ids.length) {
      clauses.push(`vault_id IN ${IN_JSON}`);
      binds.push(JSON.stringify(ids));
    }
    if (sharedIds.length) {
      clauses.push(`id IN ${IN_JSON}`);
      binds.push(JSON.stringify(sharedIds));
    }
    const { results: delta } = clauses.length
      ? await db
          .prepare(`SELECT ${CARD_COLS} FROM cards WHERE seq > ? AND (${clauses.join(' OR ')})`)
          .bind(...binds)
          .all<RawCardRow>()
      : { results: [] as RawCardRow[] };
    const openSet = new Set(open);
    const changed: Card[] = [];
    let needsFullRebuild = false;
    let nextEarliestExpiry = kept.earliestExpiry;
    for (const row of delta) {
      if (closedSet.has(row.vault_id)) {
        kept.records.delete(row.id);
        changed.push(lockedPlaceholder(row.id, row.vault_id));
      } else if (openSet.has(row.vault_id) || kept.sharedInto.has(row.id)) {
        const parsed = parseVisibleCardRow(row, nowMs, kept.chatByVault.get(row.vault_id) ?? meta.chatByVault.get(row.vault_id));
        if (!parsed) {
          // Any uncounted row (view-once, expired, e1:, or malformed) invalidates the `latestCount - cardsById.size === uncounted`
          // eviction invariant (a revoked card + new view-once in the same window would otherwise keep the revoked card cached).
          needsFullRebuild = true;
          break;
        }
        kept.records.set(row.id, parsed.record);
        changed.push(parsed.card);
        if (!parsed.card.deleted && parsed.expiresAt !== null) {
          nextEarliestExpiry = nextEarliestExpiry === null ? parsed.expiresAt : Math.min(nextEarliestExpiry, parsed.expiresAt);
        }
      }
    }
    if (!needsFullRebuild) {
      for (const card of changed) kept.cardsById.set(card.id, card);
      if (latestCount - kept.cardsById.size === kept.uncounted) {
        kept.maxSeq = latestSeq;
        kept.rowCount = latestCount;
        kept.liveMark = liveMark;
        kept.checkedAt = checkedAt;
        kept.earliestExpiry = nextEarliestExpiry;
        const sorted = withChanged(kept.sorted, changed);
        kept.index = updateIndex(kept.index, kept.sorted, sorted, closedSet);
        kept.sorted = sorted;
        scopes.delete(userId);
        scopes.set(userId, kept);
        return { vaults, all, index: kept.index, records: kept.records, sharedInto: kept.sharedInto };
      }
    }
  }

  const [{ results: rows }, { results: hidden }, { sharedInto, sharedCardIds, sharedHomeChats }] = await Promise.all([
    open.length
      ? db.prepare(`SELECT ${CARD_COLS} FROM cards WHERE vault_id IN ${IN_JSON} AND payload NOT LIKE 'e1:%'`).bind(JSON.stringify(open)).all<RawCardRow>()
      : Promise.resolve({ results: [] as RawCardRow[] }),
    closed.length
      ? db.prepare(`SELECT id, vault_id FROM cards WHERE vault_id IN ${IN_JSON}`).bind(JSON.stringify(closed)).all<{ id: string; vault_id: string }>()
      : Promise.resolve({ results: [] as { id: string; vault_id: string }[] }),
    loadOpenShares(db, userId, open, closedSet, nowMs),
  ]);

  const extraRows = sharedCardIds.length
    ? (
        await db
          .prepare(`SELECT ${CARD_COLS} FROM cards WHERE id IN ${IN_JSON} AND payload NOT LIKE 'e1:%'`)
          .bind(JSON.stringify(sharedCardIds))
          .all<RawCardRow>()
      ).results
    : [];

  const chatByVault = new Map(meta.chatByVault);
  for (const [vid, ch] of sharedHomeChats) if (!chatByVault.has(vid)) chatByVault.set(vid, ch);

  const records = new Map<string, CardRecord>();
  const cardsById = new Map<string, Card>();
  let earliestExpiry: number | null = null;
  for (const row of [...rows, ...extraRows]) {
    const parsed = parseVisibleCardRow(row, nowMs, chatByVault.get(row.vault_id));
    if (!parsed) continue;
    records.set(row.id, parsed.record);
    cardsById.set(row.id, parsed.card);
    if (!parsed.card.deleted && parsed.expiresAt !== null) {
      earliestExpiry = earliestExpiry === null ? parsed.expiresAt : Math.min(earliestExpiry, parsed.expiresAt);
    }
  }
  for (const { id, vault_id } of hidden) {
    if (records.has(id)) continue;
    cardsById.set(id, lockedPlaceholder(id, vault_id));
  }
  const sorted = [...cardsById.values()].sort(byId);
  const index = buildIndex(sorted, closedSet);
  scopes.delete(userId);
  scopes.set(userId, {
    vaultsKey,
    liveMark,
    checkedAt,
    maxSeq: latestSeq,
    rowCount: latestCount,
    uncounted: latestCount - cardsById.size,
    earliestExpiry,
    chatByVault,
    closedSet,
    cardsById,
    sorted,
    records,
    sharedInto,
    index,
  });
  let held = 0;
  for (const scope of scopes.values()) held += scope.cardsById.size;
  while (scopes.size > 1 && (scopes.size > 20 || held > MAX_CACHED_CARDS)) {
    const oldest = scopes.keys().next().value!;
    held -= scopes.get(oldest)!.cardsById.size;
    scopes.delete(oldest);
  }
  return { vaults, all, index, records, sharedInto };
}

/** Builds a lightweight Scope from a targeted subset of rows (for cold-start fast paths without reading every card). */
function buildTargetedScope(
  meta: VaultMeta,
  sharedInto: Map<string, string[]>,
  visibleRows: RawCardRow[],
  lockedRows: { id: string; vault_id: string }[] = [],
  nowMs = Date.now(),
  extraChats?: Map<string, VaultChatSettings | null | undefined>,
): Scope {
  const records = new Map<string, CardRecord>();
  const cardsById = new Map<string, Card>();
  for (const row of visibleRows) {
    if (records.has(row.id)) continue;
    const chat = meta.chatByVault.get(row.vault_id) ?? extraChats?.get(row.vault_id);
    const parsed = parseVisibleCardRow(row, nowMs, chat);
    if (!parsed) continue;
    records.set(row.id, parsed.record);
    cardsById.set(row.id, parsed.card);
  }
  for (const { id, vault_id } of lockedRows) {
    if (!cardsById.has(id)) cardsById.set(id, lockedPlaceholder(id, vault_id));
  }
  return { vaults: meta.vaults, all: meta.all, index: buildIndex([...cardsById.values()], meta.closedSet), records, sharedInto };
}

/** SQL condition matching cards visible in `open` vaults or explicitly shared into them (`sharedCardIds`). */
function visibleWhere(open: string[], sharedCardIds: string[]): { sql: string; binds: unknown[] } {
  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (open.length) {
    clauses.push(`vault_id IN ${IN_JSON}`);
    binds.push(JSON.stringify(open));
  }
  if (sharedCardIds.length) {
    clauses.push(`id IN ${IN_JSON}`);
    binds.push(JSON.stringify(sharedCardIds));
  }
  return clauses.length ? { sql: `(${clauses.join(' OR ')}) AND payload NOT LIKE 'e1:%'`, binds } : { sql: '0', binds: [] };
}

function extractWikiTitles(texts: (string | undefined)[]): string[] {
  const titles = new Set<string>();
  for (const text of texts) {
    if (!text || text.length > MAX_SCAN_TEXT || !text.includes('[[')) continue;
    for (const m of text.matchAll(/\[\[([^\]\n]+?)\]\]/g)) {
      const t = m[1].trim().toLowerCase();
      if (t) {
        titles.add(t);
        if (titles.size >= 100) return [...titles];
      }
    }
  }
  return [...titles];
}

function boundedIds(raw: unknown, max = 100): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.length > 0 && item.length <= 200) {
      out.push(item);
      if (out.length >= max) break;
    }
  }
  return out;
}

async function fetchVisibleByIds(db: Database, ids: string[], open: string[], sharedCardIds: string[]): Promise<RawCardRow[]> {
  const unique = [...new Set(ids.filter((id) => id.length > 0 && id.length <= 200))].slice(0, 200);
  if (!unique.length || (!open.length && !sharedCardIds.length)) return [];
  const vis = visibleWhere(open, sharedCardIds);
  const { results } = await db
    .prepare(`SELECT ${CARD_COLS} FROM cards WHERE id IN ${IN_JSON} AND ${vis.sql}`)
    .bind(JSON.stringify(unique), ...vis.binds)
    .all<RawCardRow>();
  return results;
}

async function fetchLockedByIds(db: Database, ids: string[], closed: string[]): Promise<{ id: string; vault_id: string }[]> {
  const unique = [...new Set(ids.filter((id) => id.length > 0 && id.length <= 200))].slice(0, 200);
  if (!unique.length || !closed.length) return [];
  const { results } = await db
    .prepare(`SELECT id, vault_id FROM cards WHERE id IN ${IN_JSON} AND vault_id IN ${IN_JSON}`)
    .bind(JSON.stringify(unique), JSON.stringify(closed))
    .all<{ id: string; vault_id: string }>();
  return results;
}

async function fetchVisibleTags(db: Database, open: string[], sharedCardIds: string[]): Promise<RawCardRow[]> {
  if (!open.length && !sharedCardIds.length) return [];
  const vis = visibleWhere(open, sharedCardIds);
  const { results } = await db
    .prepare(`SELECT ${CARD_COLS} FROM cards WHERE deleted = 0 AND ${jsonField('$.type')} = 'tag' AND ${vis.sql}`)
    .bind(...vis.binds)
    .all<RawCardRow>();
  return results;
}

/**
 * Whether SQL can find these [[link]] titles as the app does: its LOWER() and TRIM() know only ASCII letters and
 * spaces, where the app lowercases and trims any. Others are looked up among all the cards instead.
 */
const sqlFindsTitles = (titles: string[]) => titles.every((t) => /^[\x20-\x7e]*$/.test(t));

async function fetchWikiTargets(db: Database, titles: string[], open: string[], sharedCardIds: string[]): Promise<RawCardRow[]> {
  if (!titles.length || (!open.length && !sharedCardIds.length)) return [];
  const vis = visibleWhere(open, sharedCardIds);
  const { results } = await db
    .prepare(
      `SELECT ${CARD_COLS} FROM cards
       WHERE deleted = 0 AND LOWER(TRIM(COALESCE(${jsonField('$.title')}, ''))) IN ${IN_JSON} AND ${vis.sql}`,
    )
    .bind(JSON.stringify(titles), ...vis.binds)
    .all<RawCardRow>();
  return results;
}

/** Collects linked card IDs and reply targets referenced by a set of visible rows so locked/deleted titles resolve cleanly. */
function collectRefIds(rows: RawCardRow[], nowMs: number, meta: VaultMeta, extraChats?: Map<string, VaultChatSettings | null | undefined>): string[] {
  const refs: string[] = [];
  for (const r of rows) {
    const parsed = parseVisibleCardRow(r, nowMs, meta.chatByVault.get(r.vault_id) ?? extraChats?.get(r.vault_id));
    if (!parsed) continue;
    const { card } = parsed;
    for (const id of linkedCardIds(card.content)) refs.push(id);
    if (card.replyTo?.id) refs.push(card.replyTo.id);
  }
  return refs;
}

/**
 * Loads the smallest Scope needed for a tool call.
 * Warm accounts reuse the incremental delta cache (`loadScope`); cold calls to single-card, todo, stack, or
 * non-full-text listing tools query only the matching rows from D1 instead of parsing the whole account.
 */
export async function loadScopeForTool(db: Database, userId: string, tool: Tool, args: Json, now: () => number = Date.now): Promise<Scope> {
  if (tool.cards === false) return loadScope(db, userId, false, now);
  if (scopes.has(userId)) return loadScope(db, userId, true, now);

  if (tool.name === 'list_tags' || tool.name === 'list_links' || tool.name === 'get_daily_briefing') return loadScope(db, userId, true, now);
  if (tool.name === 'search_cards' && typeof args.query === 'string' && args.query.trim()) return loadScope(db, userId, true, now);

  const nowMs = now();
  const meta = await loadVaultMeta(db, userId, nowMs);
  const { open, closed, closedSet } = meta;
  if (!open.length) return buildTargetedScope(meta, new Map(), [], [], nowMs);
  const { sharedInto, sharedCardIds, sharedHomeChats } = await loadOpenShares(db, userId, open, closedSet, nowMs);
  const targetScope = (visibleRows: RawCardRow[], lockedRows: { id: string; vault_id: string }[] = []) =>
    buildTargetedScope(meta, sharedInto, visibleRows, lockedRows, nowMs, sharedHomeChats);

  if (tool.name === 'get_card') {
    const id = typeof args.id === 'string' && args.id.length <= 200 ? args.id : '';
    if (!id) return targetScope([]);
    const primary = await fetchVisibleByIds(db, [id], open, sharedCardIds);
    if (!primary.length) return targetScope([]);
    const parsedPrimary = parseVisibleCardRow(primary[0], nowMs, meta.chatByVault.get(primary[0].vault_id) ?? sharedHomeChats.get(primary[0].vault_id));
    if (!parsedPrimary) return targetScope([]);
    const { card } = parsedPrimary;
    const outgoing = [
      ...card.tags,
      ...linkedCardIds(card.content),
      ...cardPages(card).flatMap(linkedCardIds),
      ...(card.replyTo?.id ? [card.replyTo.id] : []),
      ...(card.type === 'note' && Array.isArray(card.stack) ? card.stack : []),
      ...(card.type === 'tag' && Array.isArray(card.members) ? card.members : []),
    ];
    const vis = visibleWhere(open, sharedCardIds);
    const refPattern = `%"${escapeLike(id)}"%`;
    const [related, lockedRefs, backlinkRows] = await Promise.all([
      fetchVisibleByIds(db, outgoing, open, sharedCardIds),
      fetchLockedByIds(db, outgoing, closed),
      db
        .prepare(`SELECT ${CARD_COLS} FROM cards WHERE deleted = 0 AND payload LIKE ? ESCAPE '\\' AND ${vis.sql} ORDER BY updated_at DESC LIMIT 100`)
        .bind(refPattern, ...vis.binds)
        .all<RawCardRow>()
        .then((r) => r.results),
    ]);
    return targetScope([...primary, ...related, ...backlinkRows], lockedRefs);
  }

  if (tool.name === 'get_card_history' || tool.name === 'trash_card' || tool.name === 'pin_card' || tool.name === 'add_comment' || tool.name === 'resolve_comment') {
    const id = typeof args.id === 'string' && args.id.length <= 200 ? args.id : '';
    const primary = await fetchVisibleByIds(db, id ? [id] : [], open, sharedCardIds);
    const refs = collectRefIds(primary, nowMs, meta, sharedHomeChats);
    const [related, lockedRefs] = refs.length
      ? await Promise.all([fetchVisibleByIds(db, refs, open, sharedCardIds), fetchLockedByIds(db, refs, closed)])
      : [[], []];
    return targetScope([...primary, ...related], lockedRefs);
  }

  if (tool.name === 'get_card_version') {
    // Load full scope so locked/visible links inside any historical version render accurately.
    return loadScope(db, userId, true, now);
  }

  if (tool.name === 'list_trash') {
    const vis = visibleWhere(open, sharedCardIds);
    const { results } = await db
      .prepare(`SELECT ${CARD_COLS} FROM cards WHERE deleted = 1 AND payload != '{}' AND ${vis.sql} ORDER BY updated_at DESC LIMIT 200`)
      .bind(...vis.binds)
      .all<RawCardRow>();
    const refs = collectRefIds(results, nowMs, meta, sharedHomeChats);
    const [linked, lockedRefs] = refs.length
      ? await Promise.all([fetchVisibleByIds(db, refs, open, sharedCardIds), fetchLockedByIds(db, refs, closed)])
      : [[], []];
    return targetScope([...results, ...linked], lockedRefs);
  }

  if (tool.name === 'complete_todo') {
    const id = typeof args.id === 'string' && args.id.length <= 200 ? args.id : '';
    const [target, tags] = await Promise.all([fetchVisibleByIds(db, id ? [id] : [], open, sharedCardIds), fetchVisibleTags(db, open, sharedCardIds)]);
    return targetScope([...target, ...tags]);
  }

  if (tool.name === 'batch_edit_cards') {
    const ids = boundedIds(args.ids, 100);
    const needTags =
      (Array.isArray(args.add_tags) && args.add_tags.length > 0) ||
      (Array.isArray(args.remove_tags) && args.remove_tags.length > 0);
    const [targets, tags] = await Promise.all([
      fetchVisibleByIds(db, ids, open, sharedCardIds),
      needTags ? fetchVisibleTags(db, open, sharedCardIds) : Promise.resolve([]),
    ]);
    return targetScope([...targets, ...tags]);
  }

  if (tool.name === 'manage_tag') {
    const tags = await fetchVisibleTags(db, open, sharedCardIds);
    return targetScope(tags);
  }

  if (tool.name === 'create_note' || tool.name === 'add_todo' || tool.name === 'schedule_card') {
    const needTags = Array.isArray(args.tags) && args.tags.length > 0;
    const tplId = typeof args.from_template === 'string' && args.from_template.length <= 200 ? args.from_template : '';
    const mdTexts = [
      typeof args.markdown === 'string' ? args.markdown : undefined,
      ...(Array.isArray(args.pages) ? args.pages.slice(0, 20).filter((p): p is string => typeof p === 'string') : []),
    ];
    const wikiTitles = extractWikiTitles(mdTexts);
    if (!sqlFindsTitles(wikiTitles)) return loadScope(db, userId, true, now);
    const [tags, tpl, links] = await Promise.all([
      needTags || tplId ? fetchVisibleTags(db, open, sharedCardIds) : Promise.resolve([]),
      tplId ? fetchVisibleByIds(db, [tplId], open, sharedCardIds) : Promise.resolve([]),
      fetchWikiTargets(db, wikiTitles, open, sharedCardIds),
    ]);
    return targetScope([...tags, ...tpl, ...links]);
  }

  if (tool.name === 'clip_url') {
    const needTags = Array.isArray(args.tags) && args.tags.length > 0;
    const wikiTitles = extractWikiTitles([typeof args.note === 'string' ? args.note : undefined]);
    if (!sqlFindsTitles(wikiTitles)) return loadScope(db, userId, true, now);
    const [tags, links] = await Promise.all([
      needTags ? fetchVisibleTags(db, open, sharedCardIds) : Promise.resolve([]),
      fetchWikiTargets(db, wikiTitles, open, sharedCardIds),
    ]);
    return targetScope([...tags, ...links]);
  }

  if (tool.name === 'batch_create_cards') {
    const items = Array.isArray(args.cards) ? args.cards.slice(0, 25) : [];
    const needTags = items.some((it) => it && typeof it === 'object' && Array.isArray((it as { tags?: unknown }).tags) && (it as { tags: unknown[] }).tags.length > 0);
    const mdTexts = items.map((it) => (it && typeof it === 'object' && typeof (it as { markdown?: unknown }).markdown === 'string' ? (it as { markdown: string }).markdown : undefined));
    const wikiTitles = extractWikiTitles(mdTexts);
    if (!sqlFindsTitles(wikiTitles)) return loadScope(db, userId, true, now);
    const [tags, links] = await Promise.all([
      needTags ? fetchVisibleTags(db, open, sharedCardIds) : Promise.resolve([]),
      fetchWikiTargets(db, wikiTitles, open, sharedCardIds),
    ]);
    return targetScope([...tags, ...links]);
  }

  if (tool.name === 'edit_card') {
    const id = typeof args.id === 'string' && args.id.length <= 200 ? args.id : '';
    const needTags =
      (Array.isArray(args.tags) && args.tags.length > 0) ||
      (Array.isArray(args.add_tags) && args.add_tags.length > 0) ||
      (Array.isArray(args.remove_tags) && args.remove_tags.length > 0);
    const wikiTitles = extractWikiTitles([
      typeof args.markdown === 'string' ? args.markdown : undefined,
      typeof args.append_markdown === 'string' ? args.append_markdown : undefined,
      typeof args.add_page === 'string' ? args.add_page : undefined,
    ]);
    if (!sqlFindsTitles(wikiTitles)) return loadScope(db, userId, true, now);
    const [target, tags, links] = await Promise.all([
      fetchVisibleByIds(db, id ? [id] : [], open, sharedCardIds),
      needTags ? fetchVisibleTags(db, open, sharedCardIds) : Promise.resolve([]),
      fetchWikiTargets(db, wikiTitles, open, sharedCardIds),
    ]);
    return targetScope([...target, ...tags, ...links]);
  }

  if (tool.name === 'manage_stack') {
    const vis = visibleWhere(open, sharedCardIds);
    const ids = [
      typeof args.stack_id === 'string' && args.stack_id.length <= 200 ? args.stack_id : '',
      ...boundedIds(args.card_ids, 100),
      ...boundedIds(args.add_card_ids, 100),
      ...boundedIds(args.remove_card_ids, 100),
    ];
    const wikiTitles = extractWikiTitles([typeof args.markdown === 'string' ? args.markdown : undefined]);
    if (!sqlFindsTitles(wikiTitles)) return loadScope(db, userId, true, now);
    const [stacks, targets, links] = await Promise.all([
      db
        .prepare(`SELECT ${CARD_COLS} FROM cards WHERE deleted = 0 AND ${jsonField('$.stack')} IS NOT NULL AND ${vis.sql}`)
        .bind(...vis.binds)
        .all<RawCardRow>()
        .then((r) => r.results),
      fetchVisibleByIds(db, ids, open, sharedCardIds),
      fetchWikiTargets(db, wikiTitles, open, sharedCardIds),
    ]);
    return targetScope([...stacks, ...targets, ...links]);
  }

  if (tool.name === 'list_todos') {
    const vis = visibleWhere(open, sharedCardIds);
    const needTags = typeof args.tag === 'string' && args.tag.trim().length > 0;
    const [todos, tags] = await Promise.all([
      db
        .prepare(
          `SELECT ${CARD_COLS} FROM cards
           WHERE deleted = 0 AND ${jsonField('$.type')} = 'todo'
             AND COALESCE(${jsonField('$.archived')}, 0) = 0
             AND COALESCE(${jsonField('$.template')}, 0) = 0
             AND ${vis.sql}`,
        )
        .bind(...vis.binds)
        .all<RawCardRow>()
        .then((r) => r.results),
      needTags ? fetchVisibleTags(db, open, sharedCardIds) : Promise.resolve([]),
    ]);
    const refs = collectRefIds(todos, nowMs, meta, sharedHomeChats);
    const [linked, lockedRefs] = refs.length
      ? await Promise.all([fetchVisibleByIds(db, refs, open, sharedCardIds), fetchLockedByIds(db, refs, closed)])
      : [[], []];
    return targetScope([...todos, ...tags, ...linked], lockedRefs);
  }

  if (tool.name === 'search_cards') {
    const vis = visibleWhere(open, sharedCardIds);
    const where: string[] = [
      'deleted = 0',
      '(expires_at IS NULL OR expires_at > ?)',
      `COALESCE(${jsonField('$.viewOnce')}, 0) = 0`,
      vis.sql,
    ];
    const binds: unknown[] = [nowMs, ...vis.binds];

    const type = typeof args.type === 'string' ? args.type : undefined;
    if (type === 'stack') where.push(`${jsonField('$.type')} = 'note' AND ${jsonField('$.stack')} IS NOT NULL`);
    else if (type === 'note') where.push(`${jsonField('$.type')} IN ('note', 'diary') AND ${jsonField('$.stack')} IS NULL`);
    else if (type === 'todo' || type === 'tag') {
      where.push(`${jsonField('$.type')} = ?`);
      binds.push(type);
    }

    const archived = typeof args.archived === 'string' ? args.archived : 'exclude';
    if (archived === 'exclude') where.push(`COALESCE(${jsonField('$.archived')}, 0) = 0`);
    else if (archived === 'only') where.push(`COALESCE(${jsonField('$.archived')}, 0) = 1`);

    const templates = typeof args.templates === 'string' ? args.templates : 'exclude';
    if (templates === 'exclude') where.push(`COALESCE(${jsonField('$.template')}, 0) = 0`);
    else if (templates === 'only') where.push(`COALESCE(${jsonField('$.template')}, 0) = 1`);

    const createdAfter = typeof args.created_after === 'string' && isDateKey(args.created_after) ? Date.parse(`${args.created_after}T00:00:00.000Z`) : null;
    if (createdAfter !== null) {
      where.push(`COALESCE(${jsonField('$.createdAt')}, 0) >= ?`);
      binds.push(createdAfter);
    }
    const createdBefore = typeof args.created_before === 'string' && isDateKey(args.created_before) ? Date.parse(`${args.created_before}T23:59:59.999Z`) : null;
    if (createdBefore !== null) {
      where.push(`COALESCE(${jsonField('$.createdAt')}, 0) <= ?`);
      binds.push(createdBefore);
    }

    const vaultRef = typeof args.vault === 'string' && args.vault.trim() ? args.vault.trim() : '';
    let matchedVault: ScopeVault | undefined;
    if (vaultRef) {
      const byId = meta.vaults.get(vaultRef);
      const byName = !byId ? [...meta.vaults.values()].filter((v) => v.name.toLowerCase() === vaultRef.toLowerCase()) : [];
      matchedVault = byId ?? (byName.length === 1 ? byName[0] : undefined);
      if (matchedVault) {
        const sharedHere = [...sharedInto.entries()].filter(([, vs]) => vs.includes(matchedVault!.id)).map(([cid]) => cid);
        if (sharedHere.length) {
          where.push(`(vault_id = ? OR id IN ${IN_JSON})`);
          binds.push(matchedVault.id, JSON.stringify(sharedHere));
        } else {
          where.push(`vault_id = ?`);
          binds.push(matchedVault.id);
        }
      }
    }

    const tagRef = typeof args.tag === 'string' && args.tag.trim() ? args.tag.trim() : '';
    const tagRows = tagRef ? await fetchVisibleTags(db, open, sharedCardIds) : [];
    if (tagRef) {
      const tempScope = targetScope(tagRows);
      if (!tagRows.length) return tempScope;
      try {
        const wanted = [...filterTagIds(tempScope, tagRef, matchedVault)];
        where.push(`substr(payload, 1, 1) = '{' AND json_valid(payload) AND EXISTS (SELECT 1 FROM json_each(payload, '$.tags') WHERE value IN ${IN_JSON})`);
        binds.push(JSON.stringify(wanted));
      } catch {
        return tempScope;
      }
    }

    const sort = args.sort === 'created' ? `COALESCE(${jsonField('$.createdAt')}, 0) DESC` : 'updated_at DESC';
    const max = typeof args.limit === 'number' && Number.isInteger(args.limit) && args.limit >= 1 ? Math.min(args.limit, 50) : 20;
    const { results: listed } = await db
      .prepare(`SELECT ${CARD_COLS} FROM cards WHERE ${where.join(' AND ')} ORDER BY ${sort} LIMIT ?`)
      .bind(...binds, max * 2 + 10)
      .all<RawCardRow>();
    const linkIds = collectRefIds(listed, nowMs, meta, sharedHomeChats);
    const [linked, lockedRefs] = linkIds.length
      ? await Promise.all([fetchVisibleByIds(db, linkIds, open, sharedCardIds), fetchLockedByIds(db, linkIds, closed)])
      : [[], []];
    return targetScope([...listed, ...tagRows, ...linked], lockedRefs);
  }

  return loadScope(db, userId, true, now);
}
