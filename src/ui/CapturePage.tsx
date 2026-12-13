import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { canPostWithRole, slowSecondsFor } from '../domain/chatSettings';
import { isDateKey } from '../domain/dates';
import { fromMarkdown } from '../domain/markdownIn';
import { isGroupName, settleTags } from '../domain/tagGroups';
import { tagNamedIn } from '../domain/tagScope';
import { useCards } from '../state/CardsContext';
import { clipWebUrl } from '../sync/http';
import { Page } from './components';
import { journalPath } from './paths';
import { authorForVault } from './spaceMembers';
import { useToast } from './Toast';
import { useAuthor } from './useSaveEntry';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';

const BARE_URL_RE = /^https?:\/\/\S+$/i;
const INLINE_URL_RE = /https?:\/\/[^\s<>]+/i;

function trimTrailingUrlPunct(raw: string): string {
  return raw.replace(/[.,;:!?'"\]]+$/, '');
}

/**
 * Universal Quick Capture & PWA Share Target (`/capture`).
 * Accepts `?url=`, `?title=`, `?text=`, `?vault=`, `?todo=1`, `?due=YYYY-MM-DD`, `?tags=a,b` from:
 * - Installed PWA OS Share sheets (`share_target`)
 * - The 1-click Web Clipper bookmarklet
 * - Raycast / Alfred / Apple Shortcuts / custom links
 */
export function CapturePage() {
  const { index, repo, engine, vaults, locked, sharedInto } = useCards();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const author = useAuthor();
  const viewOnly = useViewOnly();

  const writableVaults = useMemo(
    () =>
      vaults.filter(
        (v) => !v.withheld && !locked.has(v.id) && canPostWithRole(v.role, v.chat) && !slowSecondsFor(v.role, v.chat),
      ),
    [vaults, locked],
  );

  const initial = useMemo(() => {
    const rawTitle = (params.get('title') ?? '').trim();
    const rawText = (params.get('text') ?? '').trim();
    let url = (params.get('url') ?? '').trim();
    let text = rawText;
    // Android Chrome & iOS Safari share sheets frequently place a shared URL inside `text`.
    if (!url && BARE_URL_RE.test(rawText)) {
      url = rawText;
      text = '';
    } else if (!url) {
      const m = INLINE_URL_RE.exec(rawText);
      if (m) url = trimTrailingUrlPunct(m[0]);
    }
    const rawVault = (params.get('vault') ?? '').trim();
    const matchedVault =
      writableVaults.find((v) => v.id === rawVault || v.name.toLowerCase() === rawVault.toLowerCase())?.id ??
      writableVaults[0]?.id ??
      '';
    const isTodo = params.get('todo') === '1' || params.get('todo') === 'true' || params.get('type') === 'todo';
    const rawDue = (params.get('due') ?? '').trim();
    const due = isDateKey(rawDue) ? rawDue : '';
    const tags = (params.get('tags') ?? '').trim();
    return { title: rawTitle, text, url, vaultId: matchedVault, rawVault, isTodo, due, tags };
  }, [params, writableVaults]);

  const [kind, setKind] = useState<'note' | 'todo'>(initial.isTodo ? 'todo' : 'note');
  const [vaultId, setVaultId] = useState<string>(initial.vaultId);
  const [userPickedVault, setUserPickedVault] = useState(false);
  const [title, setTitle] = useState(initial.title);
  const [url, setUrl] = useState(initial.url);
  const [body, setBody] = useState(initial.text);
  const [due, setDue] = useState(initial.due);
  const [tagText, setTagText] = useState(initial.tags);
  const [clipping, setClipping] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Sync query params when re-navigating to /capture?... while already mounted.
  const searchKey = params.toString();
  useEffect(() => {
    setKind(initial.isTodo ? 'todo' : 'note');
    setTitle(initial.title);
    setUrl(initial.url);
    setBody(initial.text);
    setDue(initial.due);
    setTagText(initial.tags);
    setUserPickedVault(false);
    if (initial.vaultId) setVaultId(initial.vaultId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchKey]);

  // Honor ?vault=... once writableVaults finishes loading on cold boot.
  useEffect(() => {
    if (userPickedVault) return;
    if (initial.vaultId && vaultId !== initial.vaultId) {
      setVaultId(initial.vaultId);
    }
  }, [initial.vaultId, userPickedVault, vaultId]);

  const handleClipArticle = async () => {
    const cleanUrl = url.trim();
    if (!cleanUrl) return;
    setClipping(true);
    setError(null);
    try {
      const clipped = await clipWebUrl(cleanUrl);
      if (!title.trim() && clipped.title) setTitle(clipped.title);
      const parts: string[] = [];
      if (body.trim()) parts.push(body.trim());
      if (clipped.markdown) parts.push(clipped.markdown);
      setBody(parts.join('\n\n'));
      toast('Clipped webpage');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not clip that webpage.');
    } finally {
      setClipping(false);
    }
  };

  const handleSave = async () => {
    if (viewOnly) {
      setError(VIEW_ONLY_NOTE);
      return;
    }
    const vault = writableVaults.find((v) => v.id === vaultId);
    if (!vault) {
      setError('Choose or unlock a space first.');
      return;
    }
    const cleanTitle = title.trim();
    const cleanUrl = url.trim();
    const cleanBody = body.trim();
    if (!cleanTitle && !cleanUrl && !cleanBody) {
      setError('Add a title, link, or note before saving.');
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const rawTagIds: string[] = [];
      const seenNames = new Set<string>();
      const tagNames = tagText
        .split(',')
        .map((t) => t.trim().replace(/^#+/, ''))
        .filter((t) => {
          if (!t) return false;
          const key = t.toLowerCase();
          if (seenNames.has(key)) return false;
          seenNames.add(key);
          return true;
        });
      for (const name of tagNames) {
        const existing = tagNamedIn(index.tags, name, vault.id, sharedInto);
        if (existing) {
          if (!rawTagIds.includes(existing.id)) rawTagIds.push(existing.id);
        } else if (!isGroupName(name, index.tagGroups.groups)) {
          const created = await repo.createTag({ title: name, vaultId: vault.id });
          rawTagIds.push(created.id);
        }
      }
      const tagIds = settleTags(rawTagIds, index.tagGroups.groupOf);

      const mdParts: string[] = [];
      if (cleanUrl && !cleanBody.includes(cleanUrl)) mdParts.push(cleanUrl);
      if (cleanBody) mdParts.push(cleanBody);
      const doc = fromMarkdown(mdParts.join('\n\n'));
      const vaultAuthor = authorForVault(author, vault);

      if (kind === 'todo') {
        await repo.createTodo({
          title: cleanTitle || cleanUrl || 'Quick todo',
          due: due || null,
          content: doc,
          tags: tagIds,
          vaultId: vault.id,
          done: false,
          ...(vaultAuthor ? { author: vaultAuthor } : {}),
        });
      } else {
        await repo.createNote({
          title: cleanTitle,
          content: doc,
          tags: tagIds,
          vaultId: vault.id,
          ...(vaultAuthor ? { author: vaultAuthor } : {}),
        });
      }
      void engine.sync();
      toast(`Saved to ${vault.name}`);
      void navigate(journalPath({ vaultId: vault.id }), { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save entry.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Page title="Quick Capture" viewOnly={false}>
      <div
        className="vault-gap"
        style={{ maxWidth: 620 }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !saving) {
            e.preventDefault();
            void handleSave();
          }
        }}
      >
        <p className="prose-note">
          Save a note, link, or clipped article straight into any space — including unlocked private spaces.
        </p>

        {error && <p className="form-error">{error}</p>}

        <div className="button-row">
          <button type="button" className={kind === 'note' ? 'btn btn--primary' : 'btn'} onClick={() => setKind('note')}>
            Note
          </button>
          <button type="button" className={kind === 'todo' ? 'btn btn--primary' : 'btn'} onClick={() => setKind('todo')}>
            Todo
          </button>
        </div>

        <label className="field">
          <span className="field__label">Save into space</span>
          <select
            value={vaultId}
            onChange={(e) => {
              setUserPickedVault(true);
              setVaultId(e.target.value);
            }}
            disabled={!writableVaults.length}
          >
            {writableVaults.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span className="field__label">Title</span>
          <input type="text" placeholder="Optional title" value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>

        <label className="field">
          <span className="field__label">Link URL (optional)</span>
          <div className="button-row" style={{ width: '100%' }}>
            <input
              type="url"
              placeholder="https://…"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              style={{ flex: 1 }}
            />
            {/^https?:\/\//i.test(url.trim()) && (
              <button type="button" className="btn" disabled={clipping || saving} onClick={() => void handleClipArticle()}>
                {clipping ? 'Clipping…' : 'Clip article'}
              </button>
            )}
          </div>
        </label>

        {kind === 'todo' && (
          <label className="field">
            <span className="field__label">Due date (optional)</span>
            <input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
          </label>
        )}

        <label className="field">
          <span className="field__label">Notes (Markdown)</span>
          <textarea
            rows={8}
            placeholder="Write a note, paste a quote, or click Clip article above…"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            style={{ width: '100%', fontFamily: 'inherit', resize: 'vertical' }}
          />
        </label>

        <label className="field">
          <span className="field__label">Tags (comma-separated, optional)</span>
          <input type="text" placeholder="reading, ideas" value={tagText} onChange={(e) => setTagText(e.target.value)} />
        </label>

        <div className="button-row">
          <button type="button" className="btn btn--primary" disabled={saving || clipping} onClick={() => void handleSave()}>
            {saving ? 'Saving…' : 'Save to Notes'}
          </button>
          <button type="button" className="btn" disabled={saving} onClick={() => void navigate('/journal')}>
            Cancel
          </button>
        </div>
      </div>
    </Page>
  );
}
