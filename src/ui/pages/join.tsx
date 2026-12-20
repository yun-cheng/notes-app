import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { generateAlias, mentionHandle, normalizeAlias } from '../../domain/aliases';
import { formatDate } from '../../domain/dates';
import { useCards } from '../../state/CardsContext';
import { SyncOffline } from '../../sync/engine';
import { acceptInviteLink, previewInviteLink } from '../../sync/http';
import type { InviteLinkPreview } from '../../sync/protocol';
import { Empty, Page } from '../components';
import { Icon } from '../Icon';
import { journalPath } from '../paths';
import { useToast } from '../Toast';

const ROLE_LABEL = { editor: 'Can edit', viewer: 'Can view and comment' } as const;

/** Landing page for a space invite link (`/join/:token`): previews the space, lets users pick an alias if anonymous join is enabled, and joins. */
export function JoinPage() {
  const { token } = useParams();
  const { engine } = useCards();
  const navigate = useNavigate();
  const toast = useToast();
  const [preview, setPreview] = useState<InviteLinkPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [joining, setJoining] = useState(false);
  const [anonymous, setAnonymous] = useState(false);
  const [alias, setAlias] = useState('');
  const mountedRef = useRef(true);
  const tokenRef = useRef(token);
  const joiningRef = useRef(false);
  tokenRef.current = token;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setPreview(null);
    joiningRef.current = false;
    setJoining(false);
    if (!token) {
      setError('Invite link not found');
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    setError(null);
    setJoinError(null);
    previewInviteLink(token)
      .then((info) => {
        if (!live) return;
        setPreview(info);
        if (info.allowAnonymous) {
          setAnonymous(true);
          setAlias(info.suggestedAlias || generateAlias());
        } else {
          setAnonymous(false);
          setAlias('');
        }
      })
      .catch((err) => {
        if (!live) return;
        if (err instanceof SyncOffline) setError('Connect to the internet to open this invite link.');
        else if (err instanceof Error && err.message) setError(err.message);
        else setError('This invite link could not be opened.');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [token]);

  const cleanAlias = anonymous ? normalizeAlias(alias) : null;
  const handlePreview = cleanAlias ? mentionHandle(cleanAlias) : '';

  const join = async () => {
    if (!token || joiningRef.current) return;
    if (anonymous && !cleanAlias) {
      setJoinError('Choose an alias between 2 and 32 characters (not a date word like today).');
      return;
    }
    const activeToken = token;
    joiningRef.current = true;
    setJoining(true);
    setJoinError(null);
    try {
      const res = await acceptInviteLink(
        activeToken,
        anonymous ? { anonymous: true, alias: cleanAlias! } : undefined,
      );
      await engine.sync();
      if (!mountedRef.current || tokenRef.current !== activeToken) return;
      toast(
        res.alreadyMember
          ? `You’re already in “${res.vaultName}”`
          : res.anonymous && res.alias
            ? `Joined “${res.vaultName}” as ${res.alias}`
            : `Joined “${res.vaultName}”`,
      );
      void navigate(journalPath({ vaultId: res.vaultId }), { replace: true });
    } catch (err) {
      if (!mountedRef.current || tokenRef.current !== activeToken) return;
      if (err instanceof SyncOffline) setJoinError('Connect to the internet to join this space.');
      else if (err instanceof Error && err.message) setJoinError(err.message);
      else setJoinError('Could not join this space. Try again.');
    } finally {
      if (tokenRef.current === activeToken) {
        joiningRef.current = false;
        if (mountedRef.current) setJoining(false);
      }
    }
  };

  return (
    <Page title="Join space">
      {loading && <Empty>Checking invite link…</Empty>}
      {!loading && error && (
        <div className="join-card">
          <div className="join-card__icon">
            <Icon name="alert" size={24} />
          </div>
          <h2 className="join-card__title">Can’t join this space</h2>
          <p className="prose-note">{error}</p>
          <div className="join-card__actions">
            <Link className="btn" to="/journal">
              Go to Journal
            </Link>
          </div>
        </div>
      )}
      {!loading && preview && !error && (
        <div className="join-card">
          <div className="join-card__icon">
            <Icon name={preview.encrypted || preview.membersNeedPin ? 'lock' : 'comment'} size={24} />
          </div>
          <h2 className="join-card__title">{preview.vaultName}</h2>
          <p className="join-card__sub">
            Invited by <strong>{preview.inviterName}</strong> · {preview.membersCount}{' '}
            {preview.membersCount === 1 ? 'member' : 'members'}
          </p>
          <div className="join-card__meta">
            <span className="chip">{ROLE_LABEL[preview.role]}</span>
            {preview.allowAnonymous && <span className="chip">Anonymous join enabled</span>}
            {preview.remainingUses !== null && (
              <span className="chip">
                {preview.remainingUses === 1 ? '1 spot left' : `${preview.remainingUses} spots left`}
              </span>
            )}
            {preview.expiresAt !== null && (
              <span className="chip">
                Expires {formatDate(new Date(preview.expiresAt), { month: 'short', day: 'numeric' })}
              </span>
            )}
          </div>
          {preview.allowAnonymous && (
            <div className="join-card__anon">
              <label className="join-card__anon-toggle">
                <input
                  type="checkbox"
                  checked={anonymous}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setAnonymous(next);
                    setJoinError(null);
                    if (next && !alias.trim()) setAlias(preview.suggestedAlias || generateAlias());
                  }}
                />
                <span>Join anonymously with an alias</span>
              </label>
              {anonymous && (
                <>
                  <div className="join-card__alias-row">
                    <input
                      type="text"
                      className="text-input"
                      value={alias}
                      maxLength={32}
                      placeholder="Your space alias"
                      aria-label="Your alias in this space"
                      onChange={(e) => {
                        setAlias(e.target.value);
                        setJoinError(null);
                      }}
                    />
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setAlias(generateAlias(new Set(handlePreview ? [handlePreview] : [])));
                        setJoinError(null);
                      }}
                    >
                      New alias
                    </button>
                  </div>
                  <p className="prose-note">
                    Your real name and email stay hidden here. Others see{' '}
                    <strong>{cleanAlias || 'your alias'}</strong>
                    {handlePreview ? (
                      <>
                        {' '}
                        and can tag you with <code>@{handlePreview}</code>.
                      </>
                    ) : (
                      '.'
                    )}
                  </p>
                </>
              )}
            </div>
          )}
          {preview.encrypted ? (
            <p className="prose-note">
              This space is end-to-end encrypted. After joining, you’ll set your own PIN and ask the owner to let you in.
            </p>
          ) : preview.membersNeedPin ? (
            <p className="prose-note">
              After joining, you’ll set a PIN of your own before seeing its entries.
            </p>
          ) : null}
          {joinError && <p className="lock-panel__error">{joinError}</p>}
          <div className="join-card__actions">
            <button
              type="button"
              className="btn btn--primary"
              disabled={joining || (anonymous && !cleanAlias)}
              onClick={() => void join()}
            >
              {joining ? 'Joining…' : anonymous && cleanAlias ? `Join as ${cleanAlias}` : `Join “${preview.vaultName}”`}
            </button>
            <Link className="btn btn--quiet" to="/journal">
              Cancel
            </Link>
          </div>
        </div>
      )}
    </Page>
  );
}
