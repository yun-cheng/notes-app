import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { formatDate } from '../../domain/dates';
import { useCards } from '../../state/CardsContext';
import { SyncOffline } from '../../sync/engine';
import { acceptFolderInviteLink, previewFolderInviteLink } from '../../sync/http';
import type { FolderInvitePreview } from '../../sync/protocol';
import { Empty, Page } from '../components';
import { Icon } from '../Icon';
import { journalPath } from '../paths';
import { useToast } from '../Toast';

const ROLE_LABEL = { editor: 'Can edit', viewer: 'Can view and comment' } as const;

/** Landing page for a shareable Space folder bundle (`/join-folder/:token`). */
export function JoinFolderPage() {
  const { token } = useParams();
  const { engine } = useCards();
  const navigate = useNavigate();
  const toast = useToast();
  const [preview, setPreview] = useState<FolderInvitePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [joining, setJoining] = useState(false);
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
      setError('Folder invite link not found');
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    setError(null);
    setJoinError(null);
    previewFolderInviteLink(token)
      .then((info) => {
        if (live) setPreview(info);
      })
      .catch((err) => {
        if (!live) return;
        if (err instanceof SyncOffline) setError('Connect to the internet to open this folder link.');
        else if (err instanceof Error && err.message) setError(err.message);
        else setError('This folder invite link could not be opened.');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [token]);

  const join = async () => {
    if (!token || joiningRef.current) return;
    const activeToken = token;
    joiningRef.current = true;
    setJoining(true);
    setJoinError(null);
    try {
      const res = await acceptFolderInviteLink(activeToken);
      await engine.sync();
      if (!mountedRef.current || tokenRef.current !== activeToken) return;
      const total = res.joinedVaultIds.length + res.alreadyMemberVaultIds.length;
      toast(
        res.joinedVaultIds.length
          ? `Added folder “${res.folder.name}” (${res.joinedVaultIds.length} new ${res.joinedVaultIds.length === 1 ? 'space' : 'spaces'})`
          : `Added folder “${res.folder.name}” (${total} ${total === 1 ? 'space' : 'spaces'})`,
      );
      const firstId = res.joinedVaultIds[0] ?? res.alreadyMemberVaultIds[0];
      void navigate(firstId ? journalPath({ vaultId: firstId }) : '/journal', { replace: true });
    } catch (err) {
      if (!mountedRef.current || tokenRef.current !== activeToken) return;
      if (err instanceof SyncOffline) setJoinError('Connect to the internet to join this folder.');
      else if (err instanceof Error && err.message) setJoinError(err.message);
      else setJoinError('Could not join this folder. Try again.');
    } finally {
      if (tokenRef.current === activeToken) {
        joiningRef.current = false;
        if (mountedRef.current) setJoining(false);
      }
    }
  };

  return (
    <Page title="Join folder">
      {loading && <Empty>Checking folder link…</Empty>}
      {!loading && error && (
        <div className="join-card">
          <div className="join-card__icon">
            <Icon name="alert" size={24} />
          </div>
          <h2 className="join-card__title">Can’t join this folder</h2>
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
            <Icon name="folder" size={24} />
          </div>
          <h2 className="join-card__title">{preview.name}</h2>
          <p className="join-card__sub">
            {preview.inviterName} shared {preview.spaces.length} {preview.spaces.length === 1 ? 'space' : 'spaces'} · {ROLE_LABEL[preview.role]}
          </p>
          <div className="join-folder__spaces">
            {preview.spaces.map((s) => (
              <div key={s.id} className="join-folder__space">
                <Icon name="comment" size={15} />
                <span className="join-folder__space-name">{s.name}</span>
                <span className="join-folder__space-count">{s.membersCount}</span>
              </div>
            ))}
          </div>
          {(preview.expiresAt || preview.remainingUses !== null) && (
            <p className="prose-note">
              {preview.expiresAt ? `Expires ${formatDate(new Date(preview.expiresAt), { month: 'short', day: 'numeric', year: 'numeric' })}` : ''}
              {preview.expiresAt && preview.remainingUses !== null ? ' · ' : ''}
              {preview.remainingUses !== null ? `${preview.remainingUses} ${preview.remainingUses === 1 ? 'use' : 'uses'} left` : ''}
            </p>
          )}
          {joinError && <p className="lock-panel__error">{joinError}</p>}
          <div className="join-card__actions">
            <button type="button" className="btn btn--primary" disabled={joining} onClick={() => void join()}>
              {joining ? 'Joining…' : `Join ${preview.spaces.length} ${preview.spaces.length === 1 ? 'space' : 'spaces'}`}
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
