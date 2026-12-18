import { useMemo, type ReactNode } from 'react';
import { estimateReadingMinutes, formatReadingTime } from '../domain/feedDigest';
import { fromMarkdown } from '../domain/markdownIn';
import type { JSONNode } from '../domain/types';
import type { ClippedArticleResponse } from '../sync/http';

const SAFE_HTTP_URL = /^https?:\/\//i;

function renderInline(nodes: readonly JSONNode[] | undefined, keyPrefix: string): ReactNode {
  if (!nodes?.length) return null;
  return nodes.map((n, i) => {
    const key = `${keyPrefix}-${i}`;
    if (n.type === 'hardBreak') return <br key={key} />;
    if (n.type !== 'text') return null;
    let el: ReactNode = n.text ?? '';
    for (const mark of n.marks ?? []) {
      if (mark.type === 'code') el = <code key={`${key}-c`}>{el}</code>;
      else if (mark.type === 'bold') el = <strong key={`${key}-b`}>{el}</strong>;
      else if (mark.type === 'italic') el = <em key={`${key}-i`}>{el}</em>;
      else if (mark.type === 'strike') el = <s key={`${key}-s`}>{el}</s>;
      else if (mark.type === 'hidden') el = <span key={`${key}-h`} className="newsroom-reader__spoiler">{el}</span>;
      else if (mark.type === 'link') {
        const href = typeof mark.attrs?.href === 'string' && SAFE_HTTP_URL.test(mark.attrs.href) ? mark.attrs.href : undefined;
        if (href) {
          el = (
            <a key={`${key}-a`} href={href} target="_blank" rel="noopener noreferrer">
              {el}
            </a>
          );
        }
      }
    }
    return <span key={key}>{el}</span>;
  });
}

function renderBlocks(nodes: readonly JSONNode[] | undefined, keyPrefix = 'b'): ReactNode {
  if (!nodes?.length) return null;
  return nodes.map((node, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (node.type) {
      case 'heading': {
        const level = Number(node.attrs?.level);
        const content = renderInline(node.content, key);
        if (level <= 1) return <h3 key={key}>{content}</h3>;
        if (level === 2) return <h4 key={key}>{content}</h4>;
        return <h5 key={key}>{content}</h5>;
      }
      case 'paragraph':
        return <p key={key}>{renderInline(node.content, key)}</p>;
      case 'blockquote':
        return <blockquote key={key}>{renderBlocks(node.content, key)}</blockquote>;
      case 'bulletList':
        return <ul key={key}>{renderBlocks(node.content, key)}</ul>;
      case 'orderedList': {
        const start = typeof node.attrs?.start === 'number' && Number.isFinite(node.attrs.start) ? node.attrs.start : undefined;
        return (
          <ol key={key} start={start}>
            {renderBlocks(node.content, key)}
          </ol>
        );
      }
      case 'taskList':
        return (
          <ul key={key} className="newsroom-reader__tasks">
            {renderBlocks(node.content, key)}
          </ul>
        );
      case 'taskItem':
        return (
          <li key={key} className="newsroom-reader__task">
            <input type="checkbox" checked={Boolean(node.attrs?.checked)} disabled readOnly />
            <div>{renderBlocks(node.content, key)}</div>
          </li>
        );
      case 'listItem':
        return <li key={key}>{renderBlocks(node.content, key)}</li>;
      case 'codeBlock': {
        const text = (node.content ?? []).map((c) => c.text ?? '').join('');
        return (
          <pre key={key}>
            <code>{text}</code>
          </pre>
        );
      }
      case 'horizontalRule':
        return <hr key={key} />;
      default:
        return node.content ? <div key={key}>{renderBlocks(node.content, key)}</div> : null;
    }
  });
}

export interface FeedArticleReaderProps {
  article: ClippedArticleResponse;
  readTime?: string;
  canSave?: boolean;
  saving?: boolean;
  saved?: boolean;
  onSaveToNote?: () => void;
  onClose: () => void;
}

/**
 * Inline Full-Article Reader for Feed Newsroom cards.
 * Safely renders clipped Markdown via `fromMarkdown` (zero `dangerouslySetInnerHTML`) with reading-time badge
 * and 1-click "Save to note" persistence.
 */
export function FeedArticleReader({
  article,
  readTime: readTimeProp,
  canSave = false,
  saving = false,
  saved = false,
  onSaveToNote,
  onClose,
}: FeedArticleReaderProps) {
  const doc = useMemo(() => fromMarkdown(article.markdown), [article.markdown]);
  const computedReadTime = useMemo(
    () => (readTimeProp !== undefined ? readTimeProp : formatReadingTime(estimateReadingMinutes(article.markdown))),
    [readTimeProp, article.markdown],
  );

  return (
    <section className="newsroom-reader" aria-label="Full article reader">
      <div className="newsroom-reader__head">
        <div className="newsroom-reader__meta">
          <strong>{article.title || 'Full article'}</strong>
          <span className="prose-note">
            {[article.site, computedReadTime].filter(Boolean).join(' · ') || 'Readable view'}
          </span>
        </div>
        <div className="newsroom-reader__actions">
          {canSave && onSaveToNote && (
            <button
              type="button"
              className="btn btn--primary"
              disabled={saving || saved}
              onClick={onSaveToNote}
            >
              {saving ? 'Saving…' : saved ? 'Saved to note' : 'Save to note'}
            </button>
          )}
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            Close reader
          </button>
        </div>
      </div>
      <div className="newsroom-reader__body">{renderBlocks(doc.content)}</div>
    </section>
  );
}
