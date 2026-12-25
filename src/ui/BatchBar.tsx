import { useState } from 'react';
import { count } from '../domain/plural';
import { canWriteIn } from '../domain/access';
import { planBatch, tagCounts, type BatchEdit } from '../domain/batch';
import { addDays } from '../domain/dates';
import type { Card } from '../domain/types';
import { useCards, useToday } from '../state/CardsContext';
import { usePermissions } from './viewOnly';
import { entries, useEntryActions } from './entryActions';
import { colorClass } from './EntryStyle';
import { Icon } from './Icon';
import type { Selection } from './selection';
import { MOD } from './Shortcuts';
import { useToast } from './Toast';
import { useUndo } from './useUndo';
import { useStacking } from './useStacking';
import { isStack } from '../domain/stacks';
import { composing } from './composing';
import { tagsForAll } from '../domain/tagScope';

/**
 * Takes the writing box's place while entries are picked: tag, finish, mark waiting, date, switch between note and todo, copy,
 * move, archive or trash them all at once.
 * Every change can be undone from its toast. Entries this account can't change are left alone and counted.
 */
export function BatchBar({ selection }: { selection: Selection }) {
  const { index, repo, vaults, locked } = useCards();
  const may = usePermissions();
  const toast = useToast();
  const today = useToday();
  const actions = useEntryActions();
  const { undoButton } = useUndo();
  const [panel, setPanel] = useState<'tags' | 'due' | null>(null);
  const cards = selection.ids.map((id) => index.byId.get(id)).filter((c): c is Card => !!c && !c.deleted);
  const isFeed = (c: Card) => c.type !== 'tag' && !!c.feed;
  const isViewOnce = (c: Card) => c.type !== 'tag' && !!c.viewOnce;
  const allUnarchivedFeed = cards.length > 0 && cards.every((c) => isFeed(c) && !c.archived);
  const editable = cards.filter((c) => !isFeed(c) && !isViewOnce(c) && may(c).edit);
  const manageable = cards.filter((c) => may(c).manage);
  const movable = manageable.filter((c) => !isFeed(c) && !isViewOnce(c));
  const pinnable = cards.filter((c) => c.type !== 'tag' && !c.archived && !c.template && !c.viewOnce && may(c).pin);
  const allPinned = pinnable.length > 0 && pinnable.every((c) => !!c.pinnedAt);
  const todos = editable.filter((c) => c.type === 'todo');
  // Waiting is for open todos: mark them while any isn't, and take it off when all are.
  const openTodos = todos.filter((c) => c.type === 'todo' && c.status === 'open');
  const waiting = openTodos.length > 0 && openTodos.every((c) => c.type === 'todo' && c.waiting);
  const stackIt = useStacking();
  // Two entries or more make a stack; with a stack among them, the rest go into it.
  const stackable = cards.filter((c) => c.type !== 'tag' && !isFeed(c) && !c.viewOnce);
  const canStack = stackable.some(isStack) ? stackable.some((c) => !isStack(c)) : stackable.length > 1;
  const stack = () => {
    const ids = selection.ids;
    selection.clear();
    void stackIt(ids);
  };
  const skipped = (n: number) => (n ? `; ${entries(n)} couldn't be changed` : '');

  const apply = async (edit: BatchEdit, done: (n: number) => string, pool: Card[] = editable) => {
    const steps = planBatch(pool, edit, index.tagGroups.groupOf, today);
    if (!steps.length) return;
    // A tag made for this (`BatchTags`) was asked for a moment ago, so it's part of the same action.
    const action = repo.action();
    await Promise.all(steps.map((s) => repo.update(s.id, s.patch)));
    toast(`${done(steps.length)}${skipped(cards.length - pool.length)}`, {
      action: undoButton(action),
    });
  };

  // Archive while any is still out in the journal; all archived already, bring them back.
  const archiving = manageable.some((c) => !c.archived);
  const archive = () => {
    const ids = selection.ids;
    selection.clear();
    void actions.archive(ids, archiving);
  };

  const trash = () => {
    const ids = selection.ids;
    selection.clear();
    void actions.trash(ids);
  };

  const targets = vaults.filter((v) => canWriteIn(v, locked));
  const move = (vaultId: string) => void actions.move(movable.map((c) => c.id), vaultId);

  const toggle = (p: 'tags' | 'due') => setPanel(panel === p ? null : p);
  const none = cards.length === 0;

  return (
    <div className="batch" role="toolbar" aria-label="Change selected entries">
      {panel === 'tags' && !none && <BatchTags cards={editable} onEdit={apply} />}
      {panel === 'due' && todos.length > 0 && <BatchDue onPick={(due) => void apply({ kind: 'due', due }, (n) => `Changed the due date of ${count(n, 'todo')}`)} />}
      <div className="batch__bar">
        <span className="batch__count">{none ? 'Pick entries' : `${cards.length} selected`}</span>
        <div className="batch__actions">
        {editable.length > 0 && (
          <button type="button" className={`icon-btn${panel === 'tags' ? ' is-active' : ''}`} disabled={none} aria-label="Tags" title="Add or remove tags" onClick={() => toggle('tags')}>
            <Icon name="tag" />
          </button>
        )}
        {todos.length > 0 && (
          <>
            <button type="button" className="btn" onClick={() => void apply({ kind: 'status', status: 'done' }, (n) => `Marked ${n} done`)}>
              Done
            </button>
            <button type="button" className="btn btn--quiet" onClick={() => void apply({ kind: 'status', status: 'open' }, (n) => `Reopened ${n}`)}>
              Not done
            </button>
            {openTodos.length > 0 && (
              <button
                type="button"
                className={`icon-btn${waiting ? ' is-active' : ''}`}
                aria-pressed={waiting}
                aria-label="Waiting"
                title={waiting ? 'No longer waiting' : 'Waiting on someone or something'}
                onClick={() => void apply({ kind: 'waiting', waiting: !waiting }, (n) => (waiting ? `${n} no longer waiting` : `Marked ${n} waiting`))}
              >
                <Icon name="hourglass" />
              </button>
            )}
            <button type="button" className={`icon-btn${panel === 'due' ? ' is-active' : ''}`} aria-label="Due date" title="Set a due date" onClick={() => toggle('due')}>
              <Icon name="calendar" />
            </button>
          </>
        )}
        {editable.some((c) => c.type === 'note') && (
          <button type="button" className="icon-btn" aria-label="Make them todos" title="Make the notes todos" onClick={() => void apply({ kind: 'type', type: 'todo' }, (n) => `Made ${n} into ${n === 1 ? 'a todo' : 'todos'}`)}>
            <Icon name="todo" />
          </button>
        )}
        {todos.length > 0 && (
          <button type="button" className="icon-btn" aria-label="Make them notes" title="Make the todos notes" onClick={() => void apply({ kind: 'type', type: 'note' }, (n) => `Made ${n} into ${n === 1 ? 'a note' : 'notes'}`)}>
            <Icon name="note" />
          </button>
        )}
        {targets.length > 1 && movable.length > 0 && (
          <select
            className="batch__vault"
            aria-label="Move to space"
            value=""
            onChange={(e) => {
              if (e.target.value) void move(e.target.value);
            }}
          >
            <option value="">Move to…</option>
            {targets.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        )}
        {canStack && (
          <button
            type="button"
            className="icon-btn"
            aria-label="Stack"
            title={stackable.some(isStack) ? 'Put them in the stack picked with them' : 'Stack them: one entry holding them, in an order of their own'}
            onClick={stack}
          >
            <Icon name="stack" />
          </button>
        )}
        {pinnable.length > 0 && (
          <button
            type="button"
            className={`icon-btn${allPinned ? ' is-active' : ''}`}
            aria-pressed={allPinned}
            aria-label={allPinned ? 'Unpin' : 'Pin'}
            title={allPinned ? 'Unpin from the top of the space' : 'Pin to the top of the space'}
            onClick={() => void actions.pin(selection.ids, !allPinned)}
          >
            <Icon name="pin" />
          </button>
        )}
        <button type="button" className="icon-btn" disabled={none} aria-label="Copy" title={`Copy (${MOD}C)`} onClick={(e) => actions.copy(selection.ids, undefined, e.currentTarget)}>
          <Icon name="copy" />
        </button>
        {!allUnarchivedFeed && (
          <button type="button" className="icon-btn" disabled={!manageable.length} aria-label={archiving ? 'Archive' : 'Unarchive'} title={archiving ? 'Archive: out of the journal, still in search' : 'Unarchive: back to the journal'} onClick={archive}>
            <Icon name="archive" />
          </button>
        )}
        <button type="button" className="icon-btn" disabled={!manageable.length} aria-label="Move to Trash" title="Move to Trash (Delete)" onClick={trash}>
          <Icon name="trash" />
        </button>
        </div>
        <button type="button" className="icon-btn batch__close" aria-label="Stop selecting" title="Stop selecting (Esc)" onClick={selection.clear}>
          ×
        </button>
      </div>
    </div>
  );
}

/** Tags on the picked entries, removable from all of them, and a box to add one to all of them. */
function BatchTags({ cards, onEdit }: { cards: Card[]; onEdit: (edit: BatchEdit, done: (n: number) => string) => Promise<void> }) {
  const { index, repo, sharedInto } = useCards();
  const [query, setQuery] = useState('');
  const counts = tagCounts(cards);
  const q = query.trim().toLowerCase();
  // Only tags every picked entry may take; a new one is kept to their vault when they share one, else for every vault.
  const vaultIds = [...new Set(cards.map((c) => c.vaultId))];
  const offered = tagsForAll(index.tags, vaultIds, sharedInto);
  const exact = offered.find((t) => t.title.toLowerCase() === q);
  const options = q ? offered.filter((t) => t.title.toLowerCase().includes(q)).slice(0, 6) : [];
  const title = (id: string) => index.tags.find((t) => t.id === id)?.title ?? 'tag';

  const add = (tagId: string, name: string) => {
    setQuery('');
    void onEdit({ kind: 'add-tag', tagId }, (n) => `Tagged ${entries(n)} #${name}`);
  };
  const create = () => {
    const name = query.trim().replace(/^#/, '');
    if (!name) return;
    if (exact) return add(exact.id, exact.title);
    const id = repo.newId();
    void repo.createTag({ id, title: name, vaultId: vaultIds.length === 1 ? vaultIds[0] : undefined });
    add(id, name);
  };

  return (
    <div className="batch__panel">
      {counts.length > 0 && (
        <div className="chips">
          {counts.map(({ tagId, count }) => (
            <span className={`chip${colorClass(index.byId.get(tagId) ?? {})}`} key={tagId}>
              #{title(tagId)}
              {count < cards.length && <span className="batch__of">{count}</span>}
              <button
                type="button"
                aria-label={`Remove #${title(tagId)} from the selected entries`}
                onClick={() => void onEdit({ kind: 'remove-tag', tagId }, (n) => `Removed #${title(tagId)} from ${entries(n)}`)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <input
        className="tag-picker__input"
        value={query}
        autoFocus
        placeholder="Add a tag to all"
        aria-label="Add a tag to all selected entries"
        enterKeyHint="done"
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !composing(e)) {
            e.preventDefault();
            create();
          }
        }}
      />
      {q && (
        <div className="tag-picker__options">
          {options.map((t) => (
            <button key={t.id} type="button" className="chip chip--option" onClick={() => add(t.id, t.title)}>
              {t.title}
            </button>
          ))}
          {!exact && (
            <button type="button" className="chip chip--option chip--new" onClick={create}>
              Create “{query.trim().replace(/^#/, '')}”
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function BatchDue({ onPick }: { onPick: (due: string | null) => void }) {
  const today = useToday();
  return (
    <div className="batch__panel batch__due">
      <button type="button" className="btn" onClick={() => onPick(today)}>
        Today
      </button>
      <button type="button" className="btn" onClick={() => onPick(addDays(today, 1))}>
        Tomorrow
      </button>
      <button type="button" className="btn" onClick={() => onPick(addDays(today, 7))}>
        In a week
      </button>
      <input type="date" aria-label="Due on" onChange={(e) => e.target.value && onPick(e.target.value)} />
      <button type="button" className="btn btn--quiet" onClick={() => onPick(null)}>
        No date
      </button>
    </div>
  );
}
