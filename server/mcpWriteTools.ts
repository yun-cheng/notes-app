import { tagsForStatus } from '../src/domain/board';
import { cardPages } from '../src/domain/content';
import { fromMarkdown } from '../src/domain/markdownIn';
import { changeType, retypePatch } from '../src/domain/retype';
import { isStack, stackPlan } from '../src/domain/stacks';
import { isTagGroup, settleTags } from '../src/domain/tagGroups';
import { tagNamedIn } from '../src/domain/tagScope';
import { fromTemplate, isTemplate } from '../src/domain/templates';
import { completeTodo } from '../src/domain/todos';
import { EMPTY_DOC, type Card, type NoteCard, type TagCard, type TodoCard } from '../src/domain/types';
import { PUSH_LIMIT } from '../src/sync/protocol';
import { inEncryptedVault } from './access';
import { notifyVaultMembers } from './live';
import { ToolError } from './mcpRpc';
import { loadScope } from './mcpScope';
import { clipWebUrl, isPublicWebUrl } from './unfurl';
import {
  appendDoc,
  bool,
  colorArg,
  colorSchema,
  date,
  dateSchema,
  dueText,
  enumArg,
  idList,
  names,
  nullableColorSchema,
  pageNumber,
  pagesArg,
  patchTags,
  preserveAttachments,
  repeat,
  repeatSchema,
  requireWrite,
  resolver,
  safeDisplayTitle,
  save,
  serverToday,
  stackableIds,
  str,
  tagIds,
  time,
  timeSchema,
  visibleCard,
  writableVault,
  type Tool,
} from './mcpHelpers';

const MAX_COMMENT_BODY = 5000;

export const WRITE_TOOLS: Tool[] = [
  {
    name: 'create_note',
    title: 'Create a note',
    description:
      'Creates a note from Markdown (or starts a new entry from a template with from_template). Title is optional when markdown or from_template is given. Tags are given by name; missing tags are created in the target space.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Optional title (journal entries can be untitled when markdown is given)' },
        markdown: { type: 'string', description: 'The body. [[Exact title]] links to an existing card.' },
        pages: { type: 'array', items: { type: 'string' }, description: 'Optional additional pages after Page 1, each as Markdown' },
        tags: { type: 'array', items: { type: 'string' } },
        vault: { type: 'string', description: 'Space name or ID (from list_vaults). Defaults to the main space.' },
        from_template: { type: 'string', description: 'ID of a template card to start from (fills {date}/{today} and unticks checklists)' },
        template: { type: 'boolean', description: 'Mark the new note as a reusable template' },
        color: colorSchema,
      },
    },
    run: async (args, w) => {
      const vault = writableVault(w.scope, str(args, 'vault', { optional: true }));
      const rawTitle = str(args, 'title', { optional: true, max: 300 });
      const rawMarkdown = str(args, 'markdown', { optional: true, max: 200_000 });
      const rawPages = pagesArg(args, 'pages');
      const templateId = str(args, 'from_template', { optional: true });
      const asTemplate = bool(args, 'template');
      const color = colorArg(args, 'color');
      const created: Card[] = [];
      const extraTagIds = tagIds(w, names(args, 'tags') ?? [], vault, created);

      if (templateId) {
        const tpl = visibleCard(w.scope, templateId);
        if (tpl.deleted) throw new ToolError(`"${safeDisplayTitle(w.scope, tpl)}" is in the Trash.`);
        if (!isTemplate(tpl)) throw new ToolError(`"${safeDisplayTitle(w.scope, tpl)}" is not a template.`);
        const copy = fromTemplate(tpl, serverToday(w));
        const mergedTags = settleTags([...copy.tags, ...extraTagIds], w.scope.index.tagGroups.groupOf);
        const tplDocs = [copy.content, ...(copy.pages ?? [])];
        const content = rawMarkdown !== undefined ? preserveAttachments(fromMarkdown(rawMarkdown, resolver(w.scope)), tplDocs) : copy.content;
        const pages = rawPages ? rawPages.map((p) => preserveAttachments(fromMarkdown(p, resolver(w.scope)), tplDocs)) : copy.pages;
        const base = {
          id: crypto.randomUUID(),
          vaultId: vault.id,
          title: rawTitle !== undefined ? rawTitle.trim() : copy.title,
          content,
          ...(pages?.length ? { pages } : {}),
          tags: mergedTags,
          ...(color ? { color } : copy.color ? { color: copy.color } : {}),
          ...(copy.preview ? { preview: copy.preview } : {}),
          ...(asTemplate ? { template: true } : {}),
          createdAt: w.now(),
          updatedAt: 0,
          deleted: false,
          seq: 0,
        };
        const entry: Card =
          copy.type === 'todo'
            ? ({ ...base, type: 'todo', status: 'open', due: null, completedAt: null } satisfies TodoCard)
            : ({ ...base, type: 'note' } satisfies NoteCard);
        await save(w, [...created, entry]);
        return `Created "${safeDisplayTitle(w.scope, entry)}" from template "${safeDisplayTitle(w.scope, tpl)}" (id: ${entry.id}) in ${vault.name}.`;
      }

      const title = rawTitle?.trim() ?? '';
      if (!title && !rawMarkdown?.trim()) throw new ToolError('Give at least "title", "markdown", or "from_template".');
      const note: NoteCard = {
        id: crypto.randomUUID(),
        vaultId: vault.id,
        type: 'note',
        title,
        content: preserveAttachments(fromMarkdown(rawMarkdown ?? '', resolver(w.scope)), []),
        ...(rawPages?.length ? { pages: rawPages.map((p) => preserveAttachments(fromMarkdown(p, resolver(w.scope)), [])) } : {}),
        tags: extraTagIds,
        ...(asTemplate ? { template: true } : {}),
        ...(color ? { color } : {}),
        createdAt: w.now(),
        updatedAt: 0,
        deleted: false,
        seq: 0,
      };
      await save(w, [...created, note]);
      return `Created "${safeDisplayTitle(w.scope, note)}" (id: ${note.id}) in ${vault.name}.`;
    },
  },
  {
    name: 'add_todo',
    title: 'Add a todo',
    description: 'Adds a todo, optionally with a due date, start date, time, repeat, waiting status, tags, color and notes. A time or repeat with no date starts today.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        due: dateSchema,
        start: { ...dateSchema, description: 'The day work on it starts, on or before its due date, like 2026-11-10' },
        time: timeSchema,
        repeat: repeatSchema,
        waiting: { type: 'boolean', description: 'Mark the todo as waiting/on hold (left out of what is due)' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tag names to apply; missing tags are created in the target space' },
        color: colorSchema,
        markdown: { type: 'string', description: 'Notes for the todo' },
        vault: { type: 'string', description: 'Space name or ID (from list_vaults). Defaults to the main space.' },
      },
      required: ['title'],
    },
    run: async (args, w) => {
      const vault = writableVault(w.scope, str(args, 'vault', { optional: true }));
      const dueTime = time(args, 'time');
      const repeats = repeat(args, 'repeat');
      const due = date(args, 'due', true) ?? (dueTime || repeats ? serverToday(w) : null);
      const start = date(args, 'start', true);
      if (start && (!due || start > due)) throw new ToolError('"start" must be on or before "due".');
      const waiting = bool(args, 'waiting');
      const color = colorArg(args, 'color');
      const title = str(args, 'title', { max: 300 })!.trim();
      if (!title) throw new ToolError('"title" cannot be empty.');
      const created: Card[] = [];
      const todo: TodoCard = {
        id: crypto.randomUUID(),
        vaultId: vault.id,
        type: 'todo',
        title,
        content: preserveAttachments(fromMarkdown(str(args, 'markdown', { optional: true, max: 200_000 }) ?? '', resolver(w.scope)), []),
        tags: tagIds(w, names(args, 'tags') ?? [], vault, created),
        status: 'open',
        due,
        ...(start ? { start } : {}),
        ...(dueTime ? { dueTime } : {}),
        ...(repeats ? { repeat: repeats } : {}),
        ...(waiting ? { waiting: true } : {}),
        ...(color ? { color } : {}),
        completedAt: null,
        createdAt: w.now(),
        updatedAt: 0,
        deleted: false,
        seq: 0,
      };
      await save(w, [...created, todo]);
      return `Added "${todo.title}"${todo.due ? ` due ${dueText(todo)}` : ''}${todo.waiting ? ' (waiting)' : ''} (id: ${todo.id}).`;
    },
  },
  {
    name: 'complete_todo',
    title: 'Complete a todo',
    description: 'Marks a todo done, or open again with done: false. A repeating todo stays open and moves to its next due date.',
    write: true,
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, done: { type: 'boolean', default: true } }, required: ['id'] },
    run: async (args, w) => {
      const card = visibleCard(w.scope, str(args, 'id', { max: 200 }));
      if (card.type !== 'todo') throw new ToolError(`"${safeDisplayTitle(w.scope, card)}" is not a todo.`);
      if (card.deleted) throw new ToolError(`"${safeDisplayTitle(w.scope, card)}" is in the Trash.`);
      requireWrite(w.scope, card);
      const done = bool(args, 'done') !== false;
      const groups = w.scope.index.tagGroups.groups;
      if (done) {
        const { patch, next } = completeTodo(card, serverToday(w));
        if (card.status === 'open' && next) {
          await save(w, [{ ...card, ...patch }]);
          return `Done for now: "${card.title}" repeats, and is next due ${next}.`;
        }
        const tags = tagsForStatus(card.tags, groups, 'done');
        await save(w, [{ ...card, ...patch, tags, completedAt: w.now() }]);
        return `Marked "${card.title}" done.`;
      }
      const tags = tagsForStatus(card.tags, groups, 'open');
      await save(w, [{ ...card, status: 'open', tags, completedAt: null }]);
      return `Marked "${card.title}" open.`;
    },
  },
  {
    name: 'edit_card',
    title: 'Edit a card',
    description:
      'Changes a note, todo or tag: rename it, replace or append to a page (or add/remove a page), replace/add/remove tags, switch note ↔ todo, archive/unarchive, move to another writable space, set color/template, or change a todo\'s due date, start date, time, repeat or waiting status. Read it with get_card first.',
    write: true,
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        markdown: { type: 'string', description: 'New body for the target page (default Page 1), replacing what was there' },
        append_markdown: { type: 'string', description: 'Added after the current body of the target page (default Page 1)' },
        page: { type: 'integer', minimum: 1, description: '1-based page number for markdown / append_markdown (default 1; pass pages+1 to create a new page)' },
        add_page: { type: 'string', description: 'Markdown for a new page appended after the card\'s existing pages' },
        remove_page: { type: 'integer', minimum: 2, description: '1-based page number (>= 2) to remove from a multi-page card' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Replaces all tags, by name (cannot combine with add_tags or remove_tags)' },
        add_tags: { type: 'array', items: { type: 'string' }, description: 'Adds tags by name (in a one-choice group like Priority, swaps to the new tag)' },
        remove_tags: { type: 'array', items: { type: 'string' }, description: 'Removes tags by name or tag ID' },
        type: { type: 'string', enum: ['note', 'todo'], description: 'Convert a note to a todo or a todo to a note' },
        vault: { type: 'string', description: 'Move the card to another writable space (by name or space ID)' },
        archived: { type: 'boolean', description: 'Archive (true) or unarchive (false) the card' },
        waiting: { type: 'boolean', description: 'Todos only: mark waiting/on hold (true) or resume (false)' },
        template: { type: 'boolean', description: 'Notes and todos only: mark or unmark as a reusable template' },
        color: nullableColorSchema,
        due: { type: ['string', 'null'], description: 'Todos only: a date like 2026-11-10, or null for none (which also clears the time and repeat)' },
        start: { type: ['string', 'null'], description: 'Todos only: the day work on it starts, like 2026-11-10, or null for none' },
        time: timeSchema,
        repeat: repeatSchema,
      },
      required: ['id'],
    },
    run: async (args, w) => {
      const card = visibleCard(w.scope, str(args, 'id', { max: 200 }));
      requireWrite(w.scope, card);
      if (card.deleted) throw new ToolError(`"${safeDisplayTitle(w.scope, card)}" is in the Trash.`);
      if (card.type === 'note' && card.service) throw new ToolError('System event entries cannot be edited.');
      const title = str(args, 'title', { optional: true, max: 300 });
      const replace = str(args, 'markdown', { optional: true, max: 200_000 });
      const append = str(args, 'append_markdown', { optional: true, max: 200_000 });
      const page = pageNumber(args, 'page') ?? 1;
      const addPage = str(args, 'add_page', { optional: true, max: 200_000 });
      const removePage = pageNumber(args, 'remove_page');
      const tags = names(args, 'tags');
      const addTags = names(args, 'add_tags');
      const removeTags = names(args, 'remove_tags');
      const newType = str(args, 'type', { optional: true });
      const moveVaultRef = str(args, 'vault', { optional: true });
      const archived = bool(args, 'archived');
      const waiting = bool(args, 'waiting');
      const template = bool(args, 'template');
      const color = colorArg(args, 'color', true);

      if (replace !== undefined && append !== undefined) throw new ToolError('Give "markdown" or "append_markdown", not both.');
      if (args.page !== undefined && replace === undefined && append === undefined) throw new ToolError('"page" requires "markdown" or "append_markdown".');
      if (removePage !== undefined && removePage < 2) throw new ToolError('"remove_page" must be 2 or higher (Page 1 cannot be removed).');
      if (tags !== undefined && (addTags !== undefined || removeTags !== undefined)) throw new ToolError('Give "tags" or "add_tags"/"remove_tags", not both.');
      if (newType !== undefined && newType !== 'note' && newType !== 'todo') throw new ToolError('"type" must be note or todo.');

      let next = { ...card } as Card;
      const changes: string[] = [];
      const created: Card[] = [];

      if (newType !== undefined && newType !== next.type) {
        if (next.type === 'tag' || isStack(next)) throw new ToolError(`"${safeDisplayTitle(w.scope, next)}" cannot be converted to a ${newType}.`);
        const patch = retypePatch(next, newType);
        next = changeType(next, newType);
        if (patch) {
          next.title = patch.patch.title;
          next.content = patch.patch.content;
        }
        changes.push('type');
      }

      if (moveVaultRef !== undefined) {
        const dest = writableVault(w.scope, moveVaultRef);
        if (dest.id !== next.vaultId) {
          next.vaultId = dest.id;
          changes.push('vault');
        }
      }

      const targetVault = w.scope.vaults.get(next.vaultId)!;
      const existingDocs = [card.content, ...cardPages(card)];

      if (title !== undefined) {
        const trimmed = title.trim();
        if (next.type === 'tag' && !trimmed) throw new ToolError('A tag needs a name.');
        next.title = trimmed;
        changes.push('title');
      }

      if (replace !== undefined || append !== undefined) {
        const parsed = preserveAttachments(fromMarkdown(replace ?? append!, resolver(w.scope)), existingDocs);
        if (page === 1) {
          next.content = replace !== undefined ? parsed : appendDoc(next.content, parsed);
          changes.push('body');
        } else {
          const pages = [...cardPages(next)];
          const idx = page - 2;
          if (idx > pages.length) throw new ToolError(`This card has ${pages.length + 1} pages; pass page ${pages.length + 2} or add_page to add one.`);
          if (idx === pages.length) {
            pages.push(parsed);
          } else {
            pages[idx] = replace !== undefined ? parsed : appendDoc(pages[idx], parsed);
          }
          next.pages = pages;
          if ('back' in next) next.back = null;
          changes.push(`page ${page}`);
        }
      }

      if (addPage !== undefined) {
        const pages = [...cardPages(next), preserveAttachments(fromMarkdown(addPage, resolver(w.scope)), existingDocs)];
        next.pages = pages;
        if ('back' in next) next.back = null;
        changes.push(`page ${pages.length + 1}`);
      }

      if (removePage !== undefined) {
        const pages = [...cardPages(next)];
        const idx = removePage - 2;
        if (idx >= pages.length) throw new ToolError(`This card only has ${pages.length + 1} pages.`);
        pages.splice(idx, 1);
        next.pages = pages.length ? pages : null;
        if ('back' in next) next.back = null;
        changes.push(`removed page ${removePage}`);
      }

      if (tags !== undefined) {
        if (next.type === 'tag') throw new ToolError('A tag card has no tags.');
        next.tags = tagIds(w, tags, targetVault, created);
        changes.push('tags');
      }
      if (addTags !== undefined || removeTags !== undefined) {
        if (next.type === 'tag') throw new ToolError('A tag card has no tags.');
        next.tags = patchTags(w, next.tags, { add: addTags, remove: removeTags }, targetVault, created);
        changes.push('tags');
      }

      if (archived !== undefined) {
        next.archived = archived;
        changes.push(archived ? 'archived' : 'unarchived');
      }
      if (template !== undefined) {
        if (next.type === 'tag') throw new ToolError('A tag card cannot be a template.');
        next.template = template;
        changes.push('template');
      }
      if (color !== undefined) {
        next.color = color;
        changes.push('color');
      }
      if (waiting !== undefined) {
        if (next.type !== 'todo') throw new ToolError('Only todos can be marked waiting.');
        next.waiting = waiting;
        changes.push('waiting');
      }
      if (args.due !== undefined) {
        if (next.type !== 'todo') throw new ToolError('Only todos have a due date.');
        next.due = args.due === null ? null : date(args, 'due')!;
        if (next.due === null) Object.assign(next, { dueTime: null, repeat: null, ...(args.start === undefined ? { start: null } : {}) });
        changes.push('due date');
      }
      if (args.start !== undefined) {
        if (next.type !== 'todo') throw new ToolError('Only todos have a start date.');
        next.start = args.start === null ? null : date(args, 'start')!;
        changes.push('start date');
      }
      const dueTime = time(args, 'time');
      const repeats = repeat(args, 'repeat');
      if (dueTime !== undefined || repeats !== undefined) {
        if (next.type !== 'todo') throw new ToolError('Only todos have a due time or repeat.');
        if (dueTime !== undefined) {
          next.dueTime = dueTime;
          changes.push('time');
        }
        if (repeats !== undefined) {
          next.repeat = repeats;
          changes.push('repeat');
        }
        if ((next.dueTime || next.repeat) && !next.due) next.due = serverToday(w);
      }
      if (next.type === 'todo' && next.start && (!next.due || next.start > next.due)) {
        throw new ToolError('"start" must be on or before "due".');
      }
      if (!changes.length) throw new ToolError('Nothing to change.');
      await save(w, [...created, next]);
      return `Updated the ${changes.join(', ')} of "${safeDisplayTitle(w.scope, next)}".`;
    },
  },
  {
    name: 'trash_card',
    title: 'Move a card to Trash or restore it',
    description: 'Moves a card in a writable space to the Trash (reversible; never permanently deletes), or restores a trashed card with restore: true.',
    write: true,
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Card ID' },
        restore: { type: 'boolean', default: false, description: 'Pass true to restore a card from the Trash' },
      },
      required: ['id'],
    },
    run: async (args, w) => {
      const card = visibleCard(w.scope, str(args, 'id', { max: 200 }));
      requireWrite(w.scope, card);
      const restore = bool(args, 'restore') === true;
      const title = safeDisplayTitle(w.scope, card);
      if (restore) {
        if (!card.deleted) return `"${title}" is not in the Trash.`;
        await save(w, [{ ...card, deleted: false }]);
        return `Restored "${title}" from the Trash.`;
      }
      if (card.deleted) return `"${title}" is already in the Trash.`;
      await save(w, [{ ...card, deleted: true }]);
      return `Moved "${title}" to the Trash. The user (or trash_card with restore: true) can restore it.`;
    },
  },
  {
    name: 'pin_card',
    title: 'Pin or unpin an entry',
    description: 'Pins an entry to the top of its writable space (or unpins it with pinned: false).',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Card ID' },
        pinned: { type: 'boolean', default: true },
      },
      required: ['id'],
    },
    run: async (args, w) => {
      const card = visibleCard(w.scope, str(args, 'id', { max: 200 }));
      requireWrite(w.scope, card);
      if (card.deleted) throw new ToolError(`"${safeDisplayTitle(w.scope, card)}" is in the Trash.`);
      if (card.type === 'note' && card.service) throw new ToolError('System event entries cannot be pinned.');
      if (card.type === 'tag') throw new ToolError('Use manage_tag with pinned: true to pin a tag to the sidebar.');
      const pinned = bool(args, 'pinned') !== false;
      await save(w, [{ ...card, pinnedAt: pinned ? w.now() : null }]);
      return pinned ? `Pinned "${safeDisplayTitle(w.scope, card)}".` : `Unpinned "${safeDisplayTitle(w.scope, card)}".`;
    },
  },
  {
    name: 'batch_edit_cards',
    title: 'Batch edit multiple cards',
    description:
      'Applies uniform metadata changes (add/remove tags, archive/unarchive, move space, bubble color, or todo waiting status) to up to 40 writable cards (including any newly created tags) in one atomic save.',
    write: true,
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Up to 40 card IDs to update' },
        add_tags: { type: 'array', items: { type: 'string' }, description: 'Tags to add by name' },
        remove_tags: { type: 'array', items: { type: 'string' }, description: 'Tags to remove by name or ID' },
        archived: { type: 'boolean' },
        vault: { type: 'string', description: 'Move all cards to this writable space (name or ID)' },
        color: nullableColorSchema,
        waiting: { type: 'boolean', description: 'Todos only: mark waiting/on hold or resume' },
      },
      required: ['ids'],
    },
    run: async (args, w) => {
      const ids = idList(args, 'ids', PUSH_LIMIT);
      if (!ids?.length) throw new ToolError('"ids" must contain at least one card ID.');
      const addTags = names(args, 'add_tags');
      const removeTags = names(args, 'remove_tags');
      const archived = bool(args, 'archived');
      const moveVaultRef = str(args, 'vault', { optional: true });
      const destVault = moveVaultRef !== undefined ? writableVault(w.scope, moveVaultRef) : undefined;
      const color = colorArg(args, 'color', true);
      const waiting = bool(args, 'waiting');

      if (!addTags?.length && !removeTags?.length && archived === undefined && !destVault && color === undefined && waiting === undefined) {
        throw new ToolError('Give at least one field to change.');
      }

      const created: Card[] = [];
      const updated: Card[] = [];

      for (const id of ids) {
        const card = visibleCard(w.scope, id);
        requireWrite(w.scope, card);
        if (card.deleted) throw new ToolError(`"${safeDisplayTitle(w.scope, card)}" is in the Trash.`);
        if (card.type === 'note' && card.service) throw new ToolError('System event entries cannot be edited.');
        if (card.type === 'tag' && (addTags?.length || removeTags?.length)) throw new ToolError(`"${safeDisplayTitle(w.scope, card)}" is a tag and cannot be tagged.`);
        if (waiting !== undefined && card.type !== 'todo') throw new ToolError(`"${safeDisplayTitle(w.scope, card)}" is not a todo, so "waiting" cannot be set on it.`);

        const next = { ...card } as Card;
        if (destVault && destVault.id !== next.vaultId) next.vaultId = destVault.id;
        const targetVault = w.scope.vaults.get(next.vaultId)!;

        if (removeTags?.length || addTags?.length) {
          next.tags = patchTags(w, next.tags, { add: addTags, remove: removeTags }, targetVault, created);
        }
        if (archived !== undefined) next.archived = archived;
        if (color !== undefined) next.color = color;
        if (waiting !== undefined && next.type === 'todo') next.waiting = waiting;
        updated.push(next);
      }

      if (created.length + updated.length > PUSH_LIMIT) {
        throw new ToolError(
          `This batch would save ${created.length + updated.length} records (${updated.length} cards plus ${created.length} new tags), exceeding the single atomic save limit of ${PUSH_LIMIT}. Split the batch or create tags first with manage_tag.`,
        );
      }

      await save(w, [...created, ...updated]);
      return `Updated ${updated.length} ${updated.length === 1 ? 'card' : 'cards'}.`;
    },
  },
  {
    name: 'add_comment',
    title: 'Comment on a card',
    description:
      'Adds a comment to a card in a writable space (owned by the user, non-encrypted). Useful for leaving review feedback or follow-up questions without altering the card’s text.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Card ID' },
        body: { type: 'string', description: 'Comment text (1 to 5000 characters)' },
      },
      required: ['id', 'body'],
    },
    run: async (args, w) => {
      const card = visibleCard(w.scope, str(args, 'id', { max: 200 }));
      requireWrite(w.scope, card);
      if (card.deleted) throw new ToolError(`"${safeDisplayTitle(w.scope, card)}" is in the Trash.`);
      if (card.type === 'note' && card.service) throw new ToolError('Cannot comment on a system event entry.');
      if (await inEncryptedVault(w.db, card.id)) throw new ToolError('Cannot comment on a card in an encrypted space.');
      const text = str(args, 'body', { max: MAX_COMMENT_BODY })!.trim();
      if (!text) throw new ToolError('"body" cannot be empty.');
      const commentId = crypto.randomUUID();
      await w.db
        .prepare(
          `INSERT INTO comments (id, card_id, vault_id, author_id, body, created_at)
           SELECT ?, c.id, c.vault_id, ?, ?, ? FROM cards c WHERE c.id = ?`,
        )
        .bind(commentId, w.caller.user.id, text, w.now(), card.id)
        .run();
      await notifyVaultMembers(w.db, [card.vaultId], [card.id]).catch(() => undefined);
      return `Added comment (id: ${commentId}) on "${safeDisplayTitle(w.scope, card)}".`;
    },
  },
  {
    name: 'resolve_comment',
    title: 'Resolve or reopen a comment',
    description: 'Marks a comment on a writable card resolved (or reopens it with resolved: false). Comment IDs are shown by get_card.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Card ID' },
        comment_id: { type: 'string', description: 'Comment ID from get_card' },
        resolved: { type: 'boolean', default: true },
      },
      required: ['id', 'comment_id'],
    },
    run: async (args, w) => {
      const card = visibleCard(w.scope, str(args, 'id', { max: 200 }));
      requireWrite(w.scope, card);
      if (card.deleted) throw new ToolError(`"${safeDisplayTitle(w.scope, card)}" is in the Trash.`);
      if (card.type === 'note' && card.service) throw new ToolError('Cannot resolve comments on a system event entry.');
      const commentId = str(args, 'comment_id')!.trim();
      const exists = await w.db.prepare(`SELECT id FROM comments WHERE id = ? AND card_id = ?`).bind(commentId, card.id).first<{ id: string }>();
      if (!exists) throw new ToolError(`No comment with ID ${commentId} exists on "${safeDisplayTitle(w.scope, card)}".`);
      const resolved = bool(args, 'resolved') !== false;
      await w.db.prepare(`UPDATE comments SET resolved_at = ? WHERE id = ? AND card_id = ?`).bind(resolved ? w.now() : null, commentId, card.id).run();
      await notifyVaultMembers(w.db, [card.vaultId], [card.id]).catch(() => undefined);
      return resolved ? `Resolved comment ${commentId} on "${safeDisplayTitle(w.scope, card)}".` : `Reopened comment ${commentId} on "${safeDisplayTitle(w.scope, card)}".`;
    },
  },
  {
    name: 'manage_tag',
    title: 'Create or edit a tag or tag group',
    description:
      'Creates or edits a tag or tag group in a writable space: set name, pinned, color, scope (vault or all), or create/update a tag group with choice ("one" or "many"), ordered, and ordered tag names/IDs.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Existing tag or tag group ID to edit; omit to create a new one' },
        name: { type: 'string', description: 'Tag or group name (required when creating)' },
        vault: { type: 'string', description: 'Space name or ID (for new tags/groups; defaults to the main writable space)' },
        pinned: { type: 'boolean', description: 'Pin or unpin a tag in the sidebar/filter menu' },
        color: nullableColorSchema,
        scope: { type: 'string', enum: ['vault', 'all'], description: 'Ungrouped tags only: keep to this space ("vault") or offer in all spaces ("all")' },
        group: { type: 'boolean', description: 'New tag only: set true to create a tag group' },
        choice: { type: 'string', enum: ['one', 'many'], description: 'Tag groups only: "one" (mutually exclusive like Priority) or "many"' },
        ordered: { type: 'boolean', description: 'Tag groups only: whether tag order is ranked/sortable' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tag groups only: ordered tag names or IDs in the group (missing tags are created in the group’s space)' },
      },
    },
    run: async (args, w) => {
      const id = str(args, 'id', { optional: true });
      const rawName = str(args, 'name', { optional: true, max: 100 });
      const pinned = bool(args, 'pinned');
      const color = colorArg(args, 'color', true);
      const scopeArg = args.scope !== undefined ? enumArg(args, 'scope', ['vault', 'all'] as const, 'vault') : undefined;
      const asGroup = bool(args, 'group');
      const choice = args.choice !== undefined ? enumArg(args, 'choice', ['one', 'many'] as const, 'many') : undefined;
      const ordered = bool(args, 'ordered');
      const groupTagRefs = names(args, 'tags');

      const allVisibleTags = [...w.scope.index.live.filter((c): c is TagCard => c.type === 'tag')];

      const resolveGroupTags = (refs: string[], vault: ReturnType<typeof writableVault>, created: Card[], selfId?: string): string[] => {
        const pool: TagCard[] = [...w.scope.index.tags, ...(created as TagCard[])];
        const out: string[] = [];
        for (const ref of refs) {
          const byId = pool.find((t) => t.id === ref && !isTagGroup(t));
          if (byId) {
            if (byId.id === selfId) throw new ToolError('A tag group cannot contain itself.');
            out.push(byId.id);
            continue;
          }
          const byName = tagNamedIn(pool, ref, vault.id, w.scope.sharedInto);
          if (byName && !isTagGroup(byName)) {
            out.push(byName.id);
            continue;
          }
          const fresh: TagCard = {
            id: crypto.randomUUID(),
            vaultId: vault.id,
            type: 'tag',
            title: ref,
            content: EMPTY_DOC,
            tags: [],
            pinned: false,
            scope: 'vault',
            createdAt: w.now(),
            updatedAt: 0,
            deleted: false,
            seq: 0,
          };
          created.push(fresh);
          pool.push(fresh);
          out.push(fresh.id);
        }
        return [...new Set(out)];
      };

      const created: Card[] = [];

      if (!id) {
        const name = rawName?.trim();
        if (!name) throw new ToolError('"name" is required to create a tag or tag group.');
        const vault = writableVault(w.scope, str(args, 'vault', { optional: true }));
        const isGrp = asGroup === true || groupTagRefs !== undefined || choice !== undefined || ordered !== undefined;
        const dup = allVisibleTags.find(
          (t) => t.title.trim().toLowerCase() === name.toLowerCase() && (isGrp || isTagGroup(t) || t.vaultId === vault.id || t.scope !== 'vault'),
        );
        if (dup) throw new ToolError(`A ${isTagGroup(dup) ? 'tag group' : 'tag'} named "${dup.title}" already exists (id: ${dup.id}). Pass its id to edit it.`);
        const memberIds = isGrp ? resolveGroupTags(groupTagRefs ?? [], vault, created) : undefined;
        const tag: TagCard = {
          id: crypto.randomUUID(),
          vaultId: vault.id,
          type: 'tag',
          title: name,
          content: EMPTY_DOC,
          tags: [],
          pinned: !isGrp && pinned === true,
          ...(color ? { color } : {}),
          ...(isGrp ? { members: memberIds, choice: choice ?? 'many', ordered: ordered ?? false } : scopeArg === 'all' ? {} : { scope: 'vault' }),
          createdAt: w.now(),
          updatedAt: 0,
          deleted: false,
          seq: 0,
        };
        await save(w, [...created, tag]);
        return isGrp
          ? `Created tag group "${tag.title}" (${tag.choice}-choice${tag.ordered ? ', ordered' : ''}, ${memberIds!.length} tags, id: ${tag.id}) in ${vault.name}.`
          : `Created tag "${tag.title}" (id: ${tag.id}) in ${vault.name}.`;
      }

      const existing = visibleCard(w.scope, id);
      if (existing.type !== 'tag') throw new ToolError(`"${safeDisplayTitle(w.scope, existing)}" is not a tag or tag group.`);
      requireWrite(w.scope, existing);
      if (existing.deleted) throw new ToolError(`"${safeDisplayTitle(w.scope, existing)}" is in the Trash.`);

      const next: TagCard = { ...existing };
      const changes: string[] = [];
      const isGrp = isTagGroup(existing);

      if (rawName !== undefined) {
        const trimmed = rawName.trim();
        if (!trimmed) throw new ToolError('A tag needs a name.');
        const clash = allVisibleTags.find(
          (t) => t.id !== existing.id && t.title.trim().toLowerCase() === trimmed.toLowerCase() && (isGrp || isTagGroup(t) || t.vaultId === existing.vaultId || t.scope !== 'vault'),
        );
        if (clash) throw new ToolError(`Another ${isTagGroup(clash) ? 'tag group' : 'tag'} is already named "${clash.title}".`);
        next.title = trimmed;
        changes.push('name');
      }
      if (color !== undefined) {
        next.color = color;
        changes.push('color');
      }
      if (pinned !== undefined) {
        if (isGrp) throw new ToolError('Tag groups cannot be pinned; pin individual tags instead.');
        next.pinned = pinned;
        changes.push(pinned ? 'pinned' : 'unpinned');
      }
      if (scopeArg !== undefined) {
        if (isGrp) throw new ToolError('Tag groups do not have a scope.');
        if (scopeArg === 'all') delete next.scope;
        else next.scope = 'vault';
        changes.push('scope');
      }
      if (choice !== undefined || ordered !== undefined || groupTagRefs !== undefined) {
        if (!isGrp) throw new ToolError(`"${existing.title}" is a tag, not a tag group.`);
        const vault = w.scope.vaults.get(existing.vaultId)!;
        if (choice !== undefined) {
          next.choice = choice;
          changes.push('choice');
        }
        if (ordered !== undefined) {
          next.ordered = ordered;
          changes.push('ordered');
        }
        if (groupTagRefs !== undefined) {
          next.members = resolveGroupTags(groupTagRefs, vault, created, existing.id);
          changes.push('tags');
        }
      }
      if (!changes.length) throw new ToolError('Nothing to change.');
      await save(w, [...created, next]);
      return `Updated ${changes.join(', ')} of ${isGrp ? 'tag group' : 'tag'} "${next.title}".`;
    },
  },
  {
    name: 'manage_stack',
    title: 'Create or edit a stack',
    description:
      'Creates a new stack grouping notes and todos in order, or adds, removes or reorders entries in an existing stack. Entries moved into a stack are taken out of any previous stack.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        stack_id: { type: 'string', description: 'ID of an existing stack to modify; omit to create a new stack' },
        title: { type: 'string', description: 'New stack only: optional title' },
        markdown: { type: 'string', description: 'New stack only: optional description body' },
        vault: { type: 'string', description: 'New stack only: space name or ID (defaults to the main space)' },
        card_ids: { type: 'array', items: { type: 'string' }, description: 'Ordered card IDs for the stack (sets the full order; cannot combine with add_card_ids or remove_card_ids)' },
        add_card_ids: { type: 'array', items: { type: 'string' }, description: 'Existing stack only: card IDs to append in order' },
        remove_card_ids: { type: 'array', items: { type: 'string' }, description: 'Existing stack only: card IDs to take out of the stack' },
      },
    },
    run: async (args, w) => {
      const stackId = str(args, 'stack_id', { optional: true });
      const cardIds = idList(args, 'card_ids');
      const addIds = idList(args, 'add_card_ids');
      const removeIds = idList(args, 'remove_card_ids');
      const allStacks = w.scope.index.live.filter((c): c is NoteCard => isStack(c));
      const applyStackPlan = (plan: Map<string, string[]>, target: NoteCard): Card[] => {
        const out: Card[] = [];
        for (const [id, list] of plan) {
          if (id === target.id) {
            out.push({ ...target, stack: list });
          } else {
            const other = allStacks.find((s) => s.id === id)!;
            requireWrite(w.scope, other);
            out.push({ ...other, stack: list });
          }
        }
        return out;
      };

      if (!stackId) {
        if (addIds !== undefined || removeIds !== undefined) throw new ToolError('Pass "card_ids" when creating a new stack.');
        if (!cardIds?.length) throw new ToolError('"card_ids" is required to create a stack.');
        const vault = writableVault(w.scope, str(args, 'vault', { optional: true }));
        const validIds = stackableIds(w.scope, cardIds);
        const stack: NoteCard = {
          id: crypto.randomUUID(),
          vaultId: vault.id,
          type: 'note',
          title: str(args, 'title', { optional: true, max: 300 })?.trim() ?? '',
          content: preserveAttachments(fromMarkdown(str(args, 'markdown', { optional: true, max: 200_000 }) ?? '', resolver(w.scope)), []),
          tags: [],
          stack: [],
          createdAt: w.now(),
          updatedAt: 0,
          deleted: false,
          seq: 0,
        };
        const toSave = applyStackPlan(stackPlan(validIds, stack, allStacks), stack);
        if (toSave.length > PUSH_LIMIT) {
          throw new ToolError(`Stack update modifies ${toSave.length} stacks, exceeding the atomic limit of ${PUSH_LIMIT} per call.`);
        }
        await save(w, toSave);
        return `Created stack "${safeDisplayTitle(w.scope, stack)}" with ${validIds.length} ${validIds.length === 1 ? 'card' : 'cards'} (id: ${stack.id}) in ${vault.name}.`;
      }

      const existing = visibleCard(w.scope, stackId);
      if (!isStack(existing)) throw new ToolError(`"${safeDisplayTitle(w.scope, existing)}" is not a stack.`);
      requireWrite(w.scope, existing);
      if (existing.deleted) throw new ToolError(`"${safeDisplayTitle(w.scope, existing)}" is in the Trash.`);
      if (cardIds !== undefined && (addIds !== undefined || removeIds !== undefined)) {
        throw new ToolError('Give "card_ids" or "add_card_ids"/"remove_card_ids", not both.');
      }
      if (cardIds === undefined && addIds === undefined && removeIds === undefined) {
        throw new ToolError('Give "card_ids", "add_card_ids" or "remove_card_ids".');
      }

      let toSave: Card[];
      if (cardIds !== undefined) {
        const validIds = stackableIds(w.scope, cardIds, existing.id);
        toSave = applyStackPlan(stackPlan(validIds, { ...existing, stack: [] }, allStacks), existing);
      } else {
        const removeSet = new Set(removeIds ?? []);
        const kept = (existing.stack ?? []).filter((id) => !removeSet.has(id));
        if (addIds?.length) {
          const validAdd = stackableIds(w.scope, addIds, existing.id);
          toSave = applyStackPlan(stackPlan(validAdd, { ...existing, stack: kept }, allStacks), existing);
        } else {
          toSave = [{ ...existing, stack: kept }];
        }
      }
      if (toSave.length > PUSH_LIMIT) {
        throw new ToolError(`Stack update modifies ${toSave.length} stacks, exceeding the atomic limit of ${PUSH_LIMIT} per call.`);
      }
      await save(w, toSave);
      const updated = toSave.find((c) => c.id === existing.id) as NoteCard;
      return `Updated stack "${safeDisplayTitle(w.scope, updated)}" (${updated.stack?.length ?? 0} ${(updated.stack?.length ?? 0) === 1 ? 'card' : 'cards'}).`;
    },
  },
  {
    name: 'clip_url',
    title: 'Clip a web page into a note',
    description:
      'Fetches a public web URL, extracts its title, preview card, and readable Markdown body, and saves it as a Note card in the chosen space. Ideal for saving articles, bookmarks, or references.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public http:// or https:// web URL to clip' },
        title: { type: 'string', description: 'Optional override title (defaults to the page title)' },
        note: { type: 'string', description: 'Optional personal note or summary placed above the clipped article' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tag names to apply; missing tags are created in the target space' },
        vault: { type: 'string', description: 'Space name or ID (from list_vaults). Defaults to the main space.' },
        full_article: { type: 'boolean', description: 'Include the readable article body (default true). Pass false to save just the link preview & note.' },
      },
      required: ['url'],
    },
    run: async (args, w) => {
      const vault = writableVault(w.scope, str(args, 'vault', { optional: true }));
      const rawUrl = (str(args, 'url', { max: 2048 }) ?? '').trim();
      if (!isPublicWebUrl(rawUrl)) throw new ToolError('Only public http:// or https:// web URLs can be clipped.');
      const customTitle = str(args, 'title', { optional: true, max: 300 })?.trim();
      const userNote = str(args, 'note', { optional: true, max: 20_000 })?.trim();
      const includeBody = bool(args, 'full_article') ?? true;

      const fetcher = w.webFetch ?? ((input: string, init: RequestInit) => fetch(input, init));
      let clipped;
      try {
        clipped = await clipWebUrl(rawUrl, fetcher);
      } catch {
        throw new ToolError('That webpage could not be reached right now.');
      }
      if (!clipped) throw new ToolError('Could not read a webpage at that URL.');

      const title = customTitle || clipped.title || new URL(clipped.url).hostname;
      const safeSite = (clipped.site || new URL(clipped.url).hostname).replace(/[\[\]]/g, '');
      const safeUrl = clipped.url.replace(/\(/g, '%28').replace(/\)/g, '%29');

      // Only the user's own note resolves [[card links]]; untrusted webpage content never auto-links private notes or forges attachments.
      const userDoc = userNote ? preserveAttachments(fromMarkdown(userNote, resolver(w.scope)), []) : null;
      const clipParts: string[] = [`[${safeSite}](${safeUrl})`];
      if (clipped.description && !includeBody) clipParts.push(`> ${clipped.description}`);
      if (includeBody && clipped.markdown) clipParts.push(clipped.markdown);
      const clipDoc = preserveAttachments(fromMarkdown(clipParts.join('\n\n')), []);
      const content = userDoc ? appendDoc(userDoc, clipDoc) : clipDoc;

      // Re-verify write permission after external network I/O so revocation or timed-session expiry mid-fetch blocks the write.
      const freshScope = await loadScope(w.db, w.caller.user.id, false, w.now);
      if (!freshScope.vaults.get(vault.id)?.write) {
        throw new ToolError(`"${vault.name}" is no longer writable by AI.`);
      }

      const created: Card[] = [];
      const extraTagIds = tagIds(w, names(args, 'tags') ?? [], vault, created);

      const note: NoteCard = {
        id: crypto.randomUUID(),
        vaultId: vault.id,
        type: 'note',
        title,
        content,
        tags: extraTagIds,
        createdAt: w.now(),
        updatedAt: 0,
        deleted: false,
        seq: 0,
      };
      await save(w, [...created, note]);
      return `Clipped "${safeDisplayTitle(w.scope, note)}" (id: ${note.id}) in ${vault.name}.`;
    },
  },
  {
    name: 'batch_create_cards',
    title: 'Create multiple notes or todos at once',
    description:
      'Creates up to 25 notes and/or todos in one atomic batch. Useful for importing bookmarks, reading lists, spreadsheets, or structured task lists.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Space name or ID (from list_vaults). Defaults to the main space.' },
        cards: {
          type: 'array',
          maxItems: 25,
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['note', 'todo'], description: 'Defaults to "note"' },
              title: { type: 'string' },
              markdown: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
              due: dateSchema,
              start: dateSchema,
              time: timeSchema,
              repeat: repeatSchema,
              waiting: { type: 'boolean' },
              color: colorSchema,
            },
          },
        },
      },
      required: ['cards'],
    },
    run: async (args, w) => {
      const vault = writableVault(w.scope, str(args, 'vault', { optional: true }));
      const rawItems = (args as Record<string, unknown>)?.cards;
      if (!Array.isArray(rawItems) || rawItems.length === 0) throw new ToolError('Give a non-empty "cards" array.');
      if (rawItems.length > 25) throw new ToolError('At most 25 cards can be created per batch.');

      const createdTags: Card[] = [];
      const toSave: Card[] = [];
      let ts = w.now();
      for (let i = 0; i < rawItems.length; i++) {
        const item = rawItems[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ToolError(`cards[${i}] must be an object.`);
        const rec = item as Record<string, unknown>;
        const kind = enumArg(rec, 'type', ['note', 'todo'] as const, 'note');
        const title = str(rec, 'title', { optional: true, max: 300 })?.trim() ?? '';
        const markdown = str(rec, 'markdown', { optional: true, max: 100_000 }) ?? '';
        if (!title && !markdown.trim()) throw new ToolError(`cards[${i}] needs at least a "title" or "markdown".`);
        const color = colorArg(rec, 'color');
        const itemTagIds = tagIds(w, names(rec, 'tags') ?? [], vault, createdTags);
        const content = preserveAttachments(fromMarkdown(markdown, resolver(w.scope)), []);
        // Increment timestamp per item so batch entries keep deterministic creation order.
        const createdAt = ts++;

        if (kind === 'todo') {
          const dueTime = time(rec, 'time');
          const repeats = repeat(rec, 'repeat');
          const due = date(rec, 'due', true) ?? (dueTime || repeats ? serverToday(w) : null);
          const start = date(rec, 'start', true);
          const waiting = bool(rec, 'waiting');
          if (start && (!due || start > due)) throw new ToolError(`cards[${i}]: start date must be on or before due date.`);
          const todo: TodoCard = {
            id: crypto.randomUUID(),
            vaultId: vault.id,
            type: 'todo',
            title: title || 'Untitled todo',
            content,
            tags: itemTagIds,
            status: 'open',
            due,
            ...(due && dueTime ? { dueTime } : {}),
            ...(start ? { start } : {}),
            ...(due && repeats ? { repeat: repeats } : {}),
            ...(waiting ? { waiting: true } : {}),
            ...(color ? { color } : {}),
            completedAt: null,
            createdAt,
            updatedAt: 0,
            deleted: false,
            seq: 0,
          };
          toSave.push(todo);
        } else {
          const note: NoteCard = {
            id: crypto.randomUUID(),
            vaultId: vault.id,
            type: 'note',
            title,
            content,
            tags: itemTagIds,
            ...(color ? { color } : {}),
            createdAt,
            updatedAt: 0,
            deleted: false,
            seq: 0,
          };
          toSave.push(note);
        }
      }

      if (createdTags.length + toSave.length > PUSH_LIMIT) {
        throw new ToolError(`Batch creates ${createdTags.length + toSave.length} records (cards + new tags), exceeding the limit of ${PUSH_LIMIT} per call.`);
      }
      await save(w, [...createdTags, ...toSave]);
      return `Created ${toSave.length} ${toSave.length === 1 ? 'card' : 'cards'} in ${vault.name}: ${toSave.map((c) => `${safeDisplayTitle(w.scope, c)} (${c.id})`).join(', ')}.`;
    },
  },
];
