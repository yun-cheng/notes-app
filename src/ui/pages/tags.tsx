import { useEffect, useRef, useState, type FormEvent } from 'react';
import { count as plural } from '../../domain/plural';
import { Link } from 'react-router';
import { displayTitle } from '../../domain/content';
import { resolveLockedDisplay } from '../../domain/lockedDisplay';
import { isGroupName, type TagGroup } from '../../domain/tagGroups';
import type { TagCard } from '../../domain/types';
import { useCards } from '../../state/CardsContext';
import { Empty, Page, Section } from '../components';
import { colorClass, ColorSwatches } from '../EntryStyle';
import { Icon } from '../Icon';
import { journalPath } from '../paths';
import { useToast } from '../Toast';
import { useUndo } from '../useUndo';
import { usePopover } from '../usePopover';
import { composing } from '../composing';
import { usePermissions, useViewOnly } from '../viewOnly';
import { canWriteIn, mainVault } from '../../domain/access';
import { tagNamedIn, tagVaults } from '../../domain/tagScope';
import { SyncOffline } from '../../sync/engine';
import { shareCard, unshareCard } from '../../sync/http';
import type { Vault } from '../../domain/types';

/** Moving tags in and out of groups, and making groups. A tag is in one group at most. */
function useGroupEdits() {
  const { index, repo, vaults, locked, accountId } = useCards();
  const can = usePermissions();
  const viewOnly = useViewOnly();
  const toast = useToast();
  const groupCardOf = (id: string) => {
    const c = index.byId.get(id);
    return c?.type === 'tag' && !c.deleted && Array.isArray(c.members) ? c : undefined;
  };
  const groupCards = () => [...index.byId.values()].filter((c): c is TagCard => c.type === 'tag' && !c.deleted && Array.isArray(c.members));
  /** Stored member IDs including any currently locked or trashed tags so edits never drop them. */
  const storedIds = (g: TagGroup) => groupCardOf(g.id)?.members ?? g.members.map((m) => m.id);
  const defaultVaultId = () => {
    const main = mainVault(vaults, accountId);
    if (main && canWriteIn(main, locked)) return main.id;
    return vaults.find((v) => canWriteIn(v, locked))?.id;
  };
  const mainWritable = () => {
    const main = mainVault(vaults, accountId);
    return !main || canWriteIn(main, locked);
  };

  /** The tag's ID, made first if no tag has that name (unscoped so group tags work across all spaces). */
  const tagNamed = (name: string): string | null => {
    const found = index.tags.find((t) => t.title.toLowerCase() === name.toLowerCase());
    if (found) return found.id;
    if (viewOnly || isGroupName(name, index.tagGroups.groups)) return null;
    if (!mainWritable()) {
      toast('Unlock your main space first to create tags for all spaces.');
      return null;
    }
    const id = repo.newId();
    void repo.createTag({ id, title: name });
    return id;
  };

  const addTo = (group: TagGroup, tagId: string) => {
    if (viewOnly) return;
    const card = groupCardOf(group.id);
    if (!card || !can(card).edit) return;
    for (const other of groupCards()) {
      if (other.id !== group.id && other.members?.includes(tagId) && can(other).edit) {
        void repo.update(other.id, { members: other.members.filter((m) => m !== tagId) });
      }
    }
    const base = storedIds(group).filter((m) => m !== tagId);
    void repo.update(group.id, { members: [...base, tagId] });
  };
  const removeFrom = (group: TagGroup, tagId: string) => {
    if (viewOnly) return;
    const card = groupCardOf(group.id);
    if (!card || !can(card).edit) return;
    void repo.update(group.id, { members: storedIds(group).filter((m) => m !== tagId) });
  };
  const move = (group: TagGroup, tagId: string, by: -1 | 1) => {
    if (viewOnly) return;
    const card = groupCardOf(group.id);
    if (!card || !can(card).edit) return;
    const visible = group.members.map((m) => m.id);
    const i = visible.indexOf(tagId);
    const j = i + by;
    if (i < 0 || j < 0 || j >= visible.length) return;
    const otherId = visible[j];
    const ids = [...storedIds(group)];
    const a = ids.indexOf(tagId);
    const b = ids.indexOf(otherId);
    if (a < 0 || b < 0) return;
    [ids[a], ids[b]] = [ids[b], ids[a]];
    void repo.update(group.id, { members: ids });
  };

  const createGroup = (title: string, init: { choice?: 'one' | 'many'; ordered?: boolean; tags?: string[] } = {}) => {
    if (viewOnly) return;
    const vaultId = defaultVaultId();
    if (!vaultId) return;
    const members = (init.tags ?? []).map(tagNamed).filter((id): id is string => !!id);
    // Tags already in another editable group move to this one.
    for (const other of groupCards()) {
      if (!can(other).edit) continue;
      const kept = other.members?.filter((m) => !members.includes(m));
      if (kept && kept.length !== other.members?.length) void repo.update(other.id, { members: kept });
    }
    void repo.createTag({ title, vaultId, members, choice: init.choice ?? 'many', ordered: init.ordered ?? false });
  };

  return { tagNamed, addTo, removeFrom, move, createGroup };
}

const tagCount = (index: ReturnType<typeof useCards>['index'], id: string) => (index.backlinks.get(id) ?? []).filter((l) => l.kind === 'tag').length;

/**
 * Every tag: groups first, like Priority (one per entry, in order) or Topics (any number), then the tags in no
 * group. Pinned tags show in the sidebar; groups always do.
 */
export function TagsPage() {
  const { index, repo, vaults, locked, sharedInto, accountId } = useCards();
  const can = usePermissions();
  const viewOnly = useViewOnly();
  const toast = useToast();
  const edits = useGroupEdits();
  const { groups, loose } = index.tagGroups;
  const homes = useTagHomes();
  const [filterQuery, setFilterQuery] = useState('');
  const [title, setTitle] = useState('');
  // A new tag is kept to a writable unlocked vault, the account's own unless another is picked; '' is every vault.
  const [scope, setScope] = useState(() => {
    const main = mainVault(vaults, accountId);
    if (main && canWriteIn(main, locked)) return main.id;
    return vaults.find((v) => canWriteIn(v, locked))?.id ?? '';
  });
  const effectiveScope = scope === '' || homes.some((v) => v.id === scope) ? scope : (homes[0]?.id ?? '');
  const [groupTitle, setGroupTitle] = useState('');
  const isGroup = (name: string) => groups.some((g) => g.title.toLowerCase() === name.toLowerCase());
  const taken = (name: string) => index.tags.some((t) => t.title.toLowerCase() === name.toLowerCase()) || isGroup(name);
  const canCreate = !viewOnly && homes.length > 0;
  const normalizedFilter = filterQuery.trim().toLowerCase();
  const visibleGroups = normalizedFilter
    ? groups.filter((g) => g.title.toLowerCase().includes(normalizedFilter) || g.members.some((m) => m.title.toLowerCase().includes(normalizedFilter)))
    : groups;
  const visibleLoose = normalizedFilter ? loose.filter((t) => t.title.toLowerCase().includes(normalizedFilter)) : loose;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!canCreate) return;
    const text = title.trim().replace(/^#/, '');
    if (!text) return;
    const targetVault = effectiveScope || undefined;
    if (!targetVault) {
      const main = mainVault(vaults, accountId);
      if (main && !canWriteIn(main, locked)) {
        toast('Unlock your main space first to create a tag for all spaces.');
        return;
      }
    }
    setTitle('');
    // Omit vaultId when "All spaces" is chosen so createTag keeps the tag unscoped (`scope` omitted).
    if (!tagNamedIn(index.tags, text, targetVault, sharedInto) && !isGroup(text)) {
      void repo.createTag({ title: text, vaultId: targetVault });
    }
  };
  const submitGroup = (e: FormEvent) => {
    e.preventDefault();
    if (!canCreate) return;
    const text = groupTitle.trim();
    if (!text || taken(text)) return;
    setGroupTitle('');
    edits.createGroup(text);
  };

  return (
    <Page title="Tags" up="/settings">
      {index.tags.length > 6 && (
        <div className="page-search tags-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            value={filterQuery}
            placeholder="Filter tags…"
            aria-label="Filter tags"
            onChange={(e) => setFilterQuery(e.target.value)}
          />
          {filterQuery && (
            <button type="button" className="page-search__close" aria-label="Clear filter" onClick={() => setFilterQuery('')}>
              <Icon name="close" size={16} />
            </button>
          )}
        </div>
      )}
      <Section title="Groups">
        <p className="prose-note">
          A group gathers tags under a name. In a group of one choice, like Priority, an entry takes one of its tags, and adding another swaps it. An ordered group can sort the journal.
        </p>
        {visibleGroups.map((g) => (
          <GroupBlock key={g.id} group={g} filterQuery={normalizedFilter} />
        ))}
        {normalizedFilter && !visibleGroups.length && <p className="prose-note">No matching tag groups.</p>}
        {canCreate && !groups.some((g) => g.title.toLowerCase() === 'priority') && (
          <button type="button" className="btn" onClick={() => edits.createGroup('Priority', { choice: 'one', ordered: true, tags: ['High', 'Medium', 'Low'] })}>
            Add Priority: High, Medium, Low
          </button>
        )}
        {canCreate && (
          <form className="quick-add" onSubmit={submitGroup}>
            <input value={groupTitle} onChange={(e) => setGroupTitle(e.target.value)} placeholder="New group, like Topics or Area" aria-label="New group" enterKeyHint="done" />
            <button type="submit" aria-label="Add group" disabled={!groupTitle.trim() || taken(groupTitle.trim())}>
              <Icon name="plus" size={18} />
            </button>
          </form>
        )}
      </Section>

      <Section title={groups.length ? 'Other tags' : 'Tags'}>
        <p className="prose-note">A tag is kept to the spaces you pick: it's offered only on entries there, and everyone in them has it. One for all spaces is offered everywhere, and only you see it.</p>
        {canCreate && (
          <form className="quick-add" onSubmit={submit}>
            <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="New tag" aria-label="New tag" enterKeyHint="done" />
            {homes.length > 0 && <ScopeSelect value={effectiveScope} vaults={homes} label="Where the new tag can go" onChange={setScope} />}
            <button type="submit" aria-label="Add tag" disabled={!title.trim()}>
              <Icon name="plus" size={18} />
            </button>
          </form>
        )}
        {visibleLoose.length ? (
          <div className="list">
            {visibleLoose.map((t) => (
              <TagRow
                key={t.id}
                tag={t}
                onTogglePin={can(t).edit ? () => void repo.update(t.id, { pinned: !t.pinned }) : undefined}
              />
            ))}
          </div>
        ) : (
          <Empty>
            {normalizedFilter
              ? 'No matching tags.'
              : index.tags.length
                ? 'Every tag is in a group.'
                : 'No tags yet. Pin a tag and it appears as a folder.'}
          </Empty>
        )}
      </Section>
    </Page>
  );
}

/** A tag's color, shown on its chips: a dot that opens the colors. */
function TagColor({ tag }: { tag: TagCard }) {
  const { repo } = useCards();
  const can = usePermissions();
  const { open, root, toggle, close } = usePopover();
  const editable = can(tag).edit;
  if (!editable) return <span className={`tag-color__dot${colorClass(tag)}`} aria-hidden="true" />;
  return (
    <div ref={root} className="tag-color">
      <button type="button" className={`tag-color__dot${colorClass(tag)}`} aria-haspopup="menu" aria-expanded={!!open} aria-label={`Color of ${tag.title}`} title="Color" onClick={toggle} />
      {open && (
        <div className={`style-menu tag-color__menu${open === 'up' ? ' style-menu--up' : ''}`} role="menu" aria-label={`Color of ${tag.title}`}>
          <ColorSwatches
            value={tag.color}
            onPick={(color) => {
              void repo.update(tag.id, { color });
              close();
            }}
          />
        </div>
      )}
    </div>
  );
}

/** The vaults a tag can be kept to: open ones this account can write in. */
function useTagHomes(): Vault[] {
  const { vaults, locked } = useCards();
  return vaults.filter((v) => canWriteIn(v, locked));
}

function ScopeSelect({ value, vaults, label, onChange }: { value: string; vaults: Vault[]; label: string; onChange: (vaultId: string) => void }) {
  return (
    <select className="vault-select tag-scope" value={value} aria-label={label} title={label} onChange={(e) => onChange(e.target.value)}>
      {vaults.map((v) => (
        <option key={v.id} value={v.id}>
          {v.name}
        </option>
      ))}
      <option value="">All spaces</option>
    </select>
  );
}

/** A vault a tag kept to it can't share with another: what's in it is sealed or behind a PIN there. */
const keptAlone = (v: Vault) => !!v.encryption || v.lock === 'pin';

/**
 * Sets the vaults a tag is offered in (null: every vault): it lives in one of them, the one it's in now if it stays,
 * and is in the others besides, as an entry can be, so their members see it. Being in another vault needs a
 * connection, and the tag synced first. Undo sets back what it was.
 */
function useSetTagVaults() {
  const { index, repo, engine, sharedInto, vaults, locked } = useCards();
  const toast = useToast();
  const latest = useRef({ index, sharedInto, vaults, locked });
  latest.current = { index, sharedInto, vaults, locked };
  const names = (ids: string[] | null) =>
    ids
      ? ids
          .map((id) => {
            const v = latest.current.vaults.find((x) => x.id === id);
            if (!v) return 'a space';
            const isLocked = latest.current.locked.has(v.id);
            if (v.hidden && isLocked) return 'a hidden space';
            return isLocked ? resolveLockedDisplay(v, true).name : v.name;
          })
          .join(', ')
      : 'all spaces';

  const change = async (id: string, next: string[] | null) => {
    const tag = latest.current.index.byId.get(id);
    if (tag?.type !== 'tag') return;
    const shared = latest.current.sharedInto.get(id) ?? [];
    const home = next ? (next.includes(tag.vaultId) ? tag.vaultId : next[0]) : null;
    const besides = next ? next.filter((v) => v !== home) : [];
    for (const v of shared) if (!besides.includes(v)) await unshareCard(id, 'vault', v);
    await repo.setTagScope(id, home);
    if (besides.some((v) => !shared.includes(v))) {
      // The server must have it where it now lives before it can be in other vaults besides.
      await engine.sync();
      for (const v of besides) if (!shared.includes(v)) await shareCard(id, { vault_id: v }, 'edit');
    }
    await engine.sync();
  };
  const failed = (err: unknown) =>
    toast(err instanceof SyncOffline ? 'Offering a tag in more than one space needs a connection.' : "That didn't work. A new tag can go in more spaces once it has synced.");

  return async (tag: TagCard, next: string[] | null) => {
    const before = tagVaults(tag, latest.current.sharedInto);
    try {
      await change(tag.id, next);
      toast(`${tag.title} is offered in ${names(next)}`, { action: { label: 'Undo', run: () => void change(tag.id, before).catch(failed) } });
    } catch (err) {
      failed(err);
    }
  };
}

/** Which vaults a tag is offered in, ticked in a menu, or all of them. */
function TagScope({ tag }: { tag: TagCard }) {
  const { vaults, sharedInto, locked } = useCards();
  const can = usePermissions();
  const homes = useTagHomes();
  const setVaults = useSetTagVaults();
  const { open, root, toggle, fixedStyle, close } = usePopover();
  const [busy, setBusy] = useState(false);
  const current = tagVaults(tag, sharedInto);
  const vaultOf = (id: string) => vaults.find((v) => v.id === id);
  const visibleNames = current
    ? current
        .flatMap((id) => {
          const v = vaultOf(id);
          if (!v) return ['a space'];
          const isLocked = locked.has(v.id);
          if (v.hidden && isLocked) return [];
          return [isLocked ? resolveLockedDisplay(v, true).name : v.name];
        })
        .join(', ') || 'a space'
    : 'All spaces';
  if (!can(tag).manage || !homes.length || current?.some((id) => !homes.some((v) => v.id === id))) return <span className="tag-scope tag-scope--fixed">{visibleNames}</span>;

  const runSet = async (next: string[] | null) => {
    if (busy) return;
    setBusy(true);
    try {
      await setVaults(tag, next);
    } finally {
      setBusy(false);
    }
  };
  const pick = (v: Vault) => {
    if (busy) return;
    const on = !!current?.includes(v.id);
    if (on && current!.length === 1) return;
    // A vault whose things are sealed or behind a PIN keeps the tag to itself.
    const alone = keptAlone(v) || !!current?.some((id) => { const c = vaultOf(id); return !!c && keptAlone(c); });
    void runSet(on ? current!.filter((id) => id !== v.id) : alone || !current ? [v.id] : [...current, v.id]);
  };
  return (
    <div ref={root} className="tag-color tag-scope-menu">
      <button type="button" className="vault-select tag-scope" disabled={busy} aria-haspopup="menu" aria-expanded={!!open} aria-label={`Where ${tag.title} is offered: ${visibleNames}`} title="Which spaces offer it" onClick={toggle}>
        {visibleNames}
      </button>
      {open && (
        <div
          className={`style-menu tag-color__menu vault-choices${open === 'up' ? ' style-menu--up' : ''}`}
          role="menu"
          aria-label={`Where ${tag.title} is offered`}
          style={fixedStyle(200, true)}
        >
          <div className="style-menu__group" role="group" aria-label="Offered in">
            <span className="style-menu__label">Offered in</span>
            {homes.map((v) => {
              const on = !!current?.includes(v.id);
              return (
                <button key={v.id} type="button" role="menuitemcheckbox" aria-checked={on} disabled={busy || (on && current!.length === 1)} onClick={() => pick(v)}>
                  {on && <Icon name="check" size={14} />}
                  {v.name}
                  {keptAlone(v) && <Icon name="lock" size={12} />}
                </button>
              );
            })}
          </div>
          <div className="style-menu__group">
            <button type="button" role="menuitemradio" aria-checked={!current} disabled={busy} onClick={() => { if (current) void runSet(null); close(); }}>
              All spaces
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * A single tag row kept compact on one line: color dot, link/inline rename, space scope pill, optional inline
 * reorder arrows (when group reorder mode is active), and a `⋯` action menu holding Rename, Pin/Unpin, Reorder,
 * Ungroup, and Move to Trash.
 */
function TagRow({
  tag,
  rank,
  reordering = false,
  canMoveUp = false,
  canMoveDown = false,
  onMoveUp,
  onMoveDown,
  onRemoveFromGroup,
  groupTitle,
  onTogglePin,
}: {
  tag: TagCard;
  rank?: number;
  reordering?: boolean;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onRemoveFromGroup?: () => void;
  groupTitle?: string;
  onTogglePin?: () => void;
}) {
  const { index, repo, sharedInto } = useCards();
  const can = usePermissions();
  const toast = useToast();
  const { said } = useUndo();
  const menu = usePopover<HTMLDivElement>();
  const [editing, setEditing] = useState<string | null>(null);
  const count = tagCount(index, tag.id);
  const editable = can(tag).edit;
  const manageable = can(tag).manage;

  const save = () => {
    if (editing === null) return;
    setEditing(null);
    const name = editing.trim().replace(/^#/, '');
    if (!name || name === tag.title) return;
    const other = (tagVaults(tag, sharedInto) ?? [undefined]).map((v) => tagNamedIn(index.tags, name, v, sharedInto)).find((t) => t && t.id !== tag.id);
    if (other) return toast(`There's a ${other.title} tag already.`);
    if (isGroupName(name, index.tagGroups.groups)) return toast(`${name} is a group's name.`);
    const action = repo.action();
    void repo.update(tag.id, { title: name });
    said(`Renamed ${tag.title} to ${name}`, action);
  };

  const trash = () => {
    menu.close();
    const action = repo.action();
    void repo.setDeleted(tag.id, true);
    said(`Moved ${tag.title} to Trash${count ? `, off ${plural(count, 'entry', 'entries')}` : ''}`, action);
  };

  const hasMenu = editable || manageable || !!onRemoveFromGroup || !!onMoveUp || !!onMoveDown || !!onTogglePin;

  return (
    <div className="row tag-row">
      {rank !== undefined && <span className="tag-group__rank">{rank}</span>}
      <TagColor tag={tag} />
      {editing !== null ? (
        <span className="row__body">
          <input
            className="tag-group__name"
            value={editing}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            aria-label={`New name for ${tag.title}`}
            enterKeyHint="done"
            onChange={(e) => setEditing(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !composing(e)) {
                e.preventDefault();
                save();
              } else if (e.key === 'Escape' && !composing(e)) {
                e.preventDefault();
                e.stopPropagation();
                setEditing(null);
              }
            }}
          />
        </span>
      ) : (
        <Link className="row__body" to={journalPath({ tagId: tag.id })}>
          <span className="row__title">
            {displayTitle(tag)}
            {tag.pinned && (
              <span className="tag-row__pin-badge" title="Pinned as a folder" aria-label="Pinned">
                <Icon name="pin" size={12} />
              </span>
            )}
          </span>
          <span className="row__preview">
            {count} {count === 1 ? 'entry' : 'entries'}
          </span>
        </Link>
      )}
      <div className="tag-row__actions">
        {reordering && (onMoveUp || onMoveDown) ? (
          <div className="tag-row__arrows">
            <button type="button" className="icon-btn" aria-label={`Move ${tag.title} up`} disabled={!canMoveUp} onClick={onMoveUp}>
              <Icon name="up" />
            </button>
            <button type="button" className="icon-btn" aria-label={`Move ${tag.title} down`} disabled={!canMoveDown} onClick={onMoveDown}>
              <Icon name="down" />
            </button>
          </div>
        ) : (
          <TagScope tag={tag} />
        )}
        {hasMenu && (
          <div ref={menu.root} className="tag-row__menu-wrap">
            <button
              type="button"
              className="icon-btn"
              aria-haspopup="menu"
              aria-expanded={!!menu.open}
              aria-label={`Actions for ${tag.title}`}
              title="More actions"
              onClick={menu.toggle}
            >
              <Icon name="more" size={18} />
            </button>
            {menu.open && (
              <div
                className={`style-menu tag-row__menu${menu.open === 'up' ? ' style-menu--up' : ''}`}
                style={menu.fixedStyle(200, true)}
                role="menu"
                aria-label={`Actions for ${tag.title}`}
              >
                <div className="style-menu__group">
                  {editable && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        menu.close();
                        setEditing(tag.title);
                      }}
                    >
                      <Icon name="edit" size={15} />
                      <span>Rename</span>
                    </button>
                  )}
                  {onTogglePin && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        menu.close();
                        onTogglePin();
                      }}
                    >
                      <Icon name="pin" size={15} />
                      <span>{tag.pinned ? 'Unpin from sidebar' : 'Pin to sidebar'}</span>
                    </button>
                  )}
                  {onMoveUp && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!canMoveUp}
                      onClick={() => {
                        menu.close();
                        onMoveUp();
                      }}
                    >
                      <Icon name="up" size={15} />
                      <span>Move up</span>
                    </button>
                  )}
                  {onMoveDown && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!canMoveDown}
                      onClick={() => {
                        menu.close();
                        onMoveDown();
                      }}
                    >
                      <Icon name="down" size={15} />
                      <span>Move down</span>
                    </button>
                  )}
                  {onRemoveFromGroup && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        menu.close();
                        onRemoveFromGroup();
                      }}
                    >
                      <Icon name="close" size={15} />
                      <span>Remove from {groupTitle ?? 'group'}</span>
                    </button>
                  )}
                  {manageable && (
                    <button type="button" role="menuitem" className="is-alert" onClick={trash}>
                      <Icon name="trash" size={15} />
                      <span>Move to Trash</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const GROUP_PREVIEW_LIMIT = 8;

/** One group: its name, its rule, and its tags in order (collapsible & preview-capped for large groups). */
function GroupBlock({ group, filterQuery }: { group: TagGroup; filterQuery: string }) {
  const { index, repo } = useCards();
  const can = usePermissions();
  const toast = useToast();
  const { said } = useUndo();
  const edits = useGroupEdits();
  const groupCard = index.byId.get(group.id);
  const editable = !!groupCard && can(groupCard).edit;
  const manageable = !!groupCard && can(groupCard).manage;
  const [name, setName] = useState(group.title);
  const nameFocused = useRef(false);
  useEffect(() => {
    if (!nameFocused.current) setName(group.title);
  }, [group.title]);
  const [collapsed, setCollapsed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [reordering, setReordering] = useState(false);
  const [adding, setAdding] = useState('');
  const rawAdding = adding.trim().replace(/^#/, '');
  const q = rawAdding.toLowerCase();
  const options = q ? index.tags.filter((t) => t.title.toLowerCase().includes(q) && !group.members.some((m) => m.id === t.id)).slice(0, 6) : [];
  const exact = index.tags.find((t) => t.title.toLowerCase() === q);
  const clashesGroup = !!rawAdding && isGroupName(rawAdding, index.tagGroups.groups);

  const rename = () => {
    nameFocused.current = false;
    if (!editable) return setName(group.title);
    const text = name.trim();
    if (!text || text === group.title) return setName(group.title);
    const lower = text.toLowerCase();
    const takenByGroup = index.tagGroups.groups.some((g) => g.id !== group.id && g.title.trim().toLowerCase() === lower);
    const takenByTag = index.tags.some((t) => t.title.trim().toLowerCase() === lower);
    if (takenByGroup || takenByTag) {
      toast(`There's already a ${takenByGroup ? 'group' : 'tag'} named “${text}”.`);
      setName(group.title);
      return;
    }
    void repo.update(group.id, { title: text });
  };
  const add = (tagId: string | null) => {
    if (!tagId || !editable) return;
    edits.addTo(group, tagId);
    setAdding('');
  };
  const remove = () => {
    if (!manageable) return;
    const action = repo.action();
    void repo.setDeleted(group.id, true);
    said(`Removed the ${group.title} group. Its tags stay on entries.`, action);
  };

  const titleMatches = !!filterQuery && group.title.toLowerCase().includes(filterQuery);
  const filteredMembers =
    filterQuery && !titleMatches
      ? group.members.filter((t) => t.title.toLowerCase().includes(filterQuery))
      : group.members;
  const isOpen = filterQuery ? true : !collapsed;
  const hiddenCount = !filterQuery && !showAll && !reordering && filteredMembers.length > GROUP_PREVIEW_LIMIT ? filteredMembers.length - GROUP_PREVIEW_LIMIT : 0;
  const shownMembers = hiddenCount > 0 ? filteredMembers.slice(0, GROUP_PREVIEW_LIMIT) : filteredMembers;

  return (
    <div className="tag-group">
      <div className="tag-group__head">
        <button
          type="button"
          className="icon-btn tag-group__toggle"
          aria-expanded={isOpen}
          aria-label={isOpen ? `Collapse ${group.title}` : `Expand ${group.title}`}
          onClick={() => setCollapsed((v) => !v)}
        >
          <Icon name={isOpen ? 'down' : 'right'} size={16} />
        </button>
        {editable ? (
          <input
            className="tag-group__name"
            value={name}
            aria-label="Group name"
            onFocus={() => {
              nameFocused.current = true;
            }}
            onChange={(e) => setName(e.target.value)}
            onBlur={rename}
            onKeyDown={(e) => e.key === 'Enter' && !composing(e) && e.currentTarget.blur()}
          />
        ) : (
          <span className="tag-group__name">{group.title}</span>
        )}
        <span className="tag-group__count">{group.members.length}</span>
        {editable && group.members.length > 1 && isOpen && (
          <button
            type="button"
            className={`btn btn--quiet tag-group__reorder${reordering ? ' is-active' : ''}`}
            aria-pressed={reordering}
            onClick={() => setReordering((v) => !v)}
          >
            {reordering ? 'Done' : 'Reorder'}
          </button>
        )}
        {manageable && (
          <button type="button" className="icon-btn" aria-label={`Remove the ${group.title} group`} title="Remove group (its tags stay)" onClick={remove}>
            <Icon name="trash" />
          </button>
        )}
      </div>
      {isOpen && (
        <>
          <div className="tag-group__rules">
            <div className="segmented" role="group" aria-label="How many per entry">
              <button type="button" disabled={!editable} aria-pressed={group.choice === 'one'} onClick={() => editable && void repo.update(group.id, { choice: 'one' })}>
                One per entry
              </button>
              <button type="button" disabled={!editable} aria-pressed={group.choice === 'many'} onClick={() => editable && void repo.update(group.id, { choice: 'many' })}>
                Any number
              </button>
            </div>
            <label className="tag-group__ordered">
              <input type="checkbox" disabled={!editable} checked={group.ordered} onChange={(e) => editable && void repo.update(group.id, { ordered: e.target.checked })} />
              Ordered, to sort the journal by it
            </label>
          </div>
          {shownMembers.length > 0 && (
            <div className="list">
              {shownMembers.map((t) => {
                const fullIdx = group.members.findIndex((m) => m.id === t.id);
                return (
                  <TagRow
                    key={t.id}
                    tag={t}
                    rank={group.ordered ? fullIdx + 1 : undefined}
                    reordering={reordering}
                    canMoveUp={editable && fullIdx > 0}
                    canMoveDown={editable && fullIdx >= 0 && fullIdx < group.members.length - 1}
                    onMoveUp={editable ? () => edits.move(group, t.id, -1) : undefined}
                    onMoveDown={editable ? () => edits.move(group, t.id, 1) : undefined}
                    onRemoveFromGroup={editable ? () => edits.removeFrom(group, t.id) : undefined}
                    groupTitle={group.title}
                  />
                );
              })}
            </div>
          )}
          {hiddenCount > 0 && (
            <button type="button" className="btn btn--quiet tag-group__more" onClick={() => setShowAll(true)}>
              Show all {filteredMembers.length} tags ({hiddenCount} more)
            </button>
          )}
          {!filterQuery && showAll && filteredMembers.length > GROUP_PREVIEW_LIMIT && !reordering && (
            <button type="button" className="btn btn--quiet tag-group__more" onClick={() => setShowAll(false)}>
              Show fewer
            </button>
          )}
          {editable && (
            <div className="tag-picker">
              <input
                className="tag-picker__input"
                value={adding}
                placeholder={`Add a tag to ${group.title}`}
                aria-label={`Add a tag to ${group.title}`}
                enterKeyHint="done"
                onChange={(e) => setAdding(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || composing(e) || !q) return;
                  e.preventDefault();
                  if (exact) return add(exact.id);
                  if (clashesGroup) return void toast(`${rawAdding} is a group's name.`);
                  add(edits.tagNamed(rawAdding));
                }}
              />
              {q && (
                <div className="tag-picker__options">
                  {options.map((t) => {
                    const from = index.tagGroups.groupOf.get(t.id);
                    return (
                      <button key={t.id} type="button" className="chip chip--option" onClick={() => add(t.id)}>
                        {t.title}
                        {from && <span className="batch__of">from {from.title}</span>}
                      </button>
                    );
                  })}
                  {!exact && !clashesGroup && (
                    <button type="button" className="chip chip--option chip--new" onClick={() => add(edits.tagNamed(rawAdding))}>
                      Create “{rawAdding}”
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
